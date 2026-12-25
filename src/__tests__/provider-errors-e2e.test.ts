import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CLI = join(import.meta.dir, "..", "index.ts");
const TIMEOUT = 60_000;
/** The SDK waits this long instead of its default backoff of seconds. */
const FAST_RETRY = { "retry-after-ms": "1" };

let home: string;
let server: Bun.Server<undefined>;
let requests: number;
/** Answers a request, given its number starting from 1. */
let reply: (request: number) => Response | Promise<Response>;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "ai-pipe-errors-"));
  requests = 0;
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    fetch: () => reply(++requests),
  });
}, TIMEOUT);

afterEach(async () => {
  server.stop(true);
  await rm(home, { recursive: true, force: true });
}, TIMEOUT);

const busy = () =>
  Response.json(
    { error: { message: "busy" } },
    { status: 503, headers: FAST_RETRY },
  );

const answer = (content: string, finish_reason = "stop") =>
  Response.json({
    id: "x",
    created: 1,
    model: "test",
    choices: [
      { index: 0, message: { role: "assistant", content }, finish_reason },
    ],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  });

/** A stream that sends "partial" and then the given event. */
const streamThen = (event: string) => {
  const chunk = {
    id: "x",
    created: 1,
    model: "test",
    choices: [{ index: 0, delta: { content: "partial" }, finish_reason: null }],
  };
  return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: ${event}\n\n`, {
    headers: { "content-type": "text/event-stream" },
  });
};

const write = (name: string, content: unknown) =>
  Bun.write(join(home, name), JSON.stringify(content));

async function runCli(...args: string[]) {
  const proc = Bun.spawn(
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
      timeout: 45_000,
    },
  );
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, exitCode };
}

const failure = (message: string, stdout = "") => ({
  stdout,
  stderr: `Error: ${message}\n`,
  exitCode: 1,
});

describe("retries", () => {
  test.each([
    { name: "--retries sets the count", args: ["--retries", "1"], sent: 2 },
    {
      name: "generation.maxRetries sets the count",
      args: [],
      maxRetries: 1,
      sent: 2,
    },
    {
      name: "--retries 0 overrides the config",
      args: ["--retries", "0"],
      maxRetries: 1,
      sent: 1,
    },
  ])(
    "$name",
    async ({ args, maxRetries, sent }) => {
      await write(".ai-pipe/config.json", { generation: { maxRetries } });
      reply = busy;
      expect(await runCli(...args, "hi")).toEqual(
        failure("API returned 503: busy"),
      );
      expect(requests).toBe(sent);
    },
    TIMEOUT,
  );

  test(
    "a retry that succeeds prints only the answer",
    async () => {
      reply = (n) => (n === 1 ? busy() : answer("ok"));
      expect(await runCli("--no-stream", "hi")).toEqual({
        stdout: "ok\n",
        stderr: "",
        exitCode: 0,
      });
      expect(requests).toBe(2);
    },
    TIMEOUT,
  );

  test(
    "a client error after a retry is reported and not retried",
    async () => {
      reply = (n) =>
        n === 1
          ? busy()
          : Response.json({ error: { message: "bad" } }, { status: 400 });
      expect(await runCli("hi")).toEqual(failure("API returned 400: bad"));
      expect(requests).toBe(2);
    },
    TIMEOUT,
  );

  test(
    "a timeout while waiting to retry is called a timeout",
    async () => {
      await write(".ai-pipe/config.json", { generation: { timeout: 1000 } });
      reply = () =>
        new Response("", { status: 503, headers: { "retry-after": "30" } });
      expect(await runCli("--no-stream", "hi")).toEqual(
        failure(
          "The operation timed out while waiting to retry a failed request.",
        ),
      );
      expect(requests).toBe(1);
    },
    TIMEOUT,
  );
});

describe("error bodies", () => {
  test.each([
    {
      name: "HTML",
      status: 502,
      body: "<html>\n<b>nginx</b>",
      expected: "API returned 502: Bad Gateway",
    },
    {
      name: "empty",
      status: 403,
      body: "",
      expected: "API returned 403: Forbidden",
    },
    {
      name: "a string error",
      status: 404,
      body: '{"error":"model a not found"}',
      expected: "API returned 404: model a not found",
    },
    {
      name: "a blank message",
      status: 500,
      body: '{"error":{"message":""}}',
      expected: "API returned 500.",
    },
    {
      name: "control characters",
      status: 400,
      body: JSON.stringify({
        error: { message: "one\x1b[31m red\rError: two" },
      }),
      expected: "API returned 400: one red",
    },
    {
      name: "credentials in a URL",
      status: 400,
      body: '{"error":{"message":"no route to https://me:pw@x.test/v1?key=abc"}}',
      expected: "API returned 400: no route to https://x.test/v1",
    },
  ])(
    "$name",
    async ({ status, body, expected }) => {
      reply = () => new Response(body, { status });
      expect(await runCli("--retries", "0", "hi")).toEqual(failure(expected));
    },
    TIMEOUT,
  );
});

describe("a malformed event in the middle of a stream", () => {
  test.each([
    ["invalid JSON", "{nope", "JSON parsing failed: Text: {nope."],
    [
      "an unexpected shape",
      '{"error":"overloaded"}',
      'Type validation failed: Value: {"error":"overloaded"}.',
    ],
  ])(
    "%s is reported on one line",
    async (_name, event, expected) => {
      reply = () => streamThen(event);
      expect(await runCli("hi")).toEqual(failure(expected, "partial\n"));
      expect(requests).toBe(1);
    },
    TIMEOUT,
  );
});

test(
  "a failure is never cached",
  async () => {
    const providerError =
      "The provider reported an error before finishing the response.";
    reply = (n) =>
      n === 1 ? busy() : answer("partial", n === 2 ? "error" : "stop");
    const run = () => runCli("--no-stream", "--retries", "0", "hi");
    expect(await run()).toEqual(failure("API returned 503: busy"));
    expect(await run()).toEqual(failure(providerError));
    expect((await readdir(home)).includes(".ai-pipe")).toBe(false);

    // Proves that this command does use the cache once an answer completes.
    expect((await run()).stdout).toBe("partial\n");
    expect((await run()).stdout).toBe("partial\n");
    expect(requests).toBe(3);
  },
  TIMEOUT,
);

test(
  "a failed turn is not saved to the session",
  async () => {
    reply = busy;
    const result = await runCli("-C", "s", "--retries", "0", "hi");
    expect(result).toEqual(failure("API returned 503: busy"));
    expect((await readdir(home)).includes(".ai-pipe")).toBe(false);
  },
  TIMEOUT,
);

describe("--chain", () => {
  const runChain = async (...args: string[]) => {
    await write("chain.json", [{ prompt: "1" }, { prompt: "2" }]);
    return runCli("--chain", "chain.json", ...args, "hi");
  };

  test(
    "retries only the failing step and prints no earlier output",
    async () => {
      reply = (n) => (n === 1 ? answer("draft") : busy());
      expect(await runChain("--retries", "1")).toEqual(
        failure("Step 2 (lmstudio/a): API returned 503: busy"),
      );
      expect(requests).toBe(3);
    },
    TIMEOUT,
  );

  test(
    "a step that ends with a provider error stops the chain",
    async () => {
      reply = () => answer("half", "error");
      expect(await runChain()).toEqual(
        failure(
          "Step 1: The provider reported an error before finishing the response.",
        ),
      );
      expect(requests).toBe(1);
    },
    TIMEOUT,
  );

  test(
    "a cut-off step and a blank last step are reported",
    async () => {
      reply = (n) => (n === 1 ? answer("half", "length") : answer(""));
      expect(await runChain()).toEqual({
        stdout: "\n",
        stderr:
          "Warning: Step 1: The response was cut off at the output token limit.\nWarning: Step 2 returned an empty response.\n",
        exitCode: 0,
      });
    },
    TIMEOUT,
  );
});

test(
  "--diff reports failures like single prompts do",
  async () => {
    reply = busy;
    const { stdout } = await runCli(
      ...["--diff", "lmstudio/a,lmstudio/b", "--retries", "1", "--json", "hi"],
    );
    expect(
      JSON.parse(stdout).map(({ error }: { error: string }) => error),
    ).toEqual(["API returned 503: busy", "API returned 503: busy"]);
    expect(requests).toBe(4);
  },
  TIMEOUT,
);
