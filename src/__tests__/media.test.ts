import {
  afterEach,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { generateText, streamText } from "ai";
import { buildCacheKey } from "../cache.ts";
import {
  buildPartMetadata,
  buildPartPatches,
  createPartPatchFetch,
  getMediaType,
  type MediaFile,
  type MediaKind,
  parseCells,
  parsePageRange,
  parseTimeRange,
  type SlicingOptions,
  toFileParts,
} from "../media.ts";
import { findFlagConflict } from "../options.ts";
import { resolveModel } from "../provider.ts";

// Starting a process can take longer than the default 5 seconds on a busy machine.
setDefaultTimeout(30_000);

const base64 = (text: string) => Buffer.from(text).toString("base64");

describe("getMediaType", () => {
  test("recognizes native files and leaves text files alone", () => {
    expect(getMediaType("a/Report.PDF")).toEqual({
      kind: "document",
      mediaType: "application/pdf",
    });
    expect(getMediaType("deck.pptx")?.kind).toBe("document");
    expect(getMediaType("model.xlsx")?.kind).toBe("spreadsheet");
    expect(getMediaType("talk.mp3")?.kind).toBe("audio");
    expect(getMediaType("clip.mp4")?.kind).toBe("video");
    for (const path of ["src/app.ts", "data.csv", "notes.md", "pdf", ".pdf"]) {
      expect(getMediaType(path)).toBeUndefined();
    }
  });
});

describe("slicing values", () => {
  test("page ranges", () => {
    expect(parsePageRange("3-7")).toEqual({ startPage: 3, endPage: 7 });
    expect(parsePageRange("3")).toEqual({ startPage: 3, endPage: 3 });
    expect(parsePageRange("3-")).toEqual({ startPage: 3 });
    expect(parsePageRange("-7")).toEqual({ endPage: 7 });
    for (const value of ["", "-", "0", "0-3", "7-3", "1-2-3", "a", "1.5"]) {
      expect(() => parsePageRange(value)).toThrow("Invalid --page-range");
    }
  });

  test("cells", () => {
    expect(parseCells("b5")).toBe("B5");
    expect(parseCells("A1:H50")).toBe("A1:H50");
    expect(parseCells("Z1:AA2")).toBe("Z1:AA2");
    for (const value of ["", "A", "A0", "5", "A1:", "H50:A1", "A9:B1", "A:B"]) {
      expect(() => parseCells(value)).toThrow("Invalid --cells");
    }
  });

  test("time ranges", () => {
    expect(parseTimeRange("90-165")).toEqual({
      startOffset: "90s",
      endOffset: "165s",
    });
    expect(parseTimeRange("1:30-1:02:45.5")).toEqual({
      startOffset: "90s",
      endOffset: "3765.5s",
    });
    expect(parseTimeRange("60s-")).toEqual({ startOffset: "60s" });
    expect(parseTimeRange("-2:45")).toEqual({ endOffset: "165s" });
    for (const value of [
      "",
      "-",
      "90",
      "2-1",
      "5-5",
      "-0",
      "1:75-",
      "1:60:00-",
      "x-9",
      "1-2-3",
    ]) {
      expect(() => parseTimeRange(value)).toThrow("Invalid --time-range");
    }
  });
});

describe("buildPartMetadata", () => {
  const build = (options: SlicingOptions, ...kinds: (MediaKind | "image")[]) =>
    buildPartMetadata(options, new Set(kinds));

  test("maps each flag to the files it applies to", () => {
    expect(
      build(
        {
          pageRange: "3-7",
          sheet: "2",
          cells: "A1:H50",
          timeRange: "60-150",
          fps: "0.5",
          resolution: "ultra_high",
          layers: "page-text, data,visual,TRANSCRIPT",
        },
        "document",
        "spreadsheet",
        "audio",
        "video",
        "image",
      ),
    ).toEqual({
      document: {
        documentMetadata: {
          startPage: 3,
          endPage: 7,
          contentLayers: ["PAGE_TEXT"],
        },
        mediaResolution: { level: "MEDIA_RESOLUTION_ULTRA_HIGH" },
      },
      spreadsheet: {
        spreadsheetMetadata: {
          sheetIndex: 2,
          visibleCells: "A1:H50",
          contentLayers: ["DATA", "VISUAL"],
        },
        mediaResolution: { level: "MEDIA_RESOLUTION_ULTRA_HIGH" },
      },
      audio: { audioMetadata: { startOffset: "60s", endOffset: "150s" } },
      video: {
        videoMetadata: {
          startOffset: "60s",
          endOffset: "150s",
          fps: 0.5,
          contentLayers: ["TRANSCRIPT"],
        },
        mediaResolution: { level: "MEDIA_RESOLUTION_ULTRA_HIGH" },
      },
      image: { mediaResolution: { level: "MEDIA_RESOLUTION_ULTRA_HIGH" } },
    });
    expect(build({}, "document")).toEqual({});
  });

  test("rejects malformed values", () => {
    for (const options of [
      { sheet: "0" },
      { sheet: "Sheet1" },
      { fps: "0" },
      { fps: "25" },
      { fps: "" },
      { resolution: "max" },
      { layers: "" },
      { layers: "data,nope" },
    ]) {
      expect(() => build(options, "spreadsheet", "video")).toThrow(
        "Invalid --",
      );
    }
  });

  test("rejects flags and layers that match no attached file", () => {
    expect(() => build({ pageRange: "1" }, "spreadsheet")).toThrow(
      "--page-range needs a document",
    );
    expect(() => build({ sheet: "1" })).toThrow("--sheet needs a spreadsheet");
    expect(() => build({ fps: "1" }, "audio")).toThrow("--fps needs a video");
    expect(() => build({ timeRange: "1-2" }, "document")).toThrow(
      "--time-range needs a video or an audio file",
    );
    expect(() => build({ resolution: "low" }, "audio")).toThrow(
      "--resolution needs",
    );
    expect(() => build({ layers: "page-text,data" }, "document")).toThrow(
      "--layers data needs a spreadsheet",
    );
  });
});

test("slicing flags conflict with chat, diff and chain", () => {
  const base = { json: false, stream: true };
  for (const mode of [{ chat: true }, { diff: "a,b" }, { chain: "c.json" }]) {
    expect(
      findFlagConflict({ ...base, ...mode, pageRange: "1", layers: "data" }),
    ).toContain("--page-range, --layers");
  }
});

test("attachments change the cache key only when present", () => {
  const params = {
    model: "google/gemini",
    system: undefined,
    prompt: "hi",
    temperature: undefined,
    maxOutputTokens: undefined,
  };
  const plain = buildCacheKey(params);
  expect(buildCacheKey({ ...params, attachments: [] })).toBe(plain);
  const keys = [
    plain,
    buildCacheKey({ ...params, attachments: [{ data: "a" }] }),
    buildCacheKey({ ...params, attachments: [{ data: "b" }] }),
  ];
  expect(new Set(keys).size).toBe(3);
});

describe("request payloads", () => {
  const ENV = {
    GOOGLE_GENERATIVE_AI_API_KEY: "google-key",
    GOOGLE_VERTEX_API_KEY: "vertex-key",
  };
  const saved: Record<string, string | undefined> = {};
  beforeEach(() => {
    for (const [name, value] of Object.entries(ENV)) {
      saved[name] = process.env[name];
      process.env[name] = value;
    }
  });
  afterEach(() => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  const files: MediaFile[] = [
    {
      name: "report.pdf",
      kind: "document",
      mediaType: "application/pdf",
      data: base64("%PDF-1.7 report"),
    },
    {
      name: "talk.mp3",
      kind: "audio",
      mediaType: "audio/mpeg",
      data: base64("sound"),
    },
  ];
  const image = base64("\x89PNG\r\n\x1a\nimage");
  const reply = {
    candidates: [
      {
        content: { role: "model", parts: [{ text: "Hello" }] },
        finishReason: "STOP",
      },
    ],
    usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1 },
  };

  for (const provider of ["google", "vertex"]) {
    for (const stream of [false, true]) {
      test(`${provider} ${stream ? "streaming" : "generate"} sends the metadata`, async () => {
        const requests: { url: string; headers: Headers; body: unknown }[] = [];
        const mock = Object.assign(
          async (
            input: Parameters<typeof fetch>[0],
            init?: Parameters<typeof fetch>[1],
          ) => {
            requests.push({
              url: String(input),
              headers: new Headers(init?.headers),
              body: JSON.parse(String(init?.body)),
            });
            return stream
              ? new Response(`data: ${JSON.stringify(reply)}\n\n`, {
                  headers: { "content-type": "text/event-stream" },
                })
              : Response.json(reply);
          },
          { preconnect: fetch.preconnect },
        );
        const patches = buildPartPatches(
          { pageRange: "2-4", timeRange: "1:00-", resolution: "high" },
          files,
          [{ url: `data:image/png;base64,${image}` }],
        );
        const options = {
          model: resolveModel(
            `${provider}/gemini-3-flash`,
            undefined,
            createPartPatchFetch(patches, mock),
          ),
          messages: [
            {
              role: "user" as const,
              content: [
                { type: "text" as const, text: "Summarize" },
                {
                  type: "image" as const,
                  image: `data:image/png;base64,${image}`,
                },
                ...toFileParts(files),
              ],
            },
          ],
        };
        const text = stream
          ? await streamText(options).text
          : (await generateText(options)).text;
        expect(text).toBe("Hello");
        expect(requests).toHaveLength(1);
        expect(requests[0]?.url).toContain(
          stream ? ":streamGenerateContent" : ":generateContent",
        );
        expect(requests[0]?.headers.get("x-goog-api-key")).toBe(
          `${provider}-key`,
        );
        expect(requests[0]?.body).toMatchObject({
          contents: [
            {
              role: "user",
              parts: [
                { text: "Summarize" },
                {
                  inlineData: { mimeType: "image/png", data: image },
                  mediaResolution: { level: "MEDIA_RESOLUTION_HIGH" },
                },
                {
                  inlineData: {
                    mimeType: "application/pdf",
                    data: files[0]?.data,
                  },
                  documentMetadata: { startPage: 2, endPage: 4 },
                  mediaResolution: { level: "MEDIA_RESOLUTION_HIGH" },
                },
                {
                  inlineData: { mimeType: "audio/mpeg", data: files[1]?.data },
                  audioMetadata: { startOffset: "60s" },
                },
              ],
            },
          ],
        });
      });
    }
  }

  test("a request without the file fails instead of ignoring the flags", async () => {
    const patched = createPartPatchFetch([
      { data: "missing", metadata: { documentMetadata: { startPage: 1 } } },
    ]);
    await expect(
      patched("http://127.0.0.1:1", {
        method: "POST",
        body: JSON.stringify({ contents: [{ parts: [{ text: "hi" }] }] }),
      }),
    ).rejects.toThrow("Could not apply the file-slicing flags");
  });
});

describe("CLI", () => {
  const project = resolve(import.meta.dir, "../..");
  let dir = "";
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "ai-pipe-media-"));
    await Bun.write(join(dir, "report.pdf"), "%PDF-1.7 report");
    await Bun.write(join(dir, "notes.txt"), "plain notes");
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  /** Run the CLI with fetch replaced by one that logs the request body. */
  async function run(args: string[]) {
    const preload = join(dir, "mock.ts");
    await Bun.write(
      preload,
      `globalThis.fetch = Object.assign(async (url, init) => {
        console.error("BODY " + init.body);
        return Response.json({ candidates: [{ content: { parts: [{ text: "ok" }] }, finishReason: "STOP" }] });
      }, { preconnect() {} });`,
    );
    const proc = Bun.spawn(
      [
        "bun",
        "--preload",
        preload,
        join(project, "src/index.ts"),
        "--no-update-check",
        "--no-stream",
        "--no-cache",
        ...args,
      ],
      {
        cwd: dir,
        stdin: new Blob([""]),
        stdout: "pipe",
        stderr: "pipe",
        env: {
          ...process.env,
          HOME: dir,
          GOOGLE_GENERATIVE_AI_API_KEY: "key",
          OPENAI_API_KEY: "key",
        },
      },
    );
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    const body = stderr.match(/^BODY (.*)$/m)?.[1];
    return {
      stdout,
      stderr,
      exitCode,
      body: body === undefined ? undefined : JSON.parse(body),
    };
  }

  const google = ["-m", "google/gemini-3-flash"];
  const pdfPart = {
    inlineData: {
      mimeType: "application/pdf",
      data: base64("%PDF-1.7 report"),
    },
  };

  test("sends a sliced file natively and text files in the prompt", async () => {
    const result = await run([
      ...google,
      "-f",
      "report.pdf",
      "-f",
      "notes.txt",
      "--page-range=-7",
      "Compare",
    ]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe("ok\n");
    expect(result.body.contents).toEqual([
      {
        role: "user",
        parts: [
          { text: "Compare\n\n# notes.txt\n```\nplain notes\n```" },
          { ...pdfPart, documentMetadata: { endPage: 7 } },
        ],
      },
    ]);
  });

  test("a file alone is a complete request", async () => {
    const result = await run([...google, "-f", "report.pdf"]);
    expect(result.exitCode).toBe(0);
    expect(result.body.contents).toEqual([{ role: "user", parts: [pdfPart] }]);
  });

  test("sessions name the file but do not save its bytes", async () => {
    const args = [...google, "-C", "docs"];
    const first = await run([
      ...args,
      "-f",
      "report.pdf",
      "--page-range",
      "2",
      "Summarize",
    ]);
    expect(first.body.contents[0].parts).toEqual([
      { text: "Summarize\n\n[Attached: report.pdf]" },
      { ...pdfPart, documentMetadata: { startPage: 2, endPage: 2 } },
    ]);
    const second = await run([...args, "More"]);
    expect(second.exitCode).toBe(0);
    expect(second.body.contents).toEqual([
      {
        role: "user",
        parts: [{ text: "Summarize\n\n[Attached: report.pdf]" }],
      },
      { role: "model", parts: [{ text: "ok" }] },
      { role: "user", parts: [{ text: "More" }] },
    ]);
  });

  test("rejects invalid use before sending a request", async () => {
    const cases: [string[], string][] = [
      [
        ["-m", "openai/gpt-4o", "-f", "report.pdf", "--page-range", "1", "hi"],
        "--page-range can only be used with google/ and vertex/ models, not openai/gpt-4o.",
      ],
      [
        [...google, "-f", "report.pdf", "--page-range", "7-3", "hi"],
        'Invalid --page-range "7-3"',
      ],
      [
        [...google, "-f", "notes.txt", "--page-range", "1", "hi"],
        "--page-range needs a document",
      ],
      [[...google, "-f", "gone.pdf", "hi"], "File not found: gone.pdf"],
      [
        [...google, "--diff", "a,b", "--fps", "2", "hi"],
        "--diff does not support --fps",
      ],
    ];
    for (const [args, message] of cases) {
      const result = await run(args);
      expect(result.stderr).toContain(message);
      expect(result.exitCode).toBe(1);
      expect(result.body).toBeUndefined();
    }
  });
});
