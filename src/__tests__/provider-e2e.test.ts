import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CLI = join(import.meta.dir, "..", "index.ts");
const TEST_TIMEOUT_MS = 20_000;

interface ReceivedRequest {
  path: string;
  headers: Headers;
  body: Record<string, unknown>;
}

let home: string;
let server: Bun.Server<undefined>;
let requests: ReceivedRequest[];
let reply: (body: Record<string, unknown>) => Response;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "ai-pipe-provider-e2e-"));
  requests = [];
  reply = chatCompletion;
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const body = (await request.json()) as Record<string, unknown>;
      const { pathname } = new URL(request.url);
      requests.push({ path: pathname, headers: request.headers, body });
      return reply(body);
    },
  });
});

afterEach(async () => {
  server.stop(true);
  await rm(home, { recursive: true, force: true });
});

function sse(events: { type?: string }[]): Response {
  const text = events
    .map(
      (event) =>
        `${event.type ? `event: ${event.type}\n` : ""}data: ${JSON.stringify(event)}\n\n`,
    )
    .join("");
  return new Response(text, {
    headers: { "content-type": "text/event-stream" },
  });
}

/** Like real servers, reports usage for a stream only when asked to. */
function chatCompletion(body: Record<string, unknown>): Response {
  const base = { id: "x", created: 1, model: body.model };
  const options = body.stream_options as { include_usage?: boolean };
  const usage = { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 };
  return sse([
    {
      ...base,
      choices: [{ index: 0, delta: { content: "hi" }, finish_reason: null }],
    },
    { ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
    ...(options?.include_usage ? [{ ...base, choices: [], usage }] : []),
  ] as object[]);
}

async function runCli(
  args: string[],
  env: Record<string, string> = {},
  config: object = {},
) {
  await Bun.write(
    join(home, ".ai-pipe", "config.json"),
    JSON.stringify(config),
  );
  const proc = Bun.spawn(
    [process.execPath, CLI, "--no-update-check", "--no-cache", ...args],
    {
      cwd: home,
      env: { HOME: home, USERPROFILE: home, PATH: process.env.PATH, ...env },
      stdin: new Blob([""]),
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

const v1 = () => new URL("/v1", server.url).href;

describe("streamed usage", () => {
  test(
    "custom and local providers ask for usage and --stats shows it",
    async () => {
      const config = { customProviders: { edge: { baseURL: v1() } } };
      const env = { AI_PIPE_LOCAL_BASE_URL: v1() };
      for (const provider of ["edge", "local"]) {
        const result = await runCli(
          ["-m", `${provider}/m`, "--stats", "hello"],
          env,
          config,
        );
        expect(result.stdout).toBe("hi\n");
        expect(result.stderr).toContain("11 input tokens · 7 output tokens");
        expect(result.exitCode).toBe(0);
      }
      expect(requests).toHaveLength(2);
      for (const { path, body } of requests) {
        expect(path).toBe("/v1/chat/completions");
        expect(body).toMatchObject({
          model: "m",
          stream: true,
          stream_options: { include_usage: true },
        });
      }
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "includeUsage: false leaves stream_options out",
    async () => {
      const result = await runCli(
        ["-m", "edge/m", "hello"],
        {},
        { customProviders: { edge: { baseURL: v1(), includeUsage: false } } },
      );
      expect(result.stdout).toBe("hi\n");
      expect(requests[0]?.body.stream).toBe(true);
      expect(requests[0]?.body).not.toHaveProperty("stream_options");
    },
    TEST_TIMEOUT_MS,
  );
});

describe("cloud adapters", () => {
  test(
    "OpenAI Responses streams text and usage from an untidy base URL",
    async () => {
      const response = { id: "r", created_at: 1, model: "gpt-4o" };
      reply = () =>
        sse([
          { type: "response.created", response },
          {
            type: "response.output_item.added",
            output_index: 0,
            item: { type: "message", id: "i" },
          },
          ...["Hello", " world"].map((delta) => ({
            type: "response.output_text.delta",
            item_id: "i",
            delta,
          })),
          {
            type: "response.output_item.done",
            output_index: 0,
            item: { type: "message", id: "i" },
          },
          {
            type: "response.completed",
            response: {
              ...response,
              usage: { input_tokens: 21, output_tokens: 5 },
            },
          },
        ] as { type: string }[]);
      const result = await runCli(
        ["-m", "openai/gpt-4o", "--stats", "say hello"],
        { OPENAI_API_KEY: "fake-key", OPENAI_BASE_URL: `${v1()}// ` },
      );
      expect(result.stdout).toBe("Hello world\n");
      expect(result.stderr).toContain("21 input tokens · 5 output tokens");
      expect(result.exitCode).toBe(0);
      expect(requests).toHaveLength(1);
      expect(requests[0]?.path).toBe("/v1/responses");
      expect(requests[0]?.headers.get("authorization")).toBe("Bearer fake-key");
      expect(requests[0]?.body).toMatchObject({
        model: "gpt-4o",
        stream: true,
        input: [
          {
            role: "user",
            content: [{ type: "input_text", text: "say hello" }],
          },
        ],
      });
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "Anthropic Messages streams text and usage from an untidy base URL",
    async () => {
      const model = "claude-sonnet-4-5";
      reply = () =>
        sse([
          {
            type: "message_start",
            message: {
              id: "m",
              type: "message",
              role: "assistant",
              model,
              content: [],
              stop_reason: null,
              usage: { input_tokens: 23, output_tokens: 1 },
            },
          },
          {
            type: "content_block_start",
            index: 0,
            content_block: { type: "text", text: "" },
          },
          ...["Hello", " world"].map((text) => ({
            type: "content_block_delta",
            index: 0,
            delta: { type: "text_delta", text },
          })),
          { type: "content_block_stop", index: 0 },
          {
            type: "message_delta",
            delta: { stop_reason: "end_turn", stop_sequence: null },
            usage: { output_tokens: 6 },
          },
          { type: "message_stop" },
        ] as { type: string }[]);
      const result = await runCli(
        ["-m", `anthropic/${model}`, "--stats", "say hello"],
        { ANTHROPIC_API_KEY: "fake-key", ANTHROPIC_BASE_URL: `${v1()}// ` },
      );
      expect(result.stdout).toBe("Hello world\n");
      expect(result.stderr).toContain("23 input tokens · 6 output tokens");
      expect(result.exitCode).toBe(0);
      expect(requests).toHaveLength(1);
      expect(requests[0]?.path).toBe("/v1/messages");
      expect(requests[0]?.headers.get("x-api-key")).toBe("fake-key");
      expect(requests[0]?.body).toMatchObject({
        model,
        stream: true,
        messages: [
          { role: "user", content: [{ type: "text", text: "say hello" }] },
        ],
      });
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "a 401 from Azure names the key variable that is set",
    async () => {
      reply = () =>
        Response.json({ error: { message: "denied" } }, { status: 401 });
      const result = await runCli(["-m", "azure/dep", "hi"], {
        AZURE_API_KEY: "fake-key",
        AZURE_BASE_URL: v1(),
      });
      expect(result.stderr).toContain("Check your AZURE_API_KEY.");
      expect(result.exitCode).toBe(1);
      expect(requests[0]?.headers.get("api-key")).toBe("fake-key");
    },
    TEST_TIMEOUT_MS,
  );
});

test(
  "a model without an ID is rejected before any request, also from an alias",
  async () => {
    const config = {
      customProviders: { edge: { baseURL: v1() } },
      aliases: { fast: "edge/" },
    };
    for (const model of ["edge/", "fast"]) {
      const result = await runCli(["-m", model, "hello"], {}, config);
      expect(result.stderr).toContain('Error: Model "edge/" has no model ID.');
      expect(result.exitCode).toBe(1);
    }
    expect(requests).toHaveLength(0);
  },
  TEST_TIMEOUT_MS,
);

test(
  "--budget rejects a model that only shares a prefix with a priced one",
  async () => {
    const result = await runCli(
      ["-m", "openai/o1-pro", "--budget", "1", "hello"],
      { OPENAI_API_KEY: "fake-key", OPENAI_BASE_URL: v1() },
    );
    expect(result.stderr).toContain("its price is unknown");
    expect(result.exitCode).toBe(1);
    expect(requests).toHaveLength(0);
  },
  TEST_TIMEOUT_MS,
);
