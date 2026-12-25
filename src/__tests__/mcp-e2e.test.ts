import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type MCPConfig, MCPManager, type ServerConfig } from "../mcp.ts";

const CLI = join(import.meta.dir, "..", "index.ts");
const STDIO_SERVER = join(import.meta.dir, "fixtures", "mcp-stdio-server.ts");
const TIMEOUT = 20_000;

let home: string;
let pids: number[];
let cleanups: (() => unknown)[];
/** Settles when a stdio fixture reports the request that it was told to hang on. */
let called: PromiseWithResolvers<void>;
let events: Bun.Server<undefined>;

function serve(fetch: (request: Request) => Response | Promise<Response>) {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    fetch,
  });
  cleanups.push(() => server.stop(true));
  return server;
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

beforeEach(async () => {
  home = await realpath(await mkdtemp(join(tmpdir(), "ai-pipe-mcp-")));
  pids = [];
  cleanups = [];
  called = Promise.withResolvers();
  events = serve(async (request) => {
    if (request.url.endsWith("/start")) pids.push(Number(await request.text()));
    else called.resolve();
    return new Response();
  });
});

afterEach(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
  for (const pid of pids) if (isAlive(pid)) process.kill(pid, "SIGKILL");
  await rm(home, { recursive: true, force: true });
});

const stdio = (...modes: string[]) => ({
  command: process.execPath,
  args: [STDIO_SERVER, events.url.origin, ...modes],
});

type Message = { id?: number; method: string; params?: { cursor?: string } };
/** A result, a JSON-RPC `{ error }`, a raw Response, or nothing. */
type Reply = object | undefined | Promise<object | undefined>;

const LOOKUP = { tools: [{ name: "lookup", inputSchema: { type: "object" } }] };

function defaultReply({ method }: Message): object {
  if (method === "initialize") {
    return {
      protocolVersion: "2025-06-18",
      capabilities: { tools: {} },
      serverInfo: { name: "fixture", version: "1" },
    };
  }
  if (method === "tools/list") return LOOKUP;
  return { content: [{ type: "text", text: "10 MB" }] };
}

const EVENT_STREAM = { headers: { "content-type": "text/event-stream" } };
const toEvent = (id: number, reply: object) =>
  `data: ${JSON.stringify({ jsonrpc: "2.0", id, ...("error" in reply ? reply : { result: reply }) })}\n\n`;

/** An SSE server. `reply` may drop the connection instead of answering. */
function startSse(
  reply: (message: Message, drop: (hard: boolean) => void) => Reply,
  endpoint = "/post",
) {
  let stream: ReadableStreamDefaultController<string>;
  const server = serve(async (request) => {
    if (request.method === "GET") {
      const body = new ReadableStream<string>({
        start(controller) {
          stream = controller;
          controller.enqueue(`event: endpoint\ndata: ${endpoint}\n\n`);
        },
      });
      return new Response(
        body.pipeThrough(new TextEncoderStream()),
        EVENT_STREAM,
      );
    }
    const message = (await request.json()) as Message;
    if (message.id === undefined) return new Response(null, { status: 202 });
    const result = await reply(message, (hard) => {
      if (hard) server.stop(true);
      else stream.close();
    });
    if (result instanceof Response) return result;
    if (result) stream.enqueue(toEvent(message.id, result));
    return new Response(null, { status: 202 });
  });
  return { url: `${server.url}mcp` };
}

/** A streamable HTTP server. No result ends the response without a reply. */
function startHttp(
  reply: (message: Message) => Reply,
  onRequest?: (request: Request) => Response | Promise<Response> | undefined,
) {
  const server = serve(async (request) => {
    const early = await onRequest?.(request);
    if (early) return early;
    if (request.method !== "POST") return new Response(null, { status: 405 });
    const message = (await request.json()) as Message;
    if (message.id === undefined) return new Response(null, { status: 202 });
    const result = await reply(message);
    if (result instanceof Response) return result;
    return new Response(
      result ? toEvent(message.id, result) : ": working\n\ndata: {",
      EVENT_STREAM,
    );
  });
  return { type: "http" as const, url: `${server.url}mcp` };
}

/** Run the CLI against a model that calls docs__lookup once. */
async function startAgent(server: ServerConfig) {
  const toolResults: string[] = [];
  const model = serve(async (request) => {
    const body = (await request.json()) as {
      messages: { role: string; content: string }[];
    };
    const last = body.messages.at(-1);
    const done = last?.role === "tool";
    if (done) toolResults.push(last.content);
    const call = {
      id: "c1",
      type: "function",
      function: { name: "docs__lookup", arguments: "{}" },
    };
    return Response.json({
      id: "x",
      object: "chat.completion",
      created: 1,
      model: "test",
      choices: [
        {
          index: 0,
          message: done
            ? { role: "assistant", content: "FINAL" }
            : { role: "assistant", content: "", tool_calls: [call] },
          finish_reason: done ? "stop" : "tool_calls",
        },
      ],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    });
  });
  const configPath = join(home, "mcp.json");
  await Bun.write(configPath, JSON.stringify({ servers: { docs: server } }));
  const args = ["-m", "lmstudio/test", "--no-update-check"];
  args.push("--mcp", configPath, "--agent", "--agent-tools", "docs__lookup");
  const proc = Bun.spawn([process.execPath, CLI, ...args, "hi"], {
    cwd: home,
    env: {
      HOME: home,
      USERPROFILE: home,
      PATH: process.env.PATH,
      LM_STUDIO_BASE_URL: new URL("/v1", model.url).href,
    },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout: 15_000,
    killSignal: "SIGKILL",
  });
  const finished = Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]).then(([stdout, stderr, exitCode]) => ({
    stdout,
    stderr,
    exitCode,
    toolResult: toolResults.join(),
  }));
  return { proc, finished };
}

const runAgent = async (server: ServerConfig) =>
  (await startAgent(server)).finished;

/** Connect in this process, collecting the warnings. */
async function connect(
  servers: MCPConfig["servers"],
  options: ConstructorParameters<typeof MCPManager>[0] = {},
  signal?: AbortSignal,
) {
  const manager = new MCPManager(options);
  cleanups.push(() => manager.close());
  const warnings: string[] = [];
  const warn = spyOn(console, "warn").mockImplementation((message) => {
    warnings.push(message);
  });
  cleanups.push(() => warn.mockRestore());
  await manager.connect({ servers }, signal);
  return { manager, warnings };
}

describe("agent runs over a URL", () => {
  test(
    "SSE is the default",
    async () => {
      const result = await runAgent(startSse(defaultReply));
      expect(result).toEqual({
        stdout: "FINAL\n",
        stderr: "",
        exitCode: 0,
        toolResult: expect.stringContaining("10 MB"),
      });
    },
    TIMEOUT,
  );

  test(
    "streamable HTTP sends the configured headers",
    async () => {
      const server = startHttp(defaultReply, (request) =>
        request.headers.get("authorization") === "Bearer sekret"
          ? undefined
          : new Response("denied", { status: 401 }),
      );
      const headers = { Authorization: "Bearer sekret" };
      const result = await runAgent({ ...server, headers });
      expect(result).toEqual({
        stdout: "FINAL\n",
        stderr: "",
        exitCode: 0,
        toolResult: expect.stringContaining("10 MB"),
      });

      headers.Authorization = "Bearer wr0ng";
      const denied = await runAgent({ ...server, headers });
      expect(denied.exitCode).toBe(1);
      expect(denied.stderr).toContain('MCP server "docs"');
      expect(denied.stderr).toContain("401");
      expect(denied.stderr).not.toContain("wr0ng");
    },
    TIMEOUT,
  );

  for (const hard of [false, true]) {
    test(
      `a ${hard ? "reset" : "closed"} SSE stream fails the pending call`,
      async () => {
        const server = startSse((message, drop) => {
          if (message.method !== "tools/call") return defaultReply(message);
          drop(hard);
        });
        const result = await runAgent(server);
        expect(result.toolResult).toStartWith('MCP server "docs": ');
        expect(result.stdout).toBe("FINAL\n");
        expect(result.stderr).toBe("");
        expect(result.exitCode).toBe(0);
      },
      TIMEOUT,
    );
  }

  test(
    "an HTTP response stream that ends early fails the pending call",
    async () => {
      const result = await runAgent(
        startHttp((message) =>
          message.method === "tools/call" ? undefined : defaultReply(message),
        ),
      );
      expect(result.toolResult).toBe(
        'MCP server "docs": Connection closed before a reply',
      );
      expect(result.stdout).toBe("FINAL\n");
      expect(result.exitCode).toBe(0);
    },
    TIMEOUT,
  );
});

describe("agent runs over stdio", () => {
  test.each([
    ["is-error", "permission denied"],
    ["rpc-error", 'MCP server "docs": bad params'],
    ["crash-call", 'MCP server "docs": Connection closed'],
  ])(
    "%s reaches the model",
    async (mode, expected) => {
      const result = await runAgent(stdio(mode));
      expect(result.toolResult).toContain(expected);
      expect(result.stdout).toBe("FINAL\n");
      expect(result.exitCode).toBe(0);
    },
    TIMEOUT,
  );

  test.skipIf(process.platform === "win32").each([
    ["finishes", [], '"type":"text"'],
    ["crashes", ["crash-call"], 'MCP server "docs": Connection closed'],
  ])(
    "a server that %s does not have to stop its helper process",
    async (_name, modes, expected) => {
      const result = await runAgent(stdio("helper", ...modes));
      expect(result.toolResult).toContain(expected);
      expect(result.stdout).toBe("FINAL\n");
      expect(result.exitCode).toBe(0);
      // The helper was still there, so the run did not wait for it.
      expect(pids.map(isAlive)).toEqual([true, false]);
    },
    TIMEOUT,
  );

  test(
    "the server runs in the configured cwd",
    async () => {
      const cwd = await realpath(tmpdir());
      const result = await runAgent({ ...stdio(), cwd });
      expect(result.toolResult).toContain(`"${cwd}"`);
    },
    TIMEOUT,
  );

  test(
    "Ctrl+C during a call exits 130 and kills a server that ignores SIGTERM",
    async () => {
      const { proc, finished } = await startAgent(
        stdio("hang-call", "ignore-sigterm"),
      );
      await called.promise;
      proc.kill("SIGINT");
      const { stdout, exitCode } = await finished;
      expect(exitCode).toBe(130);
      expect(stdout).toBe("");
      expect(pids).toHaveLength(1);
      expect(pids.filter(isAlive)).toEqual([]);
    },
    TIMEOUT,
  );
});

describe("MCPManager", () => {
  test(
    "bad servers are named and do not affect healthy ones",
    async () => {
      const { manager, warnings } = await connect(
        {
          hanging: startHttp(({ method }) => {
            if (method === "initialize") return new Promise(() => {});
          }),
          first: startHttp(defaultReply),
          "hanging-list": startHttp((message) =>
            message.method === "tools/list"
              ? new Promise(() => {})
              : defaultReply(message),
          ),
          "no-tools": startHttp((message) => ({
            ...defaultReply(message),
            capabilities: {},
          })),
          failing: startHttp(
            defaultReply,
            () => new Response("db down", { status: 500 }),
          ),
          second: startSse(defaultReply),
        },
        { connectTimeoutMs: 3000 },
      );
      expect(Object.keys(await manager.getTools())).toEqual([
        "first__lookup",
        "second__lookup",
      ]);
      expect(manager.serverCount).toBe(2);
      expect(warnings.map((warning) => warning.split('"')[1])).toEqual([
        "hanging",
        "hanging-list",
        "no-tools",
        "failing",
      ]);
      expect(warnings[0]).toContain("no response within 3s");
      expect(warnings[1]).toContain("no response within 3s");
      expect(warnings[2]).toContain("does not support tools");
      expect(warnings[3]).toContain("db down");
    },
    TIMEOUT,
  );

  test(
    "servers connect and list in parallel",
    async () => {
      // Each server only answers once the other has the same request.
      const waiting = new Map<string, () => void>();
      const reply = async (message: Message) => {
        const other = waiting.get(message.method);
        if (other) other();
        else {
          await new Promise<void>((resolve) =>
            waiting.set(message.method, resolve),
          );
        }
        return defaultReply(message);
      };
      const { manager, warnings } = await connect({
        a: startHttp(reply),
        b: startHttp(reply),
      });
      expect(warnings).toEqual([]);
      expect(Object.keys(await manager.getTools())).toEqual([
        "a__lookup",
        "b__lookup",
      ]);
    },
    TIMEOUT,
  );

  test(
    "an SSE stream that ends before the endpoint fails at once",
    async () => {
      const server = serve(() => new Response(": hi\n\n", EVENT_STREAM));
      const { warnings } = await connect(
        { docs: { url: server.url.href } },
        { connectTimeoutMs: 60_000 },
      );
      expect(warnings).toEqual([
        expect.stringContaining("the server closed the connection"),
      ]);
    },
    TIMEOUT,
  );

  test(
    "a redirect is reported without the query, which may hold a key",
    async () => {
      const redirect = (request: Request) =>
        Response.redirect(request.url.replace("/mcp", "/mcp/"), 307);
      const moved = startHttp(defaultReply, redirect);
      const later = startHttp(async (message) =>
        message.method === "tools/call"
          ? Response.redirect("/login?key=sekret", 302)
          : defaultReply(message),
      );
      const { manager, warnings } = await connect({
        moved: { ...moved, url: `${moved.url}?key=sekret` },
        later: { ...later, url: `${later.url}?key=sekret` },
      });
      expect(warnings).toEqual([
        expect.stringContaining(`the server redirects to ${moved.url}/. If`),
      ]);
      const { later__lookup } = await manager.getTools();
      const error = await Promise.resolve(
        later__lookup?.execute?.({}, { toolCallId: "c1", messages: [] }),
      ).catch((err: Error) => err.message);
      expect(error).toContain('MCP server "later": the server redirects to ');
      expect(error).toContain("/login. If");
      expect(warnings.join() + error).not.toContain("sekret");
    },
    TIMEOUT,
  );

  test(
    "an abort stops connecting at once",
    async () => {
      const controller = new AbortController();
      const reason = new Error("Interrupted.");
      const server = startHttp(() => {
        controller.abort(reason);
        return new Promise(() => {});
      });
      await expect(
        connect({ server }, { connectTimeoutMs: 60_000 }, controller.signal),
      ).rejects.toBe(reason);
    },
    TIMEOUT,
  );

  test(
    "follows pages and stops when a cursor repeats",
    async () => {
      const paged = (next: Record<string, string>) =>
        startHttp((message) => {
          if (message.method !== "tools/list") return defaultReply(message);
          const cursor = message.params?.cursor ?? "p1";
          return {
            tools: [{ name: cursor, inputSchema: { type: "object" } }],
            nextCursor: next[cursor],
          };
        });
      const { manager, warnings } = await connect({
        pages: paged({ p1: "p2", p2: "p3" }),
        loop: paged({ p1: "p2", p2: "p2" }),
      });
      expect(Object.keys(await manager.getTools())).toEqual([
        "pages__p1",
        "pages__p2",
        "pages__p3",
      ]);
      expect(warnings).toEqual([
        expect.stringMatching(/"loop".*repeats the page cursor "p2"/),
      ]);
    },
    TIMEOUT,
  );

  test(
    "checks the names of selected tools",
    async () => {
      const long = "x".repeat(70);
      const tools = ["ok", "files.read", long].map((name) => ({
        name,
        inputSchema: { type: "object" },
      }));
      const server = startHttp((message) =>
        message.method === "tools/list" ? { tools } : defaultReply(message),
      );
      const { manager, warnings } = await connect({
        docs: server,
        "my docs": server,
      });
      const select = async (name: string) =>
        Object.keys(await manager.getTools(new Set([name])));

      expect(await select("docs__ok")).toEqual(["docs__ok"]);
      expect(warnings).toEqual([]);
      expect(await select("docs__files.read")).toEqual(["docs__files.read"]);
      expect(await select(`docs__${long}`)).toEqual([`docs__${long}`]);
      expect(warnings).toEqual([
        expect.stringContaining('"docs__files.read"'),
        expect.stringContaining(`"docs__${long}"`),
      ]);
      expect(await select("my docs__ok")).toEqual(["my docs__ok"]);
      expect(warnings[2]).toMatch(/"my docs__ok".*rename the server/);
    },
    TIMEOUT,
  );

  test(
    "a tool name that two servers share is ambiguous",
    async () => {
      const named = (name: string) =>
        startHttp((message) =>
          message.method === "tools/list"
            ? { tools: [{ name, inputSchema: { type: "object" } }] }
            : defaultReply(message),
        );
      const { manager } = await connect({
        a: named("b__c"),
        a__b: named("c"),
      });
      await expect(manager.getTools(new Set(["a__b__c"]))).rejects.toThrow(
        'Ambiguous MCP tool name "a__b__c"',
      );
    },
    TIMEOUT,
  );

  test(
    "close kills a server that ignores SIGTERM",
    async () => {
      const { manager } = await connect(
        { docs: stdio("ignore-sigterm") },
        { closeTimeoutMs: 200 },
      );
      expect(manager.serverCount).toBe(1);
      await manager.close();
      expect(pids).toHaveLength(1);
      expect(pids.filter(isAlive)).toEqual([]);
    },
    TIMEOUT,
  );

  test(
    "close kills a server that never finished connecting",
    async () => {
      const controller = new AbortController();
      const manager = new MCPManager({ closeTimeoutMs: 200 });
      cleanups.push(() => manager.close());
      const connecting = manager.connect(
        { servers: { docs: stdio("ignore-sigterm", "hang-init") } },
        controller.signal,
      );
      await called.promise;
      controller.abort(new Error("Interrupted."));
      await expect(connecting).rejects.toThrow("Interrupted.");
      await manager.close();
      expect(pids).toHaveLength(1);
      expect(pids.filter(isAlive)).toEqual([]);
    },
    TIMEOUT,
  );

  test(
    "SSE setup failures keep the server's own error",
    async () => {
      const { warnings } = await connect({
        denied: startSse(() => new Response("bad key", { status: 401 })),
        init: startSse(() => ({ error: { code: -1, message: "no license" } })),
        protocol: startSse((message) => ({
          ...defaultReply(message),
          protocolVersion: "1999",
        })),
        origin: startSse(defaultReply, "http://other.test/"),
      });
      expect(warnings).toEqual([
        expect.stringMatching(/"denied".*401.*bad key/),
        expect.stringMatching(/"init".*no license/),
        expect.stringMatching(/"protocol".*1999/),
        expect.stringMatching(/"origin".*Endpoint origin does not match/),
      ]);
    },
    TIMEOUT,
  );

  test(
    "server text in errors is one short line",
    async () => {
      const page = "<p>\n".repeat(200_000);
      const { manager, warnings } = await connect({
        failing: startHttp(
          defaultReply,
          () => new Response(page, { status: 500 }),
        ),
        docs: startHttp((message) =>
          message.method === "tools/call"
            ? { error: { code: -1, message: page } }
            : defaultReply(message),
        ),
      });
      expect(warnings).toHaveLength(1);
      expect(warnings[0]?.length).toBeLessThan(400);
      expect(warnings[0]).toMatch(/^.*"failing".*HTTP 500.*<p>.*…$/);
      const { docs__lookup } = await manager.getTools();
      const error = await Promise.resolve(
        docs__lookup?.execute?.({}, { toolCallId: "c1", messages: [] }),
      ).catch((err: Error) => err.message);
      expect(error.length).toBeLessThan(400);
      expect(error).toMatch(/^MCP server "docs": <p>.*…$/);
    },
    TIMEOUT,
  );

  test(
    "disabled servers are skipped",
    async () => {
      const { manager, warnings } = await connect({
        off: { ...stdio(), disabled: true },
        on: { ...startHttp(defaultReply), disabled: false },
      });
      expect(Object.keys(await manager.getTools())).toEqual(["on__lookup"]);
      expect(warnings).toEqual([]);
      expect(pids).toEqual([]);
    },
    TIMEOUT,
  );

  test(
    "close does not wait for an HTTP server that never ends the session",
    async () => {
      const deleted = Promise.withResolvers<void>();
      const server = startHttp(defaultReply, (request) => {
        if (request.method === "DELETE") {
          deleted.resolve();
          return new Promise(() => {});
        }
        if (request.method === "GET") {
          return new Response(null, {
            status: 405,
            headers: { "mcp-session-id": "s1" },
          });
        }
        return undefined;
      });
      const { manager } = await connect({ server }, { closeTimeoutMs: 200 });
      await manager.close();
      await deleted.promise;
    },
    TIMEOUT,
  );
});
