import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { APICallError, jsonSchema, RetryError, tool } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { getCacheDir, setCacheDir } from "../cache.ts";
import {
  checkBudget,
  displayCostIfEnabled,
  type ExecutePromptParams,
  executePrompt,
  formatError,
} from "../execute.ts";

describe("formatError", () => {
  test("formats 401 errors with provider env var hint", () => {
    const err = Object.assign(new Error("Unauthorized"), { statusCode: 401 });
    expect(formatError(err, "openai:gpt-4o")).toBe(
      "Invalid API key. Check your OPENAI_API_KEY.",
    );
  });

  test("formats 429 rate limit errors", () => {
    const err = Object.assign(new Error("Too Many Requests"), {
      statusCode: 429,
    });
    expect(formatError(err, "openai:gpt-4o")).toBe(
      "Rate limited. Please wait and try again. Provider message: Too Many Requests",
    );
  });

  test("formats other HTTP errors using first line", () => {
    const err = Object.assign(new Error("Bad Gateway\nstack details"), {
      statusCode: 502,
    });
    expect(formatError(err)).toBe("API returned 502: Bad Gateway");
  });

  test("unwraps RetryError to lastError", () => {
    const inner = Object.assign(new Error("Rate limit"), { statusCode: 429 });
    const retryErr = new RetryError({
      message: "Failed after 3 attempts",
      reason: "maxRetriesExceeded",
      errors: [inner],
    });
    expect(formatError(retryErr)).toBe(
      "Rate limited. Please wait and try again. Provider message: Rate limit",
    );
  });

  test("a rejected key names a custom provider", () => {
    const err = Object.assign(new Error("Unauthorized"), { statusCode: 401 });
    expect(formatError(err, "acme/model")).toBe(
      'Invalid API key. Check the key for provider "acme".',
    );
  });

  test.each([
    [{ message: "overloaded\ndetails" }, "overloaded"],
    [{ type: "error", error: { message: "busy" } }, "busy"],
    [{ error: "nope" }, "nope"],
    [{ code: 500, message: { a: 1 } }, '{"code":500,"message":{"a":1}}'],
  ])("reads the message of a plain error object %j", (err, expected) => {
    expect(formatError(err)).toBe(expected);
  });

  test("does not throw on a circular error object", () => {
    const err: Record<string, unknown> = { code: 1 };
    err.self = err;
    expect(formatError(err)).toBe("Unknown error with fields: code, self");
  });

  test("a network failure names the endpoint but no path or query", () => {
    const err = new APICallError({
      message: "Cannot connect to API: failed https://u:pw@x.test/v1?key=abc",
      url: "https://api.test/v1/chat?key=abc",
      requestBodyValues: {},
    });
    expect(formatError(err, "openai/gpt-4o")).toBe(
      "Cannot connect to API: failed https://x.test (https://api.test)",
    );
  });

  test("an undefined statusCode on another error is ignored", () => {
    const err = Object.assign(new Error("MCP failed"), {
      statusCode: undefined,
    });
    expect(formatError(err)).toBe("MCP failed");
  });

  test("a failure after a success status includes the cause", () => {
    const err = new APICallError({
      message: "Failed to process successful response",
      url: "https://api.test/v1",
      requestBodyValues: {},
      statusCode: 200,
      cause: new Error("The socket connection was closed unexpectedly"),
    });
    expect(formatError(err)).toBe(
      "The connection dropped or the response was invalid (HTTP 200): Failed to process successful response: The socket connection was closed unexpectedly",
    );
  });

  test("returns message for standard Error and String for non-Error", () => {
    expect(formatError(new Error("boom"))).toBe("boom");
    expect(formatError("plain string")).toBe("plain string");
  });
});

describe("displayCostIfEnabled", () => {
  test("does nothing when showCost is false or usage is undefined", () => {
    const spy = spyOn(console, "error").mockImplementation(() => {});
    try {
      displayCostIfEnabled({
        usage: { inputTokens: 100, outputTokens: 50 },
        modelString: "openai/gpt-4o",
        showCost: false,
      });
      displayCostIfEnabled({
        usage: undefined,
        modelString: "openai/gpt-4o",
        showCost: true,
      });
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  test("logs formatted cost to stderr when enabled", () => {
    const spy = spyOn(console, "error").mockImplementation(() => {});
    try {
      displayCostIfEnabled({
        usage: { inputTokens: 1000, outputTokens: 500 },
        modelString: "openai/gpt-4o",
        showCost: true,
      });
      expect(spy).toHaveBeenCalledTimes(1);
      expect(String(spy.mock.calls[0]?.[0])).toContain("Cost:");
    } finally {
      spy.mockRestore();
    }
  });
});

describe("checkBudget", () => {
  test("warns to stderr only when totalCost exceeds budget", () => {
    const spy = spyOn(console, "error").mockImplementation(() => {});
    try {
      checkBudget({
        usage: { inputTokens: 1000, outputTokens: 500 },
        modelString: "openai/gpt-4o",
        budget: 10,
      });
      expect(spy).not.toHaveBeenCalled();

      checkBudget({
        usage: { inputTokens: 1_000_000, outputTokens: 500_000 },
        modelString: "openai/gpt-4o",
        budget: 0.001,
      });
      expect(spy).toHaveBeenCalledTimes(1);
      expect(String(spy.mock.calls[0]?.[0])).toContain("Budget exceeded:");
    } finally {
      spy.mockRestore();
    }
  });
});

type GenerateResult = Awaited<ReturnType<MockLanguageModelV3["doGenerate"]>>;
type Content = GenerateResult["content"];

const call: Content[number] = {
  type: "tool-call",
  toolCallId: "1",
  toolName: "t",
  input: "{}",
};
const text = (value: string): Content[number] => ({
  type: "text",
  text: value,
});
const source = (path: string): Content[number] => ({
  type: "source",
  sourceType: "url",
  id: path,
  url: `https://example.com/${path}`,
});

function step(
  content: Content,
  finish: "stop" | "tool-calls" = "stop",
  tokens: number | undefined = undefined,
): GenerateResult {
  return {
    content,
    finishReason: { unified: finish, raw: finish },
    usage: {
      inputTokens: {
        total: tokens,
        noCache: undefined,
        cacheRead: undefined,
        cacheWrite: undefined,
      },
      outputTokens: { total: tokens, text: undefined, reasoning: undefined },
    },
    providerMetadata: { mock: { id: "m1" } },
    warnings: [],
  };
}

/** Run executePrompt on scripted steps, capturing what it prints. */
async function run(
  steps: GenerateResult[],
  params: Partial<ExecutePromptParams> = {},
) {
  let index = 0;
  const model = new MockLanguageModelV3({
    doGenerate: async () => steps[index++] ?? step([]),
  });
  let stdout = "";
  const out = spyOn(process.stdout, "write").mockImplementation((chunk) => {
    stdout += chunk;
    return true;
  });
  const err = spyOn(console, "error").mockImplementation(() => {});
  let error: unknown;
  let stderr: string;
  try {
    await executePrompt({
      model,
      modelString: "openai/gpt-4o",
      prompt: "go",
      temperature: undefined,
      maxOutputTokens: undefined,
      stream: false,
      json: false,
      markdown: false,
      showCost: false,
      ...params,
    });
  } catch (caught) {
    error = caught;
  } finally {
    stderr = err.mock.calls.map((args) => args.join(" ")).join("\n");
    out.mockRestore();
    err.mockRestore();
  }
  return { stdout, stderr, error, calls: model.doGenerateCalls.length };
}

describe("agent runs", () => {
  const agent = {
    steps: 3,
    tools: {
      t: tool({
        inputSchema: jsonSchema({ type: "object" }),
        execute: async () => "ok",
      }),
    },
  };

  test("the budget limit is detected when the provider reports stop", async () => {
    const result = await run([step([call], "stop", 1_000_000)], {
      agent,
      budget: 0.01,
      showCost: true,
      showStats: true,
    });
    expect(result.calls).toBe(1);
    expect(String(result.error)).toContain("reached the budget");
    expect(result.stderr).toContain("Stats:");
    expect(result.stderr).toContain("Cost:");
    expect(result.stderr).toContain("Budget exceeded");
    expect(result.stdout).toBe("");
  });

  test("JSON output lists tool calls and sources from every step", async () => {
    const result = await run(
      [
        step([source("a"), source("b"), call], "tool-calls", 1),
        step([source("b"), source("c"), text("final")], "stop", 1),
      ],
      { agent, json: true },
    );
    expect(result.error).toBeUndefined();
    const output = JSON.parse(result.stdout);
    expect(output.text).toBe("final");
    expect(output.toolCalls).toHaveLength(1);
    expect(output.toolCalls[0]).toMatchObject({ toolName: "t" });
    expect(output.sources).toEqual([
      { url: "https://example.com/a" },
      { url: "https://example.com/b" },
      { url: "https://example.com/c" },
    ]);
  });

  test("missing usage warns once that the budget cannot be enforced", async () => {
    const steps = () => [
      step([call], "tool-calls"),
      step([call], "tool-calls"),
      step([text("final")]),
    ];
    const result = await run(steps(), { agent, budget: 1 });
    expect(result.stdout).toBe("final\n");
    expect(result.stderr.match(/budget cannot be enforced/g)).toHaveLength(1);
    expect((await run(steps(), { agent })).stderr).toBe("");
  });
});

describe("cached answers", () => {
  const previous = getCacheDir();
  const dir = mkdtempSync(join(tmpdir(), "ai-pipe-execute-cache-"));
  afterAll(() => {
    setCacheDir(previous);
    rmSync(dir, { recursive: true, force: true });
  });

  test.each([{ json: true }, { json: false }, { markdown: true }])(
    "print the same answer as the original with %j",
    async (mode) => {
      setCacheDir(dir);
      const params = { ...mode, cacheKey: JSON.stringify(mode) };
      const answer = step(
        [{ type: "reasoning", text: "because" }, source("a"), text("Answer")],
        "stop",
        1,
      );
      const miss = await run([answer], params);
      const hit = await run([], params);
      expect([miss.calls, hit.calls]).toEqual([1, 0]);
      expect(hit.stdout).toContain("https://example.com/a");
      if (mode.json) {
        const { usage: _, ...expected } = JSON.parse(miss.stdout);
        expect(expected).toMatchObject({
          reasoning: "because",
          providerMetadata: { mock: { id: "m1" } },
        });
        expect(JSON.parse(hit.stdout)).toMatchObject(expected);
      } else {
        expect(hit.stdout).toBe(miss.stdout);
      }
    },
  );
});

test("formatError drops query strings from provider messages", () => {
  const error = Object.assign(
    new Error("Bad request to https://api.example.com/v1/m?key=SECRET now"),
    { statusCode: 400 },
  );
  expect(formatError(error)).toBe(
    "API returned 400: Bad request to https://api.example.com/v1/m now",
  );
});

describe("a turn that cannot be saved", () => {
  test("still reports the cost and stats of the paid answer", async () => {
    const result = await run([step([text("paid answer")], "stop", 1000)], {
      showCost: true,
      showStats: true,
      session: {
        name: "s",
        messages: [{ role: "user", content: "go" }],
        saveHistory: async () => {
          throw new Error("Session changed by another process.");
        },
      },
    });
    expect(String(result.error)).toContain("changed by another process");
    expect(result.stdout).toContain("paid answer");
    expect(result.stderr).toContain("Stats:");
    expect(result.stderr).toContain("Cost:");
  });
});
