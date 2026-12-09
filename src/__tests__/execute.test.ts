import { describe, expect, spyOn, test } from "bun:test";
import { RetryError } from "ai";
import { checkBudget, displayCostIfEnabled, formatError } from "../execute.ts";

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
      "Rate limited. Please wait and try again.",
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
      "Rate limited. Please wait and try again.",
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
        modelString: "openai:gpt-4o",
        showCost: false,
      });
      displayCostIfEnabled({
        usage: undefined,
        modelString: "openai:gpt-4o",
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
        modelString: "openai:gpt-4o",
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
        modelString: "openai:gpt-4o",
        budget: 10,
      });
      expect(spy).not.toHaveBeenCalled();

      checkBudget({
        usage: { inputTokens: 1_000_000, outputTokens: 500_000 },
        modelString: "openai:gpt-4o",
        budget: 0.001,
      });
      expect(spy).toHaveBeenCalledTimes(1);
      expect(String(spy.mock.calls[0]?.[0])).toContain("Budget exceeded:");
    } finally {
      spy.mockRestore();
    }
  });
});
