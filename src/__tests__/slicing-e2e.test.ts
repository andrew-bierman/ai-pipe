import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CLI = join(import.meta.dir, "..", "index.ts");
const STDIO_SERVER = join(import.meta.dir, "fixtures", "mcp-stdio-server.ts");
const TIMEOUT = 30_000;

interface GeminiPart {
  text?: string;
  inlineData?: { mimeType: string; data: string };
  functionCall?: { name: string; args: object };
  [field: string]: unknown;
}
interface GeminiRequest {
  path: string;
  body: { contents: { role: string; parts: GeminiPart[] }[] };
}

let home: string;
let requests: GeminiRequest[];
/** Process IDs of the MCP servers that were started. */
let mcpPids: number[];
let respond: (index: number) => GeminiPart | Response;
let server: Bun.Server<undefined>;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "ai-pipe-slicing-"));
  requests = [];
  mcpPids = [];
  respond = () => ({ text: "ok" });
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      if (path === "/start") mcpPids.push(Number(await request.text()));
      if (path === "/start" || path === "/call") return new Response();

      requests.push({
        path,
        body: (await request.json()) as GeminiRequest["body"],
      });
      const part = respond(requests.length - 1);
      if (part instanceof Response) return part;
      const reply = {
        candidates: [
          { content: { role: "model", parts: [part] }, finishReason: "STOP" },
        ],
        usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1 },
      };
      return path.endsWith(":streamGenerateContent")
        ? new Response(`data: ${JSON.stringify(reply)}\n\n`, {
            headers: { "content-type": "text/event-stream" },
          })
        : Response.json(reply);
    },
  });
  // The Google SDKs have no base URL variable. Any other host is refused.
  await write(
    "redirect.ts",
    `const realFetch = globalThis.fetch;
    globalThis.fetch = Object.assign(async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.hostname.endsWith(".googleapis.com"))
        return realFetch(${JSON.stringify(server.url.origin)} + url.pathname + url.search, init);
      if (url.hostname !== "127.0.0.1") throw new Error("Blocked " + url.host);
      return realFetch(input, init);
    }, { preconnect() {} });`,
  );
  await write("report.pdf", "%PDF-1.7 report");
  await write("book.xlsx", "book");
  await write("clip.mp4", "clip");
  await write("photo.png", "\x89PNG photo");
});

afterEach(async () => {
  server.stop(true);
  for (const pid of mcpPids) if (isAlive(pid)) process.kill(pid, "SIGKILL");
  await rm(home, { recursive: true, force: true });
});

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const write = (path: string, content: string | object) =>
  Bun.write(
    join(home, path),
    typeof content === "string" ? content : JSON.stringify(content),
  );

async function run(...args: string[]) {
  const proc = Bun.spawn(
    [
      process.execPath,
      "--preload",
      join(home, "redirect.ts"),
      CLI,
      "--no-update-check",
      ...args,
    ],
    {
      cwd: home,
      env: {
        HOME: home,
        USERPROFILE: home,
        PATH: process.env.PATH,
        GOOGLE_GENERATIVE_AI_API_KEY: "google-key",
        GOOGLE_VERTEX_API_KEY: "vertex-key",
        OPENAI_API_KEY: "openai-key",
        OPENAI_BASE_URL: `${server.url.origin}/v1`,
      },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      timeout: 25_000,
      killSignal: "SIGKILL",
    },
  );
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, exitCode };
}

const GOOGLE = ["-m", "google/gemini-test"];
const PAGE_2 = ["-f", "report.pdf", "--page-range", "2"];
const AGENT = ["--mcp", "mcp.json", "--agent", "--agent-tools", "docs__lookup"];

const writeMcpConfig = () =>
  write("mcp.json", {
    servers: {
      docs: {
        command: process.execPath,
        args: [STDIO_SERVER, server.url.origin],
      },
    },
  });

/** The slicing fields of every attached file in each request. */
const sentSlices = () =>
  requests.map(({ body }) =>
    body.contents
      .flatMap(({ parts }) => parts)
      .filter((part) => part.inlineData)
      .map(({ inlineData: _data, ...fields }) => fields),
  );
const PAGE_2_SENT = [{ documentMetadata: { startPage: 2, endPage: 2 } }];

describe("output modes", () => {
  test.each([
    ["streaming", [], "ok\n"],
    ["--json", ["--json"], '"text": "ok"'],
    ["--raw", ["--raw"], '"text": "ok"'],
    ["--format yaml", ["--format", "yaml"], "text: ok"],
    ["--schema", ["--schema", "schema.json"], '{"answer":"ok"}'],
  ])(
    "%s sends the slice",
    async (_name, flags, output) => {
      await write("schema.json", {
        type: "object",
        properties: { answer: { type: "string" } },
        required: ["answer"],
        additionalProperties: false,
      });
      if (flags.includes("--schema"))
        respond = () => ({ text: '{"answer":"ok"}' });
      const result = await run(...GOOGLE, ...PAGE_2, ...flags, "hi");
      expect(result.stderr).toBe("");
      expect(result.stdout).toContain(output);
      expect(result.exitCode).toBe(0);
      expect(sentSlices()).toEqual([PAGE_2_SENT]);
      expect(requests[0]?.path).toEndWith(
        flags.length ? ":generateContent" : ":streamGenerateContent",
      );
    },
    TIMEOUT,
  );

  test(
    "a retried request is still sliced",
    async () => {
      respond = (index) =>
        index === 0
          ? Response.json(
              { error: { code: 503, message: "busy", status: "UNAVAILABLE" } },
              { status: 503 },
            )
          : { text: "ok" };
      const result = await run(...GOOGLE, ...PAGE_2, "--no-stream", "hi");
      expect(result.exitCode).toBe(0);
      expect(sentSlices()).toEqual([PAGE_2_SENT, PAGE_2_SENT]);
    },
    TIMEOUT,
  );
});

test(
  "the cache is reused only while every slicing value stays the same",
  async () => {
    const files = ["report.pdf", "book.xlsx", "clip.mp4"].flatMap((file) => [
      "-f",
      file,
    ]);
    const base = {
      "page-range": "1",
      sheet: "1",
      cells: "A1",
      "time-range": "1-2",
      fps: "1",
      resolution: "low",
      layers: "page-text",
    };
    const ask = async (values: Record<string, string>) => {
      const flags = Object.entries(values).map(([k, v]) => `--${k}=${v}`);
      const result = await run(
        ...GOOGLE,
        ...files,
        "-i",
        "photo.png",
        "--no-stream",
        ...flags,
        "hi",
      );
      expect(result.stderr).toBe("");
      return requests.length;
    };
    expect(await ask(base)).toBe(1);
    expect(await ask(base)).toBe(1);
    const changes = {
      "page-range": "2",
      sheet: "2",
      cells: "A2",
      "time-range": "1-3",
      fps: "2",
      resolution: "high",
      layers: "page-image",
    };
    let expected = 1;
    for (const [flag, value] of Object.entries(changes)) {
      expect(await ask({ ...base, [flag]: value })).toBe(++expected);
    }
    expect(new Set(sentSlices().map((s) => JSON.stringify(s))).size).toBe(
      expected,
    );

    // The image has no other flag that would tell the two requests apart.
    const image = [...GOOGLE, "-i", "photo.png", "--no-stream", "hi"];
    await run(...image, "--resolution", "low");
    await run(...image, "--resolution", "high");
    await run(...image, "--resolution", "high");
    expect(requests).toHaveLength(expected + 2);
  },
  // This one runs the CLI a dozen times.
  4 * TIMEOUT,
);

describe("agent mode", () => {
  beforeEach(writeMcpConfig);
  const callTool = {
    functionCall: { name: "docs__lookup", args: {} },
    thoughtSignature: "c2lnbmF0dXJl",
  };

  test.each(["google", "vertex"])(
    "%s slices the file in every step, and the session omits its bytes",
    async (provider) => {
      respond = (index) => (index < 2 ? callTool : { text: "final" });
      const result = await run(
        "-m",
        `${provider}/gemini-test`,
        ...PAGE_2,
        ...AGENT,
        "-C",
        "docs",
        "hi",
      );
      expect(result).toEqual({ stdout: "final\n", stderr: "", exitCode: 0 });
      expect(sentSlices()).toEqual([PAGE_2_SENT, PAGE_2_SENT, PAGE_2_SENT]);
      expect(mcpPids).toHaveLength(1);
      expect(mcpPids.filter(isAlive)).toEqual([]);
      expect(
        await Bun.file(join(home, ".ai-pipe/history/docs.json")).json(),
      ).toEqual([
        { role: "user", content: "hi\n\n[Attached: report.pdf]" },
        { role: "assistant", content: "final" },
      ]);
    },
    TIMEOUT,
  );

  test.each([
    [
      "a model error",
      () =>
        Response.json(
          { error: { code: 400, message: "bad file", status: "INVALID" } },
          { status: 400 },
        ),
      "bad file",
    ],
    ["the step limit", () => callTool, "Agent stopped before producing"],
  ])(
    "the MCP server is stopped after %s",
    async (_name, reply, message) => {
      respond = reply;
      const result = await run(
        ...GOOGLE,
        ...PAGE_2,
        ...AGENT,
        "--agent-steps=2",
        "hi",
      );
      expect(result.stderr).toContain(message);
      expect(result.exitCode).toBe(1);
      expect(mcpPids).toHaveLength(1);
      expect(mcpPids.filter(isAlive)).toEqual([]);
    },
    TIMEOUT,
  );

  test.each([
    [["--page-range", "7-3", "-f", "report.pdf"], "Invalid --page-range"],
    [["--fps", "2", "-f", "report.pdf"], "--fps needs a video"],
    [["-m", "nope/x"], 'Unknown provider "nope"'],
    [["--plugins", "gone.json"], "Plugin config not found: gone.json"],
    [["-C", "broken"], "Invalid session history file"],
  ])(
    "%j fails before an MCP server starts",
    async (flags, message) => {
      await write(".ai-pipe/history/broken.json", "{nope");
      const result = await run(...GOOGLE, ...AGENT, ...flags, "hi");
      expect(result.stderr).toContain(message);
      expect(result.exitCode).toBe(1);
      expect(mcpPids).toEqual([]);
      expect(requests).toEqual([]);
    },
    TIMEOUT,
  );
});

describe("model selection", () => {
  test(
    "an alias and a provider default decide whether slicing is allowed",
    async () => {
      await write(".ai-pipe/config.json", {
        model: "docs",
        aliases: { docs: "vertex", fast: "openai/gpt-test" },
        providers: { vertex: { model: "gemini-configured" } },
      });
      expect((await run(...PAGE_2, "hi")).exitCode).toBe(0);
      expect(requests[0]?.path).toBe(
        "/v1/publishers/google/models/gemini-configured:streamGenerateContent",
      );
      expect((await run(...GOOGLE, ...PAGE_2, "hi")).exitCode).toBe(0);
      expect(requests[1]?.path).toContain("/models/gemini-test:");
      expect(sentSlices()).toEqual([PAGE_2_SENT, PAGE_2_SENT]);

      const rejected = await run("-m", "fast", ...PAGE_2, "hi");
      expect(rejected.stderr).toBe(
        "Error: --page-range can only be used with google/ and vertex/ models, not openai/gpt-test.\n",
      );
      expect(rejected.exitCode).toBe(1);
      expect(requests).toHaveLength(2);
    },
    TIMEOUT,
  );

  test(
    "every flag is rejected for the default model and custom providers",
    async () => {
      const flags =
        "--page-range=1 --sheet=1 --cells=A1 --time-range=1-2 --fps=1 --resolution=low --layers=audio";
      const names = flags.replaceAll(/=\S+/g, "").replaceAll(" ", ", ");
      const customProviders = { "my-google": { baseURL: server.url.origin } };
      await write(".ai-pipe/config.json", { customProviders });
      for (const model of [[], ["-m", "my-google/gemini-test"]]) {
        const result = await run(
          ...model,
          "-f",
          "report.pdf",
          ...flags.split(" "),
          "hi",
        );
        expect(result.stderr).toStartWith(`Error: ${names} can only be used`);
        expect(result.exitCode).toBe(1);
      }
      expect(requests).toEqual([]);
    },
    TIMEOUT,
  );
});

test(
  "a repeated slicing flag is rejected instead of keeping only the last",
  async () => {
    const result = await run(
      ...GOOGLE,
      ...PAGE_2,
      "-f",
      "report.pdf",
      "--pageRange=5",
      "hi",
    );
    expect(result.stderr).toContain("--page-range can only be given once");
    expect(result.exitCode).toBe(1);
    expect(requests).toEqual([]);
  },
  TIMEOUT,
);
