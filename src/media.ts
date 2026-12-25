import { basename, extname } from "node:path";
import type { FilePart } from "ai";
import type { CLIOptions } from "./options.ts";

/** File kinds that Gemini reads natively instead of as prompt text. */
export type MediaKind = "document" | "spreadsheet" | "audio" | "video";

const OOXML = "application/vnd.openxmlformats-officedocument";
const ODF = "application/vnd.oasis.opendocument";

/**
 * Native file types by extension. Bun.file().type is not used because it
 * reports some text files as media: `.ts` is video/mp2t.
 */
const MEDIA_TYPES: Readonly<Record<MediaKind, Record<string, string>>> = {
  document: {
    pdf: "application/pdf",
    docx: `${OOXML}.wordprocessingml.document`,
    dotx: `${OOXML}.wordprocessingml.template`,
    doc: "application/msword",
    odt: `${ODF}.text`,
    pptx: `${OOXML}.presentationml.presentation`,
    ppt: "application/vnd.ms-powerpoint",
    odp: `${ODF}.presentation`,
  },
  spreadsheet: {
    xlsx: `${OOXML}.spreadsheetml.sheet`,
    xls: "application/vnd.ms-excel",
    ods: `${ODF}.spreadsheet`,
  },
  audio: {
    mp3: "audio/mpeg",
    wav: "audio/wav",
    aiff: "audio/aiff",
    aif: "audio/aiff",
    aac: "audio/aac",
    m4a: "audio/m4a",
    ogg: "audio/ogg",
    opus: "audio/opus",
    flac: "audio/flac",
  },
  video: {
    mp4: "video/mp4",
    mpeg: "video/mpeg",
    mpg: "video/mpg",
    mov: "video/mov",
    avi: "video/avi",
    flv: "video/x-flv",
    webm: "video/webm",
    wmv: "video/wmv",
    "3gp": "video/3gpp",
  },
};

const KIND_LABELS: Readonly<Record<MediaKind | "image", string>> = {
  document: "a document or presentation (such as .pdf, .docx or .pptx)",
  spreadsheet: "a spreadsheet (.xlsx, .xls or .ods)",
  audio: "an audio file",
  video: "a video",
  image: "an image (--image)",
};

/** Content layers by kind, in the spelling used on the command line. */
const LAYERS = {
  document: ["page-image", "page-text"],
  spreadsheet: ["data", "formulas", "visual"],
  video: ["frames", "audio", "transcript"],
} as const satisfies Partial<Record<MediaKind, readonly string[]>>;

const LAYER_KINDS = Object.entries(LAYERS) as [
  keyof typeof LAYERS,
  readonly string[],
][];

export const MEDIA_RESOLUTIONS = ["low", "medium", "high", "ultra-high"];

/** The slicing flags, with the names they have on the command line. */
export const SLICING_FLAGS = {
  pageRange: "--page-range",
  sheet: "--sheet",
  cells: "--cells",
  timeRange: "--time-range",
  fps: "--fps",
  resolution: "--resolution",
  layers: "--layers",
} as const satisfies Partial<Record<keyof CLIOptions, string>>;

type SlicingFlag = keyof typeof SLICING_FLAGS;
export type SlicingOptions = Partial<Record<SlicingFlag, string>>;

const mediaTypeByExtension = new Map<
  string,
  { kind: MediaKind; mediaType: string }
>(
  (Object.keys(MEDIA_TYPES) as MediaKind[]).flatMap((kind) =>
    Object.entries(MEDIA_TYPES[kind]).map(
      ([extension, mediaType]) =>
        [`.${extension}`, { kind, mediaType }] as const,
    ),
  ),
);

/** The native file type of a path, or undefined when it is read as text. */
export function getMediaType(
  path: string,
): { kind: MediaKind; mediaType: string } | undefined {
  return mediaTypeByExtension.get(extname(path).toLowerCase());
}

/** The slicing flags that were given, in command-line spelling. */
export function listSlicingFlags(options: SlicingOptions): string[] {
  return (Object.keys(SLICING_FLAGS) as SlicingFlag[])
    .filter((name) => options[name] !== undefined)
    .map((name) => SLICING_FLAGS[name]);
}

function invalid(flag: SlicingFlag, value: string, expected: string): Error {
  return new Error(
    `Invalid ${SLICING_FLAGS[flag]} "${value}". Expected ${expected}.`,
  );
}

const isPositiveInt32 = (value: number) => value >= 1 && value <= 0x7fffffff;

/** Parse a 1-indexed inclusive page range: `3-7`, `3`, `3-` or `-7`. */
export function parsePageRange(value: string): {
  startPage?: number;
  endPage?: number;
} {
  const match = value.trim().match(/^(\d+)?(?:(\s*-\s*)(\d+)?)?$/);
  const start = match?.[1] === undefined ? undefined : Number(match[1]);
  const lastPage = match?.[3] === undefined ? undefined : Number(match[3]);
  const end = match?.[2] === undefined ? start : lastPage;
  if (
    (start === undefined && end === undefined) ||
    ![start, end].every((page) => page === undefined || isPositiveInt32(page))
  ) {
    throw invalid(
      "pageRange",
      value,
      "pages counted from 1, such as 3-7, 3, 3- or -7",
    );
  }
  if (start !== undefined && end !== undefined && end < start) {
    throw invalid(
      "pageRange",
      value,
      "the last page not to be before the first",
    );
  }
  return {
    ...(start === undefined ? {} : { startPage: start }),
    ...(end === undefined ? {} : { endPage: end }),
  };
}

function parseSheet(value: string): number {
  const sheet = /^\d+$/.test(value.trim()) ? Number(value) : 0;
  if (!isPositiveInt32(sheet)) {
    throw invalid("sheet", value, "a sheet position counted from 1, such as 2");
  }
  return sheet;
}

const columnNumber = (letters: string) =>
  [...letters].reduce(
    (total, letter) => total * 26 + letter.charCodeAt(0) - 64,
    0,
  );

/** Parse a cell or range in A1 notation, such as `B5` or `A1:H50`. */
export function parseCells(value: string): string {
  const cells = value.trim().toUpperCase();
  const match = cells.match(
    /^([A-Z]{1,3})([1-9]\d{0,6})(?::([A-Z]{1,3})([1-9]\d{0,6}))?$/,
  );
  if (!match) {
    throw invalid("cells", value, "a cell or range such as B5 or A1:H50");
  }
  const [, startColumn = "", startRow, endColumn, endRow] = match;
  if (
    endColumn !== undefined &&
    (columnNumber(endColumn) < columnNumber(startColumn) ||
      Number(endRow) < Number(startRow))
  ) {
    throw invalid(
      "cells",
      value,
      "the top-left cell first and the bottom-right cell last",
    );
  }
  return cells;
}

/** Parse seconds or `[h:]mm:ss`, returning undefined when malformed. */
function parseSeconds(value: string): number | undefined {
  if (/^\d+(\.\d+)?s?$/.test(value)) return Number.parseFloat(value);
  const match = value.match(/^(?:(\d+):)?(\d+):(\d{1,2}(?:\.\d+)?)$/);
  if (!match) return undefined;
  const [, hours, minutes, seconds] = match;
  if (Number(seconds) >= 60 || (hours && Number(minutes) >= 60)) {
    return undefined;
  }
  return Number(hours ?? 0) * 3600 + Number(minutes) * 60 + Number(seconds);
}

/** Durations allow up to nine decimals; this also hides rounding noise. */
const formatSeconds = (seconds: number) => `${Number(seconds.toFixed(3))}s`;

/** Parse a time range such as `90-165`, `1:30-2:45`, `1:30-` or `-2:45`. */
export function parseTimeRange(value: string): {
  startOffset?: string;
  endOffset?: string;
} {
  const ends = value.split("-").map((end) => end.trim());
  const [start, end] = ends.map((time) =>
    time ? parseSeconds(time) : undefined,
  );
  if (
    ends.length !== 2 ||
    (start === undefined && end === undefined) ||
    (ends[0] && start === undefined) ||
    (ends[1] && end === undefined)
  ) {
    throw invalid(
      "timeRange",
      value,
      "seconds or [h:]mm:ss, such as 90-165, 1:30-2:45, 1:30- or -2:45",
    );
  }
  const offsets = {
    ...(start === undefined ? {} : { startOffset: formatSeconds(start) }),
    ...(end === undefined ? {} : { endOffset: formatSeconds(end) }),
  };
  if (
    offsets.endOffset !== undefined &&
    Number.parseFloat(offsets.endOffset) <=
      Number.parseFloat(offsets.startOffset ?? "0")
  ) {
    throw invalid("timeRange", value, "the end to be after the start");
  }
  return offsets;
}

function parseFps(value: string): number {
  const fps = value.trim() ? Number(value) : Number.NaN;
  if (!(fps > 0 && fps <= 24)) {
    throw invalid("fps", value, "a number above 0 and up to 24");
  }
  return fps;
}

function parseResolution(value: string): string {
  const level = value.trim().toLowerCase().replaceAll("_", "-");
  if (!MEDIA_RESOLUTIONS.includes(level)) {
    throw invalid("resolution", value, MEDIA_RESOLUTIONS.join(", "));
  }
  return `MEDIA_RESOLUTION_${toEnum(level)}`;
}

const toEnum = (name: string) => name.toUpperCase().replaceAll("-", "_");

function parseLayers(value: string): string[] {
  const layers = value
    .split(",")
    .map((layer) => layer.trim().toLowerCase().replaceAll("_", "-"));
  const known = LAYER_KINDS.flatMap(([, names]) => names);
  if (!layers.every((layer) => known.includes(layer))) {
    throw invalid(
      "layers",
      value,
      `a comma-separated list of ${known.join(", ")}`,
    );
  }
  return [...new Set(layers)];
}

/** Fields that the Gemini API accepts next to a part's media data. */
export type PartMetadata = Record<string, unknown>;

/**
 * Turn the slicing flags into part fields for each kind of attached file.
 *
 * @param attached - The kinds of files attached to the request.
 * @throws If a value is malformed, or a flag matches no attached file. Leaving
 * out a flag would process, and bill, the whole file.
 */
export function buildPartMetadata(
  options: SlicingOptions,
  attached: ReadonlySet<MediaKind | "image">,
): Partial<Record<MediaKind | "image", PartMetadata>> {
  const metadata: Partial<
    Record<MediaKind | "image", Record<string, PartMetadata>>
  > = {};
  const set = (
    label: string,
    fields: Partial<Record<MediaKind | "image", [string, PartMetadata]>>,
  ) => {
    const kinds = Object.keys(fields) as (MediaKind | "image")[];
    const matching = kinds.filter((kind) => attached.has(kind));
    if (matching.length === 0) {
      throw new Error(
        `${label} needs ${kinds.map((kind) => KIND_LABELS[kind]).join(" or ")}, but none is attached.`,
      );
    }
    for (const kind of matching) {
      const [field, value] = fields[kind] ?? ["", {}];
      metadata[kind] ??= {};
      const target = metadata[kind];
      target[field] = { ...target[field], ...value };
    }
  };

  const { pageRange, sheet, cells, timeRange, fps, resolution, layers } =
    options;
  if (pageRange !== undefined) {
    set(SLICING_FLAGS.pageRange, {
      document: ["documentMetadata", parsePageRange(pageRange)],
    });
  }
  if (sheet !== undefined) {
    set(SLICING_FLAGS.sheet, {
      spreadsheet: ["spreadsheetMetadata", { sheetIndex: parseSheet(sheet) }],
    });
  }
  if (cells !== undefined) {
    set(SLICING_FLAGS.cells, {
      spreadsheet: ["spreadsheetMetadata", { visibleCells: parseCells(cells) }],
    });
  }
  if (timeRange !== undefined) {
    const offsets = parseTimeRange(timeRange);
    set(SLICING_FLAGS.timeRange, {
      video: ["videoMetadata", offsets],
      audio: ["audioMetadata", offsets],
    });
  }
  if (fps !== undefined) {
    set(SLICING_FLAGS.fps, {
      video: ["videoMetadata", { fps: parseFps(fps) }],
    });
  }
  if (resolution !== undefined) {
    const level = parseResolution(resolution);
    set(SLICING_FLAGS.resolution, {
      document: ["mediaResolution", { level }],
      spreadsheet: ["mediaResolution", { level }],
      video: ["mediaResolution", { level }],
      image: ["mediaResolution", { level }],
    });
  }
  if (layers !== undefined) {
    const requested = parseLayers(layers);
    for (const [kind, names] of LAYER_KINDS) {
      const selected = requested.filter((layer) => names.includes(layer));
      if (selected.length === 0) continue;
      set(`${SLICING_FLAGS.layers} ${selected.join(",")}`, {
        [kind]: [`${kind}Metadata`, { contentLayers: selected.map(toEnum) }],
      });
    }
  }
  return metadata;
}

/** A file sent to the model as is. */
export interface MediaFile {
  name: string;
  kind: MediaKind;
  mediaType: string;
  /** Base64 content. */
  data: string;
}

/** Read files that {@link getMediaType} recognizes. */
export async function readMediaFiles(paths: string[]): Promise<MediaFile[]> {
  const files: MediaFile[] = [];
  for (const path of paths) {
    const type = getMediaType(path);
    if (!type) throw new Error(`Unsupported media file: ${path}`);
    const file = Bun.file(path);
    if (!(await file.exists())) throw new Error(`File not found: ${path}`);
    const data = Buffer.from(await file.arrayBuffer()).toString("base64");
    if (!data) throw new Error(`File is empty: ${path}`);
    files.push({ name: basename(path), ...type, data });
  }
  return files;
}

/** Convert files to AI SDK message parts. */
export function toFileParts(files: readonly MediaFile[]): FilePart[] {
  return files.map(({ name, mediaType, data }) => ({
    type: "file",
    data,
    mediaType,
    filename: name,
  }));
}

/** Part fields to add to the request part that holds `data`. */
export interface PartPatch {
  /** Base64 content of the part. */
  data: string;
  metadata: PartMetadata;
}

/** The kind of a file given as an image, which may be a PDF or a video. */
function getImageKind(url: string): MediaKind | "image" {
  const mediaType = url.slice("data:".length).split(/[;,]/, 1)[0] ?? "";
  for (const { kind, mediaType: known } of mediaTypeByExtension.values()) {
    if (known === mediaType) return kind;
  }
  const [type] = mediaType.split("/");
  return type === "video" || type === "audio" ? type : "image";
}

/**
 * Match the slicing flags to the attached files and images.
 *
 * @throws If a flag would slice a file given as an image. Sessions save images,
 * so later turns would send the whole file again, without its slicing.
 */
export function buildPartPatches(
  options: SlicingOptions,
  files: readonly MediaFile[],
  images: readonly { url: string }[],
): PartPatch[] {
  const parts = [
    ...files.map(({ kind, data }) => ({ kind, data })),
    ...images.map(({ url }) => ({
      kind: "image" as const,
      data: url.slice(url.indexOf(",") + 1),
    })),
  ];
  const imageKinds = new Set(images.map(({ url }) => getImageKind(url)));
  const metadata = buildPartMetadata(
    options,
    new Set([...parts.map(({ kind }) => kind), ...imageKinds]),
  );
  for (const kind of imageKinds) {
    if (kind !== "image" && metadata[kind]?.[`${kind}Metadata`]) {
      throw new Error(
        `Cannot slice ${KIND_LABELS[kind]} attached with --image. Attach it with --file instead.`,
      );
    }
  }
  return parts.flatMap(({ kind, data }) => {
    const fields = metadata[kind];
    return fields ? [{ data, metadata: fields }] : [];
  });
}

interface RequestPart {
  inlineData?: { data?: string };
}

/**
 * Add part fields that the AI SDK has no option for to generateContent
 * requests.
 *
 * @throws If a part is missing from the request, since the whole file would
 * be processed without its metadata.
 */
export function createPartPatchFetch(
  patches: readonly PartPatch[],
  baseFetch?: typeof fetch,
): typeof fetch {
  const patchedFetch = async (
    input: Parameters<typeof fetch>[0],
    init?: Parameters<typeof fetch>[1],
  ) => {
    if (typeof init?.body !== "string") {
      throw new Error("Could not apply the file-slicing flags to the request.");
    }
    const body = JSON.parse(init.body) as {
      contents?: { parts?: RequestPart[] }[];
    };
    const parts = (body.contents ?? []).flatMap(({ parts = [] }) => parts);
    for (const { data, metadata } of patches) {
      const matches = parts.filter((part) => part.inlineData?.data === data);
      if (matches.length === 0) {
        throw new Error(
          "Could not apply the file-slicing flags to the request.",
        );
      }
      for (const part of matches) Object.assign(part, metadata);
    }
    return (baseFetch ?? fetch)(input, {
      ...init,
      body: JSON.stringify(body),
    });
  };
  return Object.assign(patchedFetch, { preconnect: fetch.preconnect });
}
