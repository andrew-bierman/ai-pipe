import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MCPManager } from "../mcp.ts";

const CLI = join(import.meta.dir, "..", "index.ts");
const TIMEOUT = 20_000;

type Message = {
  id?: number;
  method: string;
  params?: { cursor?: string };
};

let home: string;
let cleanups: (() => unknown)[];

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "ai-pipe-mcp-audit-"));
  cleanups = [];
});

afterEach(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
  await rm(home, { recursive: true, force: true });
});

function defaultReply({ method }: Message): object {
  if (method === "initialize") {
    return {
      protocolVersion: "2025-06-18",
      capabilities: { tools: {} },
      serverInfo: { name: "fixture", version: "1" },
    };
  }
  if (method === "tools/list") {
    return { tools: [{ name: "lookup", inputSchema: { type: "object" } }] };
  }
  return { content: [{ type: "text", text: "10 MB" }] };
}

/** A streamable HTTP server. */
function startServer(reply: (message: Message) => object) {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    async fetch(request) {
      if (request.method !== "POST") return new Response(null, { status: 405 });
      const message = (await request.json()) as Message;
      const { id } = message;
      if (id === undefined) return new Response(null, { status: 202 });
      return Response.json({ jsonrpc: "2.0", id, result: reply(message) });
    },
  });
  cleanups.push(() => server.stop(true));
  return { type: "http" as const, url: server.url.href };
}

async function runCli(
  args: string[],
  env: Record<string, string> = {},
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const proc = Bun.spawn(
    [process.execPath, CLI, "--no-update-check", ...args, "hi"],
    {
      cwd: home,
      env: { HOME: home, USERPROFILE: home, PATH: process.env.PATH, ...env },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      timeout: 15_000,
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

/** Run the CLI against a model that calls docs__lookup once. */
async function runAgent(server: { type: "http"; url: string }) {
  let toolResult: string | undefined;
  const model = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const { messages } = (await request.json()) as {
        messages: { role: string; content: string }[];
      };
      const last = messages.at(-1);
      const done = last?.role === "tool";
      if (done) toolResult = last.content;
      const call = {
        id: "c1",
        type: "function",
        function: { name: "docs__lookup", arguments: "{}" },
      };
      const message = done
        ? { role: "assistant", content: "FINAL" }
        : { role: "assistant", content: "", tool_calls: [call] };
      const finish_reason = done ? "stop" : "tool_calls";
      return Response.json({
        id: "x",
        object: "chat.completion",
        created: 1,
        model: "test",
        choices: [{ index: 0, message, finish_reason }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      });
    },
  });
  cleanups.push(() => model.stop(true));
  await Bun.write(
    join(home, "mcp.json"),
    JSON.stringify({ servers: { docs: server } }),
  );
  const result = await runCli(
    [
      ...["-m", "lmstudio/test", "--mcp", "mcp.json"],
      ...["--agent", "--agent-tools", "docs__lookup"],
    ],
    { LM_STUDIO_BASE_URL: new URL("/v1", model.url).href },
  );
  return { ...result, toolResult };
}

describe("tool results the SDK does not handle", () => {
  test.each([
    [
      "audio does not hide the rest of the result",
      {
        content: [
          { type: "text", text: "a transcript" },
          { type: "audio", data: "AAAA", mimeType: "audio/wav" },
        ],
      },
      [
        { type: "text", text: "a transcript" },
        { type: "text", text: "[audio/wav audio omitted]" },
      ],
    ],
    [
      "structured content is used when the content is empty",
      { content: [], structuredContent: { size: 7 } },
      [{ type: "text", text: '{"size":7}' }],
    ],
    [
      "structured content is used when there is no content",
      { structuredContent: { size: 7 } },
      [{ type: "text", text: '{"size":7}' }],
    ],
    [
      "structured content is not repeated when there is content",
      {
        content: [{ type: "text", text: "7 MB" }],
        structuredContent: { size: 7 },
      },
      [{ type: "text", text: "7 MB" }],
    ],
  ])(
    "%s",
    async (_name, callResult, expected) => {
      const { toolResult, ...result } = await runAgent(
        startServer((message) =>
          message.method === "tools/call" ? callResult : defaultReply(message),
        ),
      );
      expect(result).toEqual({ stdout: "FINAL\n", stderr: "", exitCode: 0 });
      expect(JSON.parse(toolResult ?? "null")).toEqual(expected);
    },
    TIMEOUT,
  );
});

test(
  "an empty page cursor can be a cursor or the end of the list",
  async () => {
    const paged = (next: (cursor?: string) => string | undefined) =>
      startServer((message) => {
        if (message.method !== "tools/list") return defaultReply(message);
        const cursor = message.params?.cursor;
        const name = cursor === undefined ? "first" : `page${cursor}`;
        return {
          tools: [{ name, inputSchema: { type: "object" } }],
          nextCursor: next(cursor),
        };
      });
    const warnings: string[] = [];
    const warn = spyOn(console, "warn").mockImplementation((message) => {
      warnings.push(message);
    });
    cleanups.push(() => warn.mockRestore());
    const manager = new MCPManager();
    cleanups.push(() => manager.close());
    await manager.connect({
      servers: {
        end: startServer((message) => ({
          ...defaultReply(message),
          ...(message.method === "tools/list" && { nextCursor: "" }),
        })),
        cursor: paged((cursor) => (cursor === undefined ? "" : undefined)),
      },
    });
    expect(warnings).toEqual([]);
    expect(Object.keys(await manager.getTools())).toEqual([
      "end__lookup",
      "cursor__first",
      "cursor__page",
    ]);
  },
  TIMEOUT,
);

test(
  "a broken inbound stream is not reopened, which would delay the exit",
  async () => {
    // Bun.serve can't reset one connection, so break the stream in the client.
    let inbound: ReadableStreamDefaultController | undefined;
    const realFetch = globalThis.fetch;
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(
      Object.assign(
        async (input: string | URL | Request, init?: RequestInit) => {
          if (init?.method !== "GET") return realFetch(input, init);
          const body = new ReadableStream({
            start(controller) {
              inbound = controller;
            },
          });
          return new Response(body, {
            headers: { "content-type": "text/event-stream" },
          });
        },
        { preconnect: realFetch.preconnect },
      ),
    );
    cleanups.push(() => fetchSpy.mockRestore());
    const manager = new MCPManager();
    cleanups.push(() => manager.close());
    await manager.connect({ servers: { docs: startServer(defaultReply) } });
    const { docs__lookup } = await manager.getTools();

    const timers = spyOn(globalThis, "setTimeout");
    cleanups.push(() => timers.mockRestore());
    inbound?.error(new Error("reset"));
    // The round trip leaves time to see the error.
    const result = await docs__lookup?.execute?.(
      {},
      { toolCallId: "c1", messages: [] },
    );
    expect(result).toMatchObject({ content: [{ text: "10 MB" }] });
    expect(inbound).toBeDefined();
    // The SDK would reopen the stream after a second.
    expect(timers.mock.calls.map(([, delay]) => delay)).not.toContain(1000);
  },
  TIMEOUT,
);

describe("plugins that do not load", () => {
  test.each([
    ["throws", 'throw new Error("no license");', "no license"],
    [
      "has syntax errors",
      "const ok = 1;\nexport const = ;; {\n",
      /line 2: .*Expected identifier/,
    ],
  ])(
    "one that %s is named with the reason",
    async (_name, source, reason) => {
      await Bun.write(join(home, "good.ts"), 'export default { name: "good" }');
      await Bun.write(join(home, "bad.ts"), source);
      await Bun.write(
        join(home, "plugins.json"),
        JSON.stringify([{ path: "good.ts" }, { path: "bad.ts" }]),
      );
      const { stdout, stderr, exitCode } = await runCli(
        ["-m", "lmstudio/test", "--plugins", "plugins.json"],
        { LM_STUDIO_BASE_URL: "http://127.0.0.1:1/v1" },
      );
      expect(stderr).toContain("bad.ts");
      expect(stderr).toMatch(reason);
      expect(stdout).toBe("");
      expect(exitCode).toBe(1);
    },
    TIMEOUT,
  );
});
