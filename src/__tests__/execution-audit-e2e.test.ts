import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatOutput } from "../formats.ts";

const CLI = join(import.meta.dir, "..", "index.ts");
const TIMEOUT = 20_000;

let home: string;
let server: Bun.Server<undefined>;
let requests: number;
/** The body of a buffered reply, or the events of a streamed one. */
let reply: (stream: boolean) => object | object[];

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "ai-pipe-execution-"));
  requests = 0;
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const { stream = false } = (await request.json()) as { stream?: boolean };
      requests++;
      const body = reply(stream);
      if (!Array.isArray(body)) return Response.json(body);
      return new Response(
        body.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""),
        { headers: { "content-type": "text/event-stream" } },
      );
    },
  });
});

afterEach(async () => {
  server.stop(true);
  await rm(home, { recursive: true, force: true });
});

async function runCli(args: string[], model = "lmstudio/test") {
  const baseUrl = new URL("/v1", server.url).href;
  const proc = Bun.spawn(
    [process.execPath, CLI, "--no-update-check", "-m", model, ...args],
    {
      cwd: home,
      env: {
        HOME: home,
        USERPROFILE: home,
        PATH: process.env.PATH,
        LM_STUDIO_BASE_URL: baseUrl,
        OPENAI_BASE_URL: baseUrl,
        OPENAI_API_KEY: "test",
      },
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

const base = { id: "x", created: 1, model: "test" };

const completion = (content: string, usage?: object) => ({
  ...base,
  choices: [
    {
      index: 0,
      message: { role: "assistant", content },
      finish_reason: "stop",
    },
  ],
  usage,
});

const chunks = (...texts: string[]) => [
  ...texts.map((content) => ({
    ...base,
    choices: [{ index: 0, delta: { content }, finish_reason: null }],
  })),
  { ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
];

/** An OpenAI Responses API answer that cites two pages and has no usage. */
function openaiAnswer(stream: boolean, text: string) {
  const annotations = ["a", "b"].map((name) => ({
    type: "url_citation",
    start_index: 0,
    end_index: 1,
    url: `https://example.com/${name}`,
    title: `Page ${name}`,
  }));
  const item = { type: "message", id: "m" };
  if (!stream) {
    return {
      id: "r",
      created_at: 1,
      model: "gpt-4o",
      output: [
        {
          ...item,
          role: "assistant",
          content: [{ type: "output_text", text, annotations }],
        },
      ],
    };
  }
  return [
    {
      type: "response.created",
      response: { id: "r", created_at: 1, model: "gpt-4o" },
    },
    { type: "response.output_item.added", output_index: 0, item },
    { type: "response.output_text.delta", item_id: "m", delta: text },
    ...annotations.map((annotation, annotation_index) => ({
      type: "response.output_text.annotation.added",
      item_id: "m",
      output_index: 0,
      content_index: 0,
      annotation_index,
      annotation,
    })),
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response: {} },
  ];
}

test(
  "a character split across stream chunks is printed whole",
  async () => {
    reply = () => chunks("a\ud83d", "\ude00b", "\ud83d", "c");
    const result = await runCli(["hi"]);
    expect(result).toEqual({
      stdout: "a😀b\ufffdc\n",
      stderr: "",
      exitCode: 0,
    });
  },
  TIMEOUT,
);

test(
  "a cache hit keeps the token details of the original answer",
  async () => {
    reply = () =>
      completion("answer", {
        prompt_tokens: 1000,
        completion_tokens: 500,
        total_tokens: 1500,
        prompt_tokens_details: { cached_tokens: 400 },
        completion_tokens_details: { reasoning_tokens: 200 },
      });
    const first = await runCli(["--json", "hi"]);
    const second = await runCli(["--json", "hi"]);
    expect(requests).toBe(1);
    expect(JSON.parse(first.stdout).usage).toMatchObject({
      inputTokenDetails: { cacheReadTokens: 400 },
      outputTokenDetails: { reasoningTokens: 200 },
    });
    expect(JSON.parse(second.stdout)).toEqual(JSON.parse(first.stdout));
  },
  TIMEOUT,
);

describe.each([
  ["streamed", []],
  ["buffered", ["--no-stream", "--no-cache"]],
] as const)("%s", (_name, mode) => {
  test(
    "missing token usage is not reported as a free or in-budget request",
    async () => {
      reply = (stream) => openaiAnswer(stream, "answer");
      const result = await runCli(
        [...mode, "--cost", "--budget", "1", "hi"],
        "openai/gpt-4o",
      );
      expect(result.stdout).toStartWith("answer\n");
      expect(result.stderr).not.toContain("$0.0000");
      expect(result.stderr).toContain(
        "Cost: unknown (the provider did not report token usage)",
      );
      expect(result.stderr).toContain("the budget cannot be enforced");
      expect(result.exitCode).toBe(0);
    },
    TIMEOUT,
  );

  test(
    "sources stay on their own lines after rendered markdown",
    async () => {
      // The unclosed code block must not absorb the sources either.
      reply = (stream) => openaiAnswer(stream, "**answer**\n\n```\ncode");
      const result = await runCli(
        [...mode, "--markdown", "hi"],
        "openai/gpt-4o",
      );
      expect(result.stdout).toContain("answer");
      expect(result.stdout).not.toContain("**");
      expect(result.stdout).toEndWith(
        "\n\nSources:\n[1] Page a — https://example.com/a\n[2] Page b — https://example.com/b\n",
      );
    },
    TIMEOUT,
  );
});

test(
  "--schema keeps integers that a double cannot represent",
  async () => {
    await Bun.write(
      join(home, "schema.json"),
      JSON.stringify({
        type: "object",
        properties: { id: { type: "integer" }, n: { type: "number" } },
      }),
    );
    reply = () => completion('{ "id": 1234567890123456789, "n": 1.50 }');
    const result = await runCli(["--schema", "schema.json", "hi"]);
    expect(result).toEqual({
      stdout: '{"id":1234567890123456789,"n":1.5}\n',
      stderr: "",
      exitCode: 0,
    });
  },
  TIMEOUT,
);

test("CSV quotes a lone carriage return, which readers treat as a new row", () => {
  const csv = formatOutput(
    { text: "one\rtwo", model: "m", usage: {}, finishReason: "stop" },
    "csv",
  );
  expect(csv.split("\n")[1]).toBe('"one\rtwo",m,,,,stop');
});

test(
  "--diff does not price an answer without token usage",
  async () => {
    reply = (stream) => openaiAnswer(stream, "answer");
    const result = await runCli(
      ["--diff", "openai/gpt-4o,openai/gpt-4o-mini", "--cost", "--json", "hi"],
      "openai/gpt-4o",
    );
    expect(result.exitCode).toBe(0);
    const answers = JSON.parse(result.stdout) as object[];
    expect(answers).toHaveLength(2);
    for (const answer of answers) expect(answer).not.toHaveProperty("cost");
  },
  TIMEOUT,
);

describe("a paid answer that is then rejected", () => {
  const usage = { input_tokens: 1000, output_tokens: 500, total_tokens: 1500 };
  const COST = "Cost: $0.0025 (1,000 in) + $0.0050 (500 out) = $0.0075";

  /** An OpenAI Responses API answer with usage, cut off by the token limit. */
  const paidAnswer = (text: string, truncated = false) => ({
    ...openaiAnswer(false, text),
    usage,
    ...(truncated
      ? { incomplete_details: { reason: "max_output_tokens" } }
      : {}),
  });

  beforeEach(async () => {
    await Bun.write(
      join(home, "schema.json"),
      JSON.stringify({
        type: "object",
        properties: { n: { type: "number" } },
        required: ["n"],
      }),
    );
    await Bun.write(join(home, "plugins.json"), '[{"path":"./plugin.ts"}]');
  });

  const writePlugin = (afterResponse: string) =>
    Bun.write(
      join(home, "plugin.ts"),
      `export default { name: "p", afterResponse: ${afterResponse} };`,
    );

  test.each([
    ["does not match the schema", '{"n":"x"}', "at /n (must be number)"],
    ["is not JSON", "nope", "Error: Model output is not valid JSON."],
  ])(
    "--schema shows the cost of an answer that %s",
    async (_name, text, message) => {
      reply = () => paidAnswer(text);
      const result = await runCli(
        ["--schema", "schema.json", "--cost", "--stats", "hi"],
        "openai/gpt-4o",
      );
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain(message);
      expect(result.stderr).toContain(COST);
      expect(result.stderr).toContain("500 output tokens");
      expect(result.exitCode).toBe(1);
    },
    TIMEOUT,
  );

  test(
    "--schema says that the token limit cut the JSON off",
    async () => {
      reply = () => paidAnswer('{"n":', true);
      const result = await runCli(
        ["--schema", "schema.json", "hi"],
        "openai/gpt-4o",
      );
      expect(result.stderr).toContain("cut off at the output token limit");
      expect(result.stderr).toContain("Model output is not valid JSON.");
      expect(result.exitCode).toBe(1);
    },
    TIMEOUT,
  );

  test(
    "--schema validates the text that afterResponse plugins return",
    async () => {
      await writePlugin('({ text }) => text.replace(/^```json|```$/g, "")');
      reply = () => paidAnswer('```json\n{"n":1}\n```');
      const result = await runCli(
        ["--schema", "schema.json", "-P", "plugins.json", "hi"],
        "openai/gpt-4o",
      );
      expect(result).toEqual({ stdout: '{"n":1}\n', stderr: "", exitCode: 0 });
    },
    TIMEOUT,
  );

  test.each([["streamed"], ["buffered"]])(
    "the cost is shown when a plugin fails (%s)",
    async (mode) => {
      await writePlugin('() => { throw new Error("boom"); }');
      reply = (stream) =>
        stream
          ? (openaiAnswer(true, "answer") as object[]).with(-1, {
              type: "response.completed",
              response: { usage },
            })
          : paidAnswer("answer");
      const result = await runCli(
        [
          ...(mode === "buffered" ? ["--no-stream"] : []),
          "-P",
          "plugins.json",
          "--cost",
          "hi",
        ],
        "openai/gpt-4o",
      );
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain("failed in afterResponse: boom");
      expect(result.stderr.split(COST)).toHaveLength(2);
      expect(result.exitCode).toBe(1);
    },
    TIMEOUT,
  );

  test.each([["streamed"], ["buffered"]])(
    "the token usage is shown when the provider reports an error (%s)",
    async (mode) => {
      const counts = { prompt_tokens: 7, completion_tokens: 3 };
      reply = (stream) => {
        if (stream) {
          return chunks("part").with(-1, {
            ...base,
            choices: [{ index: 0, delta: {}, finish_reason: "error" }],
            usage: counts,
          } as never);
        }
        const answer = completion("part", counts);
        for (const choice of answer.choices) choice.finish_reason = "error";
        return answer;
      };
      const result = await runCli([
        ...(mode === "buffered" ? ["--no-stream"] : []),
        "--stats",
        "hi",
      ]);
      expect(result.stderr).toContain("The provider reported an error");
      expect(result.stderr).toContain("7 input tokens · 3 output tokens");
      expect(result.exitCode).toBe(1);
    },
    TIMEOUT,
  );
});
