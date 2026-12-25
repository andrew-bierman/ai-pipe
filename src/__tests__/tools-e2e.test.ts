import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CLI = join(import.meta.dir, "..", "index.ts");
const TIMEOUT = 20_000;

interface ChatRequest {
  stream?: boolean;
  messages: { role: string; content: string }[];
  tools?: unknown[];
}

let home: string;
let server: Bun.Server<undefined>;
let requests: ChatRequest[];
let reply: { message: object; finish: string } | { status: number };

const ANSWER = {
  message: { role: "assistant", content: "answer" },
  finish: "stop",
};
const TOOL_CALL = {
  message: {
    role: "assistant",
    content: "",
    tool_calls: [
      {
        index: 0,
        id: "call_1",
        type: "function",
        function: { name: "look", arguments: '{"q":"cats"}' },
      },
    ],
  },
  finish: "tool_calls",
};

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "ai-pipe-tools-e2e-"));
  requests = [];
  reply = ANSWER;
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const body = (await request.json()) as ChatRequest;
      requests.push(body);
      if ("status" in reply) {
        return Response.json(
          { error: { message: "upstream refused" } },
          { status: reply.status },
        );
      }
      const base = { id: "x", created: 1, model: "test" };
      const { message, finish } = reply;
      if (!body.stream) {
        return Response.json({
          ...base,
          choices: [{ index: 0, message, finish_reason: finish }],
        });
      }
      const event = (delta: object, finish_reason: string | null) =>
        `data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
      return new Response(event(message, null) + event({}, finish), {
        headers: { "content-type": "text/event-stream" },
      });
    },
  });
});

afterEach(async () => {
  server.stop(true);
  await rm(home, { recursive: true, force: true });
});

async function runCli(args: string[], files: Record<string, string> = {}) {
  for (const [name, content] of Object.entries(files)) {
    await Bun.write(join(home, name), content);
  }
  const proc = Bun.spawn(
    [
      process.execPath,
      CLI,
      "--no-update-check",
      "-m",
      "lmstudio/test",
      ...args,
    ],
    {
      cwd: home,
      env: {
        HOME: home,
        USERPROFILE: home,
        PATH: process.env.PATH,
        LM_STUDIO_BASE_URL: new URL("/v1", server.url).href,
      },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      timeout: 15_000,
    },
  );
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, exitCode };
}

describe("--tools", () => {
  const parameters = {
    type: "object",
    properties: { q: { type: "string" } },
    required: ["q"],
  };
  const files = {
    "tools.json": JSON.stringify({
      tools: [
        { name: "look", description: "Look it up", parameters },
        { name: "ping", parameters: {} },
      ],
    }),
  };

  test(
    "sends the definitions and reports the tool call in --json",
    async () => {
      reply = TOOL_CALL;
      const result = await runCli(
        ["--json", "--tools", "tools.json", "hi"],
        files,
      );
      expect(result.exitCode).toBe(0);
      expect(requests).toHaveLength(1);
      expect(requests[0]?.tools).toMatchObject([
        {
          type: "function",
          function: { name: "look", description: "Look it up", parameters },
        },
        {
          type: "function",
          function: {
            name: "ping",
            parameters: { type: "object", properties: {} },
          },
        },
      ]);
      const output = JSON.parse(result.stdout);
      expect(output.finishReason).toBe("tool-calls");
      expect(JSON.stringify(output.toolCalls)).toContain('"look"');
      expect(JSON.stringify(output.toolCalls)).toContain('"cats"');
    },
    TIMEOUT,
  );

  test.each([
    ["streamed", [], true],
    ["unstreamed", ["--no-stream"], false],
  ] as const)(
    "sends the definitions on the %s text path",
    async (_label, flags, streamed) => {
      const result = await runCli(
        [...flags, "--tools", "tools.json", "hi"],
        files,
      );
      expect(result).toEqual({ stdout: "answer\n", stderr: "", exitCode: 0 });
      expect(requests[0]?.stream ?? false).toBe(streamed);
      expect(requests[0]?.tools).toHaveLength(2);
    },
    TIMEOUT,
  );

  test(
    "an empty --tools= fails before a request is sent",
    async () => {
      const result = await runCli(["--tools=", "hi"]);
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("Tools config path is empty");
      expect(requests).toHaveLength(0);
    },
    TIMEOUT,
  );
});

describe("--plugins", () => {
  const CONFIG = JSON.stringify([{ path: "./plugin.ts" }]);
  const ARGS = ["--plugins", "plugins.json", "hello"];

  test.each([
    ["streamed", []],
    ["unstreamed", ["--no-stream"]],
  ] as const)(
    "a log-only plugin leaves the %s prompt and answer alone",
    async (_label, flags) => {
      const result = await runCli([...flags, ...ARGS], {
        "plugins.json": CONFIG,
        "plugin.ts":
          'export default { name: "log", beforeRequest({ prompt }) { console.error("in " + prompt); }, async afterResponse({ text }) { console.error("out " + text); } };',
      });
      expect(result).toEqual({
        stdout: "answer\n",
        stderr: "in hello\nout answer\n",
        exitCode: 0,
      });
      expect(requests[0]?.messages.at(-1)?.content).toBe("hello");
    },
    TIMEOUT,
  );

  const BAD_CLEANUP = {
    "plugins.json": CONFIG,
    "plugin.ts":
      'export default { name: "bad", cleanup() { throw new Error("cleanup broke"); } };',
  };
  const WARNING = 'Warning: Plugin "bad" failed in cleanup: cleanup broke';

  test(
    "a throwing cleanup keeps a successful exit code",
    async () => {
      expect(await runCli(ARGS, BAD_CLEANUP)).toEqual({
        stdout: "answer\n",
        stderr: `${WARNING}\n`,
        exitCode: 0,
      });
    },
    TIMEOUT,
  );

  test(
    "a throwing cleanup does not hide why the request failed",
    async () => {
      reply = { status: 400 };
      const result = await runCli(ARGS, BAD_CLEANUP);
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain(WARNING);
      expect(result.stderr).toContain("API returned 400");
    },
    TIMEOUT,
  );
});
