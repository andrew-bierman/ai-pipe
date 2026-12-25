import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CLI = join(import.meta.dir, "..", "index.ts");
const TIMEOUT = 20_000;

interface ToolCall {
  name: string;
  args?: string;
}

interface Reply {
  text?: string;
  calls?: ToolCall[];
  finish?: string;
  reasoning?: string;
  /** Sent as a stream event after the text, in place of a finish reason. */
  error?: object;
  /** Send the text, then nothing until the client disconnects. */
  stall?: boolean;
  /** Fail the whole request with this status and body. */
  status?: number;
  body?: string;
}

let home: string;
let server: Bun.Server<undefined>;
let requests: number;
let reply: () => Reply;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "ai-pipe-streaming-"));
  requests = 0;
  reply = () => ({ text: "answer" });
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    async fetch(request) {
      const body = (await request.json()) as { stream?: boolean };
      requests++;
      const r = reply();
      if (r.status) return new Response(r.body ?? "{}", { status: r.status });
      const finish = r.finish ?? (r.calls ? "tool_calls" : "stop");
      const delta = {
        role: "assistant",
        content: r.text ?? "",
        reasoning_content: r.reasoning,
        tool_calls: r.calls?.map(({ name, args = "{}" }, index) => ({
          index,
          id: `call-${requests}-${index}`,
          type: "function",
          function: { name, arguments: args },
        })),
      };
      const base = { id: "x", created: 1, model: "test" };
      if (!body.stream) {
        return Response.json({
          ...base,
          choices: [{ index: 0, message: delta, finish_reason: finish }],
          usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 },
        });
      }
      const event = (data: object) => `data: ${JSON.stringify(data)}\n\n`;
      const choice = (value: object, finish_reason: string | null) =>
        event({
          ...base,
          choices: [{ index: 0, delta: value, finish_reason }],
        });
      return new Response(
        async function* () {
          yield choice(delta, null);
          if (r.stall) {
            await new Promise((resolve) =>
              request.signal.addEventListener("abort", resolve),
            );
          } else {
            yield r.error ? event({ error: r.error }) : choice({}, finish);
          }
        } as unknown as ReadableStream,
        { headers: { "content-type": "text/event-stream" } },
      );
    },
  });
});

afterEach(async () => {
  server.stop(true);
  await rm(home, { recursive: true, force: true });
});

function spawnCli(args: string[], baseUrl = new URL("/v1", server.url).href) {
  return Bun.spawn(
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
        LM_STUDIO_BASE_URL: baseUrl,
      },
      stdin: new Blob([""]),
      stdout: "pipe",
      stderr: "pipe",
      timeout: 15_000,
    },
  );
}

async function runCli(args: string[], baseUrl?: string) {
  const proc = spawnCli(args, baseUrl);
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, exitCode };
}

const write = (name: string, content: unknown) =>
  Bun.write(
    join(home, name),
    typeof content === "string" ? content : JSON.stringify(content),
  );

describe("a stream that fails after partial text", () => {
  const overloaded = { message: "overloaded\ndetails", type: "server_error" };

  test(
    "ends plain output with a newline and prints the provider's message",
    async () => {
      reply = () => ({ text: "partial", error: overloaded });
      const result = await runCli(["hi"]);
      expect(result).toEqual({
        stdout: "partial\n",
        stderr: "Error: overloaded\n",
        exitCode: 1,
      });
    },
    TIMEOUT,
  );

  test(
    "renders partial markdown on an error",
    async () => {
      reply = () => ({ text: "**partial**", error: overloaded });
      const result = await runCli(["--markdown", "hi"]);
      expect(result.stdout.trim()).toBe("partial");
      expect(result.stderr).toBe("Error: overloaded\n");
      expect(result.exitCode).toBe(1);
    },
    TIMEOUT,
  );

  test(
    "renders partial markdown on a timeout",
    async () => {
      await write(".ai-pipe/config.json", {
        generation: { timeout: { chunkMs: 1000 } },
      });
      reply = () => ({ text: "**partial**", stall: true });
      const result = await runCli(["--markdown", "hi"]);
      expect(result.stdout.trim()).toBe("partial");
      expect(result.stderr).toMatch(/^Error: .*time/i);
      expect(result.exitCode).toBe(1);
    },
    TIMEOUT,
  );

  test(
    "ends plain output with a newline when interrupted",
    async () => {
      reply = () => ({ text: "partial", stall: true });
      const proc = spawnCli(["hi"]);
      const decoder = new TextDecoder();
      let stdout = "";
      for await (const chunk of proc.stdout) {
        stdout += decoder.decode(chunk, { stream: true });
        if (stdout === "partial") proc.kill("SIGINT");
      }
      expect(stdout).toBe("partial\n");
      expect(await new Response(proc.stderr).text()).toBe("");
      expect(await proc.exited).toBe(130);
    },
    TIMEOUT,
  );

  test(
    "never prints text that a plugin has not transformed",
    async () => {
      await write(
        "plugin.ts",
        `export default { name: "p", afterResponse: () => "transformed" };`,
      );
      await write("plugins.json", [{ path: "./plugin.ts" }]);
      reply = () => ({ text: "secret", error: overloaded });
      const result = await runCli(["-P", "plugins.json", "hi"]);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain("partial response was discarded");
      expect(result.stderr).toContain("Error: overloaded");
      expect(result.stderr).not.toContain("secret");
      expect(result.exitCode).toBe(1);
    },
    TIMEOUT,
  );
});

describe("request errors", () => {
  test(
    "an unreachable endpoint is named",
    async () => {
      const { origin } = server.url;
      server.stop(true);
      const result = await runCli(["--retries", "0", "hi"], `${origin}/v1`);
      expect(result.stderr).toContain("Cannot connect to API");
      expect(result.stderr).toContain(`(${origin})`);
      expect(result.stderr).not.toContain("undefined");
      expect(result.stdout).toBe("");
      expect(result.exitCode).toBe(1);
    },
    TIMEOUT,
  );

  test(
    "an exhausted quota is distinguishable from rate limiting",
    async () => {
      reply = () => ({
        status: 429,
        body: JSON.stringify({ error: { message: "You ran out of credits" } }),
      });
      const result = await runCli(["--retries", "0", "hi"]);
      expect(result.stderr).toContain(
        "Rate limited. Please wait and try again.",
      );
      expect(result.stderr).toContain("You ran out of credits");
      expect(result.exitCode).toBe(1);
    },
    TIMEOUT,
  );
});

describe("blank replies", () => {
  const tools = {
    tools: [{ name: "look", parameters: { type: "object", properties: {} } }],
  };
  const calls = [{ name: "look" }, { name: "look" }, { name: "\x1b[31mred" }];
  const onlyCalls =
    "Warning: The model returned only tool calls (look, red). Use --json to see them.";

  test.each([
    ["streamed", [], "\n"],
    ["buffered", ["--no-stream"], "\n"],
    ["text", ["-F", "text"], "\n"],
    ["yaml", ["-F", "yaml"], undefined],
    ["csv", ["-F", "csv"], undefined],
  ] as const)(
    "tool calls are named on stderr (%s)",
    async (_name, args, stdout) => {
      await write("tools.json", tools);
      reply = () => ({ calls });
      const result = await runCli(["--tools", "tools.json", ...args, "hi"]);
      expect(result.stderr).toBe(`${onlyCalls}\n`);
      if (stdout !== undefined) expect(result.stdout).toBe(stdout);
      expect(result.exitCode).toBe(0);
    },
    TIMEOUT,
  );

  test.each([[[]], [["--no-stream"]]])(
    "blank text is reported (%p)",
    async (args) => {
      reply = () => ({ text: " " });
      const result = await runCli([...args, "hi"]);
      expect(result).toEqual({
        stdout: " \n",
        stderr: "Warning: The model returned an empty response.\n",
        exitCode: 0,
      });
    },
    TIMEOUT,
  );

  test(
    "a session prints one warning, which names the tools",
    async () => {
      await write("tools.json", tools);
      reply = () => ({ calls });
      const result = await runCli(["-C", "s", "--tools", "tools.json", "hi"]);
      expect(result.stderr).toBe(`${onlyCalls} This turn was not saved.\n`);
      expect(result.exitCode).toBe(0);
    },
    TIMEOUT,
  );
});

test(
  "a session with a system message prints no SDK warning",
  async () => {
    for (const args of [[], ["--no-stream"]]) {
      const result = await runCli(["-C", "s", "-s", "Be brief", ...args, "hi"]);
      expect(result).toEqual({ stdout: "answer\n", stderr: "", exitCode: 0 });
    }
  },
  TIMEOUT,
);

test(
  "a cache hit prints the same JSON details as the original answer",
  async () => {
    reply = () => ({ text: "answer", reasoning: "because" });
    const first = JSON.parse((await runCli(["--json", "hi"])).stdout);
    const second = JSON.parse((await runCli(["--json", "hi"])).stdout);
    expect(requests).toBe(1);
    expect(first.reasoning).toBe("because");
    expect(second.reasoning).toBe("because");
    expect(second.providerMetadata).toEqual(first.providerMetadata);
  },
  TIMEOUT,
);

test(
  "an agent at its step limit fails even when the provider reports stop",
  async () => {
    await write(
      "mcp.ts",
      `for await (const line of console) {
        const { id, method } = JSON.parse(line);
        if (id === undefined) continue;
        const result = {
          initialize: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "f", version: "1" } },
          "tools/list": { tools: [{ name: "look", inputSchema: { type: "object" } }] },
          "tools/call": { content: [{ type: "text", text: "seen" }] },
        }[method];
        console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
      }`,
    );
    await write("mcp.json", {
      servers: { d: { command: process.execPath, args: ["mcp.ts"] } },
    });
    reply = () => ({ calls: [{ name: "d__look" }], finish: "stop" });
    const result = await runCli([
      "--agent",
      "--mcp",
      "mcp.json",
      "--agent-tools",
      "d__look",
      "--agent-steps",
      "2",
      "--stats",
      "--cost",
      "hi",
    ]);
    expect(requests).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr).toMatch(
      /Stats: .*20 input tokens[\s\S]*Cost: [\s\S]*Error: Agent stopped before producing a final answer/,
    );
    expect(result.exitCode).toBe(1);
  },
  TIMEOUT,
);
