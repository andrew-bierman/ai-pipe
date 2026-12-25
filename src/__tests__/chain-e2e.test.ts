import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { type ChainStep, executeChain } from "../chain.ts";

const CLI = join(import.meta.dir, "..", "index.ts");
const TIMEOUT = 20_000;

interface ChatRequest {
  model: string;
  messages: { role: string; content: string }[];
}

let home: string;
let server: Bun.Server<undefined>;
let requests: ChatRequest[];
let reply: (request: ChatRequest) => string | Response | Promise<Response>;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "ai-pipe-chain-"));
  requests = [];
  reply = () => "answer";
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    async fetch(request) {
      const body = (await request.json()) as ChatRequest;
      requests.push(body);
      const content = await reply(body);
      if (content instanceof Response) return content;
      return Response.json({
        id: "x",
        created: 1,
        model: body.model,
        choices: [
          {
            index: 0,
            message: { role: "assistant", content },
            finish_reason: "stop",
          },
        ],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      });
    },
  });
});

afterEach(async () => {
  server.stop(true);
  await rm(home, { recursive: true, force: true });
});

function spawnCli(args: string[]) {
  return Bun.spawn(
    [process.execPath, CLI, "--no-update-check", "-m", "lmstudio/a", ...args],
    {
      cwd: home,
      env: {
        HOME: home,
        USERPROFILE: home,
        PATH: process.env.PATH,
        LM_STUDIO_BASE_URL: new URL("/v1", server.url).href,
      },
      stdin: new Blob([""]),
      stdout: "pipe",
      stderr: "pipe",
      timeout: 15_000,
    },
  );
}

async function finish(proc: ReturnType<typeof spawnCli>) {
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, exitCode };
}

async function startChain(config: object[] | string) {
  const content = typeof config === "string" ? config : JSON.stringify(config);
  await Bun.write(join(home, "chain.json"), content);
  return spawnCli(["--chain", "chain.json", "--retries", "0", "hi"]);
}

const runChain = async (config: object[] | string) =>
  finish(await startChain(config));

describe("CLI: --chain errors", () => {
  test(
    "a blank step stops the chain",
    async () => {
      reply = () => "";
      const result = await runChain([{ prompt: "1" }, { prompt: "2" }]);
      expect(result.stderr).toContain("Step 1 returned an empty response");
      expect(result.stdout).toBe("");
      expect(result.exitCode).toBe(1);
      expect(requests).toHaveLength(1);
    },
    TIMEOUT,
  );

  test(
    "an API error names the failing step and its model",
    async () => {
      reply = ({ model }) =>
        model === "b" ? new Response("{}", { status: 401 }) : "ok";
      const result = await runChain([
        { prompt: "1" },
        { prompt: "2", model: "lmstudio/b" },
      ]);
      expect(result.stderr).toContain("Step 2 (lmstudio/b): Invalid API key.");
      expect(result.exitCode).toBe(1);
      expect(requests).toHaveLength(2);
    },
    TIMEOUT,
  );

  test(
    "a misspelled key fails on one line before any request",
    async () => {
      const result = await runChain([{ prompt: "1", sytem: "x" }]);
      expect(result.stderr.trim()).toMatch(
        /^Error: Invalid chain config chain\.json: step 1: .*"sytem".*$/,
      );
      expect(result.exitCode).toBe(1);
      expect(requests).toHaveLength(0);
    },
    TIMEOUT,
  );

  test(
    "invalid JSON names the file",
    async () => {
      const result = await runChain('[{"prompt": "x",}');
      expect(result.stderr).toContain(
        "Invalid JSON in chain config chain.json",
      );
      expect(result.exitCode).toBe(1);
    },
    TIMEOUT,
  );

  test(
    "Ctrl+C during a step exits with 130 and no error",
    async () => {
      const received = Promise.withResolvers<void>();
      reply = () => {
        received.resolve();
        return new Promise<Response>(() => {});
      };
      const proc = await startChain([{ prompt: "1" }, { prompt: "2" }]);
      await received.promise;
      proc.kill("SIGINT");
      const result = await finish(proc);
      expect(result.stderr).not.toContain("Error");
      expect(result.exitCode).toBe(130);
      expect(requests).toHaveLength(1);
    },
    TIMEOUT,
  );
});

describe("executeChain without a default model", () => {
  const run = (steps: ChainStep[]) =>
    executeChain({
      steps,
      initialInput: "hi",
      defaultModelString: "openai/gpt-4o",
      config: {
        customProviders: {
          local: { baseURL: new URL("/v1", server.url).href },
        },
      },
    });

  test("runs when every step sets a model", async () => {
    const result = await run([{ prompt: "1", model: "local/x" }]);
    expect(result.text).toBe("answer");
  });

  test("fails before any request when a step needs it", async () => {
    await expect(
      run([{ prompt: "1", model: "local/x" }, { prompt: "2" }]),
    ).rejects.toThrow("Step 2 does not set a model");
    expect(requests).toHaveLength(0);
  });
});

describe("CLI: session names that sanitize alike", () => {
  const ask = (session: string, prompt: string) =>
    finish(spawnCli(["--no-stream", "-C", session, prompt]));
  const lastRequest = () => JSON.stringify(requests.at(-1));

  test(
    "do not share history",
    async () => {
      expect((await ask("日本", "secret-A")).exitCode).toBe(0);
      expect((await ask("中国", "hello-B")).exitCode).toBe(0);
      expect(lastRequest()).toContain("hello-B");
      expect(lastRequest()).not.toContain("secret-A");

      expect((await ask("日本", "again-A")).exitCode).toBe(0);
      expect(lastRequest()).toContain("secret-A");
      expect(lastRequest()).not.toContain("hello-B");
    },
    TIMEOUT,
  );

  test(
    "history from an older version is announced but not sent",
    async () => {
      await Bun.write(
        join(home, ".ai-pipe", "history", "a_b.json"),
        JSON.stringify([{ role: "user", content: "old-secret" }]),
      );
      const first = await ask("a.b", "one");
      expect(first.stderr).toContain('session "a_b"');
      expect(first.stderr.trim()).not.toContain("\n");
      expect(lastRequest()).not.toContain("old-secret");

      const legacy = await ask("a_b", "two");
      expect(legacy.stderr).toBe("");
      expect(lastRequest()).toContain("old-secret");
    },
    TIMEOUT,
  );
});
