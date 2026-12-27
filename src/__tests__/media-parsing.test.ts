import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { generateText, stepCountIs, streamText, tool } from "ai";
import { z } from "zod";
import { readImages } from "../input.ts";
import {
  buildPartMetadata,
  buildPartPatches,
  createPartPatchFetch,
  type MediaFile,
  parsePageRange,
  parseTimeRange,
  readMediaFiles,
  toFileParts,
} from "../media.ts";

let dir = "";
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "ai-pipe-media-parsing-"));
});
afterAll(() => rm(dir, { recursive: true, force: true }));

async function write(name: string, content: string): Promise<string> {
  const path = join(dir, name);
  await Bun.write(path, content);
  return path;
}

describe("value boundaries", () => {
  test("pages and sheets stop at the int32 limit", () => {
    expect(parsePageRange("1-2147483647").endPage).toBe(2147483647);
    expect(() => parsePageRange("1-2147483648")).toThrow(
      "Invalid --page-range",
    );
    expect(() =>
      buildPartMetadata({ sheet: "2147483648" }, new Set(["spreadsheet"])),
    ).toThrow("Invalid --sheet");
  });

  test("a time range that rounds to nothing is rejected", () => {
    for (const value of ["-0.0004", "1.0001-1.0004"]) {
      expect(() => parseTimeRange(value)).toThrow("Invalid --time-range");
    }
  });

  test("layers drop duplicates and reject empty items", () => {
    const layers = (value: string) =>
      buildPartMetadata({ layers: value }, new Set(["spreadsheet"]));
    expect(layers("data, DATA,visual")).toEqual({
      spreadsheet: {
        spreadsheetMetadata: { contentLayers: ["DATA", "VISUAL"] },
      },
    });
    for (const value of ["data,", "data,,visual", ","]) {
      expect(() => layers(value)).toThrow("Invalid --layers");
    }
  });
});

describe("reading attachments", () => {
  test("media files accept uppercase extensions and must have content", async () => {
    const path = await write("Report.PDF", "%PDF");
    expect(await readMediaFiles([path])).toEqual([
      {
        name: "Report.PDF",
        kind: "document",
        mediaType: "application/pdf",
        data: "JVBERg==",
      },
    ]);
    const empty = await write("empty.pdf", "");
    await expect(readMediaFiles([empty])).rejects.toThrow("File is empty");
    const folder = join(dir, "folder.pdf");
    await mkdir(folder);
    await expect(readMediaFiles([folder])).rejects.toThrow("File not found");
  });

  test("a text file given as an image is rejected, not sent as text", async () => {
    const notes = await write("notes.txt", "meeting notes");
    await expect(readImages([notes])).rejects.toThrow(
      `Not an image (text/plain): ${notes}. Use --file to include a text file.`,
    );
  });

  test("an empty image is rejected", async () => {
    const empty = await write("empty.png", "");
    await expect(readImages([empty])).rejects.toThrow(
      `Image is empty: ${empty}`,
    );
  });
});

describe("image type detection", () => {
  const signatures: [string, number[], string][] = [
    ["jpeg", [0xff, 0xd8, 0xff, 0xe0, 0, 0x10], "image/jpeg"],
    ["png", [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], "image/png"],
    ["gif", [0x47, 0x49, 0x46, 0x38, 0x39, 0x61], "image/gif"],
    [
      "webp",
      [0x52, 0x49, 0x46, 0x46, 1, 2, 3, 4, 0x57, 0x45, 0x42, 0x50],
      "image/webp",
    ],
  ];

  test.each(signatures)(
    "a %s without a known extension is sent with its real type",
    async (name, bytes, mime) => {
      const path = join(dir, `no-extension-${name}`);
      await Bun.write(path, new Uint8Array(bytes));
      const [image] = await readImages([path]);
      expect(image?.url.startsWith(`data:${mime};base64,`)).toBe(true);
    },
  );

  test("an unrecognised file without a known extension falls back to png", async () => {
    const path = join(dir, "mystery.bin");
    await Bun.write(path, new Uint8Array([1, 2, 3, 4]));
    const [image] = await readImages([path]);
    expect(image?.url.startsWith("data:image/png;base64,")).toBe(true);
  });
});

describe("files attached with --image", () => {
  test("cannot be sliced, instead of being sent whole", async () => {
    const files = await readMediaFiles([await write("a.pdf", "%PDF a")]);
    const pdf = await readImages([await write("b.pdf", "%PDF b")]);
    const mov = await readImages([await write("clip.mov", "clip")]);
    for (const attached of [files, []]) {
      expect(() => buildPartPatches({ pageRange: "3" }, attached, pdf)).toThrow(
        "attached with --image. Attach it with --file instead.",
      );
    }
    expect(() => buildPartPatches({ fps: "2" }, [], mov)).toThrow(
      "Cannot slice a video attached with --image",
    );
  });

  test("do not affect flags for other kinds or --resolution", async () => {
    const files = await readMediaFiles([await write("c.pdf", "%PDF c")]);
    const mp4 = await readImages([await write("clip.mp4", "clip")]);
    expect(
      buildPartPatches({ pageRange: "3", resolution: "low" }, files, mp4),
    ).toEqual([
      {
        data: files[0]?.data ?? "",
        metadata: {
          documentMetadata: { startPage: 3, endPage: 3 },
          mediaResolution: { level: "MEDIA_RESOLUTION_LOW" },
        },
      },
      {
        data: Buffer.from("clip").toString("base64"),
        metadata: { mediaResolution: { level: "MEDIA_RESOLUTION_LOW" } },
      },
    ]);
  });
});

describe("createPartPatchFetch", () => {
  // These bytes encode to "+/+/", which differs in base64url.
  const data = Buffer.from([0xfb, 0xff, 0xbf]).toString("base64");
  const pdf: MediaFile = {
    name: "a.pdf",
    kind: "document",
    mediaType: "application/pdf",
    data,
  };
  const documentMetadata = { startPage: 2, endPage: 2 };
  const patches = buildPartPatches({ pageRange: "2" }, [pdf], []);
  const slicedPart = {
    inlineData: { mimeType: "application/pdf", data },
    documentMetadata,
  };
  type Body = { contents: { parts: unknown[] }[] };

  /** A model whose requests get `replies` in order, and the bodies it sent. */
  function mockModel(replies: (() => Response)[]) {
    const bodies: Body[] = [];
    const mock = Object.assign(
      async (
        _input: Parameters<typeof fetch>[0],
        init?: Parameters<typeof fetch>[1],
      ) => {
        bodies.push(JSON.parse(String(init?.body)));
        const reply = replies[bodies.length - 1];
        if (!reply) throw new Error("Unexpected request");
        return reply();
      },
      { preconnect: fetch.preconnect },
    );
    const model = createGoogleGenerativeAI({
      apiKey: "key",
      fetch: createPartPatchFetch(patches, mock),
    }).languageModel("gemini-3-flash");
    return { model, bodies };
  }

  const candidate = (part: unknown) => ({
    candidates: [
      { content: { role: "model", parts: [part] }, finishReason: "STOP" },
    ],
  });
  const sse = (part: unknown) => () =>
    new Response(`data: ${JSON.stringify(candidate(part))}\n\n`, {
      headers: { "content-type": "text/event-stream" },
    });
  const ask = (files: MediaFile[]) => [
    { role: "user" as const, content: toFileParts(files) },
  ];

  test("slices the file again when a request is retried", async () => {
    const { model, bodies } = mockModel([
      () =>
        Response.json(
          { error: { code: 503, message: "busy", status: "UNAVAILABLE" } },
          { status: 503, headers: { "retry-after-ms": "1" } },
        ),
      () => Response.json(candidate({ text: "ok" })),
    ]);
    const { text } = await generateText({ model, messages: ask([pdf]) });
    expect(text).toBe("ok");
    expect(bodies.map((body) => body.contents[0]?.parts)).toEqual([
      [slicedPart],
      [slicedPart],
    ]);
  });

  test("slices the file in every step of a streaming tool loop", async () => {
    const { model, bodies } = mockModel([
      sse({ functionCall: { name: "look", args: {} }, thoughtSignature: "s" }),
      sse({ text: "done" }),
    ]);
    const result = streamText({
      model,
      messages: ask([pdf]),
      tools: {
        look: tool({ inputSchema: z.object({}), execute: async () => "seen" }),
      },
      stopWhen: stepCountIs(3),
    });
    expect(await result.text).toBe("done");
    expect(bodies).toHaveLength(2);
    expect(bodies[1]?.contents).toHaveLength(3);
    for (const body of bodies) {
      expect(body.contents[0]?.parts).toEqual([slicedPart]);
    }
  });

  test("slices every copy of a file attached twice", async () => {
    const { model, bodies } = mockModel([
      () => Response.json(candidate({ text: "ok" })),
    ]);
    await generateText({ model, messages: ask([pdf, pdf]) });
    expect(bodies[0]?.contents[0]?.parts).toEqual([slicedPart, slicedPart]);
  });

  test("sends nothing when the file cannot be found in the request", async () => {
    let sent = 0;
    const patched = createPartPatchFetch(
      patches,
      Object.assign(
        async () => {
          sent++;
          return new Response();
        },
        { preconnect: fetch.preconnect },
      ),
    );
    const base64url = JSON.stringify({
      contents: [{ parts: [{ inlineData: { data: "-_-_" } }] }],
    });
    for (const body of [undefined, new Blob(["{}"]), "{}", base64url]) {
      await expect(
        patched("http://127.0.0.1:1", { method: "POST", body }),
      ).rejects.toThrow("Could not apply the file-slicing flags");
    }
    expect(sent).toBe(0);
  });
});
