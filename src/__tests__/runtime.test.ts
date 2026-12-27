import {
  afterEach,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  spyOn,
  test,
} from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { jsonSchema, tool } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { executeChain } from "../chain.ts";
import { executePrompt } from "../execute.ts";
import { loadHistory, openSession, saveHistory } from "../session.ts";

// Starting a process can take longer than the default 5 seconds on a busy machine.
setDefaultTimeout(30_000);

const SRC = join(import.meta.dir, "..");
const CLI = join(SRC, "index.ts");

interface ChatRequest {
  model: string;
  temperature?: number;
  max_tokens?: number;
  messages: { role: string; content: string }[];
}

interface Reply {
  text?: string;
  /** null leaves the finish reason out, as a dropped connection would. */
  finish?: string | null;
  status?: number;
  /** Keep streaming until the client disconnects. */
  endless?: boolean;
}

let home: string;
let server: Bun.Server<undefined>;
let requests: ChatRequest[];
let reply: (request: ChatRequest) => Reply;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "ai-pipe-runtime-"));
  requests = [];
  reply = () => ({ text: "answer" });
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    async fetch(request) {
      const body = (await request.json()) as ChatRequest & { stream?: boolean };
      requests.push(body);
      const { text = "", finish = "stop", status, endless } = reply(body);
      if (status) return new Response("{}", { status });
      const base = { id: "x", created: 1, model: body.model };
      const usage = {
        prompt_tokens: 10,
        completion_tokens: 3,
        total_tokens: 13,
      };
      if (!body.stream) {
        const message = { role: "assistant", content: text };
        return Response.json({
          ...base,
          choices: [{ index: 0, message, finish_reason: finish }],
          usage,
        });
      }
      const event = (delta: object, finish_reason: string | null) =>
        `data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
      const headers = { "content-type": "text/event-stream" };
      if (endless) {
        return new Response(
          async function* () {
            while (!request.signal.aborted) {
              yield event({ content: `${text}\n` }, null);
              await Bun.sleep(5);
            }
          } as unknown as ReadableStream,
          { headers },
        );
      }
      return new Response(
        event({ content: text }, null) + (finish ? event({}, finish) : ""),
        { headers },
      );
    },
  });
});

afterEach(async () => {
  server.stop(true);
  await rm(home, { recursive: true, force: true });
});

function spawnCli(args: string[], stdin = "") {
  return Bun.spawn([process.execPath, CLI, "--no-update-check", ...args], {
    cwd: home,
    env: {
      HOME: home,
      USERPROFILE: home,
      PATH: process.env.PATH,
      LM_STUDIO_BASE_URL: new URL("/v1", server.url).href,
    },
    stdin: new Blob([stdin]),
    stdout: "pipe",
    stderr: "pipe",
    timeout: 15_000,
  });
}

async function runCli(args: string[], stdin = "") {
  const proc = spawnCli(args, stdin);
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, exitCode };
}

const M = ["-m", "lmstudio/test"];
const history = (name: string) =>
  Bun.file(join(home, ".ai-pipe", "history", `${name}.json`));
const writeConfig = (config: object) =>
  Bun.write(join(home, ".ai-pipe", "config.json"), JSON.stringify(config));

describe("incomplete responses", () => {
  test("a stream without a finish reason fails and is not saved", async () => {
    reply = () => ({ text: "partial", finish: null });
    const result = await runCli([...M, "-C", "s", "hi"]);
    expect(result.stdout).toContain("partial");
    expect(result.stderr).toMatch(/ended (before|without)/);
    expect(result.exitCode).toBe(1);
    expect(await history("s").exists()).toBe(false);
  });

  test("an answer cut off at the token limit warns, succeeds and is not cached", async () => {
    reply = () => ({ text: "cut", finish: "length" });
    for (let i = 0; i < 2; i++) {
      const result = await runCli([...M, "--no-stream", "hi"]);
      expect(result.stderr).toContain("output token limit");
      expect(result.exitCode).toBe(0);
    }
    expect(requests).toHaveLength(2);
  });

  test("an empty reply is not saved", async () => {
    reply = () => ({ text: "" });
    const result = await runCli([...M, "-C", "s", "hi"]);
    expect(result.stderr).toContain("not saved");
    expect(await history("s").exists()).toBe(false);
  });
});

test("a cache hit costs nothing", async () => {
  const args = [...M, "--no-stream", "--cost", "hi"];
  await runCli(args);
  const result = await runCli(args);
  expect(requests).toHaveLength(1);
  expect(result.stderr).toContain("$0.0000 (cache hit)");
});

describe("interruption", () => {
  test.each([
    ["SIGTERM", 143],
    ["SIGINT", 130],
  ] as const)(
    "%s stops the request and cleans up plugins",
    async (signal, code) => {
      reply = () => ({ text: "tick", endless: true });
      const marker = join(home, "cleaned");
      await Bun.write(
        join(home, "plugin.ts"),
        `export default { name: "p", cleanup: () => Bun.write(${JSON.stringify(marker)}, "yes") };`,
      );
      await Bun.write(
        join(home, "plugins.json"),
        JSON.stringify([{ path: "./plugin.ts" }]),
      );
      const proc = spawnCli([...M, "-P", join(home, "plugins.json"), "hi"]);
      await proc.stdout.getReader().read();
      proc.kill(signal);
      expect(await proc.exited).toBe(code);
      expect(await Bun.file(marker).exists()).toBe(true);
    },
  );

  test("a closed pipe stops generation", async () => {
    reply = () => ({ text: "line", endless: true });
    const proc = Bun.spawn(
      [
        "sh",
        "-c",
        `"$0" "$1" --no-update-check -m lmstudio/test hi | head -1`,
        process.execPath,
        CLI,
      ],
      {
        cwd: home,
        env: {
          HOME: home,
          PATH: process.env.PATH,
          LM_STUDIO_BASE_URL: new URL("/v1", server.url).href,
        },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        timeout: 10_000,
      },
    );
    expect(await new Response(proc.stdout).text()).toBe("line\n");
    expect(await new Response(proc.stderr).text()).toBe("");
    expect(await proc.exited).toBe(0);
  });
});

describe("chat", () => {
  test("a failed request in piped chat sets a failure status", async () => {
    reply = () => ({ status: 400 });
    const result = await runCli([...M, "--chat"], "hi\n");
    expect(result.exitCode).toBe(1);
  });

  test("switching models switches system prompt and sampling", async () => {
    await writeConfig({
      system: "global",
      temperature: 0.1,
      providers: { lmstudio: { system: "local", temperature: 0.7 } },
      customProviders: {
        other: { baseURL: new URL("/v1", server.url).href },
      },
    });
    await runCli([...M, "--chat"], "one\n/model other/m\ntwo\n");
    expect(
      requests.map((r) => [r.temperature, r.messages[0]?.content]),
    ).toEqual([
      [0.7, "local"],
      [0.1, "global"],
    ]);
    expect(requests[1]?.messages.map((m) => m.role)).toEqual([
      "system",
      "user",
      "assistant",
      "user",
    ]);
  });

  test("/clear keeps the running cost", async () => {
    const script = `
      import { MockLanguageModelV3, simulateReadableStream } from "ai/test";
      import { startChat } from ${JSON.stringify(join(SRC, "chat.ts"))};
      const usage = {
        inputTokens: { total: 1000000, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
        outputTokens: { total: 0, text: undefined, reasoning: undefined },
      };
      const model = new MockLanguageModelV3({
        doStream: async () => ({
          stream: new ReadableStream({
            start(c) {
              c.enqueue({ type: "text-start", id: "1" });
              c.enqueue({ type: "text-delta", id: "1", delta: "ok" });
              c.enqueue({ type: "text-end", id: "1" });
              c.enqueue({ type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage });
              c.close();
            },
          }),
        }),
      });
      await startChat({ model, modelString: "openai/gpt-4o", markdown: false, showCost: true });
    `;
    const path = join(SRC, "__tests__", `.chat-cost-${process.pid}.ts`);
    await Bun.write(path, script.replace(", simulateReadableStream", ""));
    try {
      const proc = Bun.spawn([process.execPath, path], {
        stdin: new Blob(["one\n/clear\ntwo\n"]),
        stdout: "pipe",
        stderr: "pipe",
        timeout: 15_000,
      });
      const totals = [
        ...(await new Response(proc.stderr).text()).matchAll(
          /session \$([\d.]+)/g,
        ),
      ].map((match) => Number(match[1]));
      expect(totals).toHaveLength(2);
      expect(totals[1]).toBeCloseTo((totals[0] ?? 0) * 2);
    } finally {
      await rm(path, { force: true });
    }
  });
});

describe("diff", () => {
  test("uses each model's settings and fails only when every model fails", async () => {
    await writeConfig({ system: "configured", temperature: 0.3 });
    reply = ({ model }) => (model === "bad" ? { status: 400 } : { text: "ok" });
    const mixed = await runCli([
      "--diff",
      "lmstudio/bad,lmstudio/good",
      "--json",
      "hi",
    ]);
    expect(mixed.exitCode).toBe(0);
    const [bad, good] = JSON.parse(mixed.stdout);
    expect(bad).toMatchObject({ text: "", error: expect.any(String) });
    expect(good).toMatchObject({ text: "ok" });
    expect(good.error).toBeUndefined();
    expect(requests[0]).toMatchObject({ temperature: 0.3 });
    expect(requests[0]?.messages[0]?.content).toBe("configured");

    const failed = await runCli(["-D", "lmstudio/bad,lmstudio/bad", "hi"]);
    expect(failed.exitCode).toBe(1);
  });

  test("rejects an unknown role", async () => {
    const result = await runCli([
      "-D",
      "lmstudio/a,lmstudio/b",
      "-r",
      "nope",
      "hi",
    ]);
    expect(result.stderr).toContain('Role "nope" not found');
    expect(result.exitCode).toBe(1);
    expect(requests).toHaveLength(0);
  });
});

describe("chain", () => {
  const writeChain = (steps: object[]) =>
    Bun.write(join(home, "chain.json"), JSON.stringify(steps));

  test("uses each step's settings and sums usage", async () => {
    await writeConfig({
      temperature: 0.1,
      providers: { lmstudio: { temperature: 0.8 } },
      customProviders: { other: { baseURL: new URL("/v1", server.url).href } },
    });
    await writeChain([
      { prompt: "1 {{input}}" },
      { prompt: "2 {{input}}", model: "other/last" },
    ]);
    const result = await runCli([
      ...M,
      "--chain",
      join(home, "chain.json"),
      "--json",
      "hi",
    ]);
    expect(requests.map((r) => r.temperature)).toEqual([0.8, 0.1]);
    expect(JSON.parse(result.stdout)).toEqual({
      text: "answer",
      model: "other/last",
      finishReason: "stop",
      usage: { inputTokens: 20, outputTokens: 6, totalTokens: 26 },
    });
  });

  test("resolves every model before the first request", async () => {
    const model = new MockLanguageModelV3({});
    await expect(
      executeChain({
        steps: [{ prompt: "a" }, { prompt: "b", model: "nope/x" }],
        initialInput: "",
        defaultModel: model,
        defaultModelString: "openai/gpt-4o",
        config: {},
      }),
    ).rejects.toThrow("Unknown provider");
    expect(model.doGenerateCalls).toHaveLength(0);
  });
});

describe("budget", () => {
  test("is rejected when the price is unknown", async () => {
    const result = await runCli([...M, "--budget", "1", "hi"]);
    expect(result.stderr).toContain("price is unknown");
    expect(result.exitCode).toBe(1);
    expect(requests).toHaveLength(0);
  });

  test("stops an agent between steps", async () => {
    const model = new MockLanguageModelV3({
      doGenerate: async () => ({
        content: [
          { type: "tool-call", toolCallId: "1", toolName: "t", input: "{}" },
        ],
        finishReason: { unified: "tool-calls", raw: "tool_calls" },
        usage: {
          inputTokens: {
            total: 1_000_000,
            noCache: undefined,
            cacheRead: undefined,
            cacheWrite: undefined,
          },
          outputTokens: { total: 0, text: undefined, reasoning: undefined },
        },
        warnings: [],
      }),
    });
    const errors = spyOn(console, "error").mockImplementation(() => {});
    try {
      await expect(
        executePrompt({
          model,
          modelString: "openai/gpt-4o",
          prompt: "go",
          temperature: undefined,
          maxOutputTokens: undefined,
          stream: false,
          json: false,
          markdown: false,
          showCost: false,
          budget: 0.01,
          agent: {
            steps: 5,
            tools: {
              t: tool({
                inputSchema: jsonSchema({ type: "object" }),
                execute: async () => "ok",
              }),
            },
          },
        }),
      ).rejects.toThrow("reached the budget");
    } finally {
      errors.mockRestore();
    }
    expect(model.doGenerateCalls).toHaveLength(1);
  });
});

describe("sessions", () => {
  test("refuses to overwrite a session changed by another process", async () => {
    const name = `race-${crypto.randomUUID()}`;
    await saveHistory(name, [{ role: "user", content: "first" }]);
    const mine = await openSession(name);
    await saveHistory(name, [{ role: "user", content: "theirs" }]);
    await expect(mine.save([])).rejects.toThrow("another process");
    expect(await loadHistory(name)).toEqual([
      { role: "user", content: "theirs" },
    ]);
  });

  test("allows repeated saves, and drops empty replies on load", async () => {
    const name = `empty-${crypto.randomUUID()}`;
    const session = await openSession(name);
    await session.save([{ role: "user", content: "a" }]);
    await session.save([
      { role: "user", content: "a" },
      { role: "assistant", content: "" },
    ]);
    expect(await loadHistory(name)).toEqual([{ role: "user", content: "a" }]);
  });

  test("an explicit --system replaces the saved one, a configured one does not", async () => {
    await runCli([...M, "-C", "s", "-s", "old", "one"]);
    await writeConfig({ system: "configured" });
    await runCli([...M, "-C", "s", "two"]);
    await runCli([...M, "-C", "s", "-s", "new", "three"]);
    expect(requests.map((r) => r.messages[0]?.content)).toEqual([
      "old",
      "old",
      "new",
    ]);
    expect(requests[2]?.messages).toHaveLength(6);
  });
});

describe("command line", () => {
  test("rejects unknown flags before sending anything", async () => {
    const result = await runCli([...M, "--max-tokens", "100", "hi"]);
    expect(result.stderr).toContain("Unknown option: --max-tokens");
    expect(result.exitCode).toBe(1);
    expect(requests).toHaveLength(0);
  });

  test("-V prints the version", async () => {
    const { version } = await Bun.file(join(SRC, "../package.json")).json();
    const proc = Bun.spawn([process.execPath, CLI, "-V"], { stdout: "pipe" });
    expect((await new Response(proc.stdout).text()).trim()).toBe(version);
  });

  test("cache clear removes entries, and other prompts starting with cache are sent", async () => {
    await runCli([...M, "--no-stream", "cache", "invalidation"]);
    expect(requests).toHaveLength(1);
    expect((await runCli(["cache", "clear"])).stdout).toContain("Removed 1 ");
  });

  test("-c selects the directory for roles and templates", async () => {
    const dir = join(home, "custom");
    await Bun.write(join(dir, "roles", "pirate.md"), "Arr");
    await Bun.write(join(dir, "templates", "plain.md"), "Summarize.");
    expect((await runCli(["-c", dir, "--roles"])).stdout).toContain("pirate");
    await runCli(["-c", dir, ...M, "-r", "pirate", "-T", "plain", "my text"]);
    expect(requests[0]?.messages.map((m) => m.content)).toEqual([
      "Arr",
      "Summarize.\n\nmy text",
    ]);
  });

  test("--providers counts keys from apiKeys.json", async () => {
    await Bun.write(
      join(home, ".ai-pipe", "apiKeys.json"),
      JSON.stringify({ groq: "k" }),
    );
    const { stdout } = await runCli(["--providers"]);
    expect(stdout).toMatch(/^groq\s.*✓ set$/m);
    expect(stdout).toMatch(/^mistral\s.*✗ missing$/m);
  });

  test("--env-file adds variables without replacing existing ones", async () => {
    const path = join(home, "vars");
    await Bun.write(
      path,
      "GROQ_API_KEY=k\nLM_STUDIO_BASE_URL=http://127.0.0.1:1/v1\n",
    );
    expect((await runCli(["--env-file", path, "--providers"])).stdout).toMatch(
      /^groq\s.*✓ set$/m,
    );
    expect((await runCli(["--env-file", path, ...M, "hi"])).exitCode).toBe(0);
    const missing = await runCli(["--env-file", join(home, "no"), "hi"]);
    expect(missing.stderr).toContain("Env file not found");
    expect(missing.exitCode).toBe(1);
  });

  test.each(["OPENAI", "ANTHROPIC"])(
    "%s_BASE_URL from --env-file is where the request goes",
    async (vendor) => {
      reply = () => ({ status: 400 });
      const path = join(home, "vars");
      await Bun.write(
        path,
        `${vendor}_API_KEY=k\n${vendor}_BASE_URL=${new URL("/v1", server.url).href}\n`,
      );
      await runCli([
        "--env-file",
        path,
        "-m",
        `${vendor.toLowerCase()}/test`,
        "hi",
      ]);
      expect(requests).toHaveLength(1);
    },
  );
});
