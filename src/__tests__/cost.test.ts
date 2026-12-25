import { describe, expect, test } from "bun:test";
import {
  type CalculateCostOptions,
  type CostInfo,
  calculateCost,
  formatCost,
  getPricing,
  type ModelPricing,
  PRICING,
  parseModelString,
} from "../cost.ts";
import { GEMMA4_PRESETS } from "../models.ts";

/** Assert that pricing resolves and narrow the nullable return type. */
function expectPricing(provider: string, modelId: string): ModelPricing {
  const pricing = getPricing(provider, modelId);
  expect(pricing).not.toBeNull();
  if (!pricing) throw new Error(`expected pricing for ${provider}/${modelId}`);
  return pricing;
}

/** Look up a known PRICING entry and narrow it for comparisons. */
function pricingFor(provider: string, modelId: string): ModelPricing {
  const pricing = PRICING[provider]?.[modelId];
  if (!pricing) throw new Error(`missing PRICING entry ${provider}/${modelId}`);
  return pricing;
}

/** Assert that cost resolves and narrow the nullable return type. */
function expectCost(options: CalculateCostOptions): CostInfo {
  const cost = calculateCost(options);
  expect(cost).not.toBeNull();
  if (!cost) {
    throw new Error(`expected cost for ${options.provider}/${options.modelId}`);
  }
  return cost;
}

// ── getPricing ────────────────────────────────────────────────────────

describe("getPricing", () => {
  test("returns exact model pricing for OpenAI", () => {
    const pricing = expectPricing("openai", "gpt-4o");
    expect(pricing.inputPrice).toBe(2.5);
    expect(pricing.outputPrice).toBe(10.0);
  });

  test("returns exact model pricing for Anthropic", () => {
    const pricing = expectPricing("anthropic", "claude-sonnet-4-5");
    expect(pricing.inputPrice).toBe(3.0);
    expect(pricing.outputPrice).toBe(15.0);
  });

  test("selects the longest prefix for a gpt-4o-mini date suffix", () => {
    const pricing = expectPricing("openai", "gpt-4o-mini-2024-07-18");
    expect(pricing).toEqual(pricingFor("openai", "gpt-4o-mini"));
    expect(pricing).not.toEqual(pricingFor("openai", "gpt-4o"));
    expect(pricing.inputPrice).toBe(0.15);
    expect(pricing.outputPrice).toBe(0.6);
  });

  test("selects the longest prefix for another overlapping pair", () => {
    // "o1" is a prefix of "o1-mini"; the longer key must win.
    const pricing = expectPricing("openai", "o1-mini-2025-01-01");
    expect(pricing).toEqual(pricingFor("openai", "o1-mini"));
    expect(pricing).not.toEqual(pricingFor("openai", "o1"));
  });

  test("returns null for unknown model on a known provider", () => {
    expect(getPricing("openai", "totally-unknown-model")).toBeNull();
    expect(getPricing("openai", "unknown-model")).toBeNull();
    expect(getPricing("anthropic", "some-new-model-v2")).toBeNull();
  });

  test("returns null for unknown provider", () => {
    expect(getPricing("unknown-provider", "some-model")).toBeNull();
    expect(getPricing("", "model")).toBeNull();
  });

  test("returns null when only placeholder pricing exists", () => {
    for (const provider of ["openrouter", "huggingface", "cerebras"]) {
      expect(getPricing(provider, "some/model")).toBeNull();
    }
  });

  test("returns null for default-only providers instead of guessing", () => {
    expect(getPricing("ollama", "llama3")).toBeNull();
    expect(getPricing("openrouter", "some-model")).toBeNull();
    expect(getPricing("huggingface", "some-model")).toBeNull();
    expect(getPricing("deepinfra", "some-model")).toBeNull();
    expect(getPricing("azure", "my-deployment")).toBeNull();
    expect(getPricing("fireworks", "some-model")).toBeNull();
  });

  test("handles prefix matching for a dated gpt-4o model", () => {
    const pricing = expectPricing("openai", "gpt-4o-2024-08-06");
    expect(pricing).toEqual(pricingFor("openai", "gpt-4o"));
    expect(pricing.inputPrice).toBe(2.5);
    expect(pricing.outputPrice).toBe(10.0);
  });

  test("handles exact date-suffixed key", () => {
    const pricing = expectPricing("openai", "gpt-4o-2024-11-20");
    expect(pricing).toEqual({ inputPrice: 2.5, outputPrice: 10.0 });
  });

  test("prefix matching is case-insensitive and prefers the longest key", () => {
    const pricing = expectPricing("openai", "GPT-4O-2024-11-20");
    expect(pricing).toEqual({ inputPrice: 2.5, outputPrice: 10.0 });
    const mini = expectPricing("openai", "GPT-4O-MINI-2024-07-18");
    expect(mini).toEqual(pricingFor("openai", "gpt-4o-mini"));
  });

  test.each([
    ["openai", "o1-2024-12-17", "o1"],
    ["openai", "o1-mini-2024-09-12", "o1-mini"],
    ["openai", "o3-mini-2025-01-31", "o3-mini"],
    ["openai", "gpt-4.5-preview-2025-02-27", "gpt-4.5-preview"],
    ["anthropic", "claude-sonnet-4-5-20250929", "claude-sonnet-4-5"],
    ["anthropic", "claude-sonnet-4-20250514", "claude-sonnet-4"],
    ["anthropic", "claude-sonnet-4-0", "claude-sonnet-4"],
    ["google", "gemini-1.5-pro-latest", "gemini-1.5-pro"],
    ["google", "gemini-1.5-flash-001", "gemini-1.5-flash"],
    ["google", "gemini-2.5-pro-preview-05-06", "gemini-2.5-pro"],
    ["google", "gemini-2.5-flash-preview-09-2025", "gemini-2.5-flash"],
    ["xai", "grok-3-beta", "grok-3"],
    ["xai", "grok-3-mini-latest", "grok-3-mini"],
    ["xai", "grok-2-1212", "grok-2"],
    ["mistral", "mistral-small-2503", "mistral-small"],
    ["mistral", "mistral-medium-latest", "mistral-medium"],
    ["cohere", "command-r-08-2024", "command-r"],
    ["cohere", "command-r-plus-08-2024", "command-r-plus"],
  ])("%s/%s is priced as %s", (provider, modelId, key) => {
    expect(getPricing(provider, modelId)).toEqual(pricingFor(provider, key));
  });

  test.each([
    ["openai", "o1-pro"],
    ["openai", "o1-pro-2025-03-19"],
    ["openai", "gpt-4o-audio-preview"],
    ["openai", "gpt-4o-mini-tts"],
    ["openai", "default"],
    ["openai", "constructor"],
    ["constructor", "name"],
    ["anthropic", "claude-sonnet-4-7"],
    ["google", "gemini-2.5-flash-lite"],
    ["google", "gemini-2.5-flash-preview-tts"],
    ["google", "gemini-1.5-flash-8b"],
    ["perplexity", "sonar-reasoning"],
    ["perplexity", "sonar-reasoning-pro"],
    ["xai", "grok-3-fast"],
    ["xai", "grok-3-mini-fast"],
    ["cohere", "command-r7b-12-2024"],
    ["togetherai", "meta-llama/Llama-3.3-70b-Instruct-Turbo"],
  ])("%s/%s has no known price", (provider, modelId) => {
    expect(getPricing(provider, modelId)).toBeNull();
  });

  test.each([
    "claude-sonnet-4-6",
    "claude-sonnet-4-5@20250929",
    "claude-sonnet-4-5-20250929-v1:0",
  ])("anthropic/%s is priced", (modelId) => {
    expect(getPricing("anthropic", modelId)).toEqual({
      inputPrice: 3,
      outputPrice: 15,
    });
  });

  test("returns exact model pricing for Google Gemini", () => {
    const pricing = expectPricing("google", "gemini-2.5-pro");
    expect(pricing.inputPrice).toBe(1.25);
    expect(pricing.outputPrice).toBe(10.0);
  });

  test("returns exact model pricing for xAI Grok", () => {
    const pricing = expectPricing("xai", "grok-3");
    expect(pricing.inputPrice).toBe(3.0);
    expect(pricing.outputPrice).toBe(15.0);
  });

  test("returns exact model pricing for Mistral", () => {
    const pricing = expectPricing("mistral", "mistral-small");
    expect(pricing.inputPrice).toBe(0.1);
    expect(pricing.outputPrice).toBe(0.5);
  });

  test("returns exact free pricing for Mistral open-mistral-7b", () => {
    const pricing = expectPricing("mistral", "open-mistral-7b");
    expect(pricing.inputPrice).toBe(0.0);
    expect(pricing.outputPrice).toBe(0.0);
  });

  test("returns exact model pricing for Groq", () => {
    const pricing = expectPricing("groq", "llama-3.1-8b-instant");
    expect(pricing.inputPrice).toBe(0.04);
    expect(pricing.outputPrice).toBe(0.04);
  });

  test("returns exact model pricing for DeepSeek reasoner", () => {
    const pricing = expectPricing("deepseek", "deepseek-reasoner");
    expect(pricing.inputPrice).toBe(0.55);
    expect(pricing.outputPrice).toBe(2.19);
  });

  test("returns exact model pricing for Cohere command-r-plus", () => {
    const pricing = expectPricing("cohere", "command-r-plus");
    expect(pricing.inputPrice).toBe(3.0);
    expect(pricing.outputPrice).toBe(15.0);
  });

  test("returns exact model pricing for Perplexity sonar-pro", () => {
    const pricing = expectPricing("perplexity", "sonar-pro");
    expect(pricing.inputPrice).toBe(5.0);
    expect(pricing.outputPrice).toBe(20.0);
  });

  test("returns exact model pricing for TogetherAI Llama", () => {
    const pricing = expectPricing(
      "togetherai",
      "meta-llama/Llama-3.3-70b-Instruct",
    );
    expect(pricing.inputPrice).toBe(0.9);
    expect(pricing.outputPrice).toBe(0.9);
  });

  for (const provider of [
    "google",
    "perplexity",
    "xai",
    "mistral",
    "groq",
    "deepseek",
    "cohere",
    "fireworks",
    "openrouter",
    "azure",
    "togetherai",
    "bedrock",
    "vertex",
    "huggingface",
    "deepinfra",
  ]) {
    test(`has pricing for ${provider}`, () => {
      expect(PRICING[provider]).toBeDefined();
    });
  }
});

// ── calculateCost ───────────────────────────────────────────────────────

describe("calculateCost", () => {
  test("calculates cost for OpenAI GPT-4o", () => {
    const cost = expectCost({
      provider: "openai",
      modelId: "gpt-4o",
      usage: { inputTokens: 1000, outputTokens: 2000 },
    });
    expect(cost.inputCost).toBe(0.0025); // 1000/1M * $2.50
    expect(cost.outputCost).toBe(0.02); // 2000/1M * $10.00
    expect(cost.totalCost).toBe(0.0225);
  });

  test("calculates cost for Anthropic Claude", () => {
    const cost = expectCost({
      provider: "anthropic",
      modelId: "claude-sonnet-4-5",
      usage: { inputTokens: 5000, outputTokens: 10000 },
    });
    expect(cost.inputCost).toBeCloseTo(0.015, 5);
    expect(cost.outputCost).toBeCloseTo(0.15, 5);
    expect(cost.totalCost).toBeCloseTo(0.165, 5);
  });

  test("handles zero tokens", () => {
    const cost = expectCost({
      provider: "openai",
      modelId: "gpt-4o",
      usage: { inputTokens: 0, outputTokens: 0 },
    });
    expect(cost.totalCost).toBe(0);
  });

  test("handles missing usage gracefully", () => {
    const cost = expectCost({
      provider: "openai",
      modelId: "gpt-4o",
      usage: {},
    });
    expect(cost.totalCost).toBe(0);
    expect(cost.inputTokens).toBe(0);
    expect(cost.outputTokens).toBe(0);
  });

  test.each(Object.values(GEMMA4_PRESETS))("prices %s at zero", (model) => {
    const { provider, modelId } = parseModelString(model);
    const usage = { inputTokens: 100_000, outputTokens: 100_000 };
    expect(calculateCost({ provider, modelId, usage })?.totalCost).toBe(0);
  });

  test.each([
    "gemma4",
    "gemma4:cloud",
    "gemma4:31b-cloud",
    "gemma4:31b-preview",
  ])("does not price Ollama tag %s as local", (modelId) => {
    expect(getPricing("ollama", modelId)).toBeNull();
  });

  test("returns null for Ollama default-only provider", () => {
    const cost = calculateCost({
      provider: "ollama",
      modelId: "llama3",
      usage: { inputTokens: 100000, outputTokens: 100000 },
    });
    expect(cost).toBeNull();
  });

  test("handles explicitly free model correctly", () => {
    const cost = expectCost({
      provider: "mistral",
      modelId: "open-mistral-7b",
      usage: { inputTokens: 100000, outputTokens: 100000 },
    });
    expect(cost.totalCost).toBe(0);
  });

  test("returns correct token counts", () => {
    const cost = expectCost({
      provider: "groq",
      modelId: "llama-3.3-70b-versatile",
      usage: { inputTokens: 5000, outputTokens: 7500 },
    });
    expect(cost.inputTokens).toBe(5000);
    expect(cost.outputTokens).toBe(7500);
  });

  test("returns null for unknown model on known provider (no guessed cost)", () => {
    const cost = calculateCost({
      provider: "openai",
      modelId: "totally-unknown-model",
      usage: {
        inputTokens: 1000,
        outputTokens: 1000,
      },
    });
    expect(cost).toBeNull();
  });

  test("returns null for unknown provider with tokens", () => {
    const cost = calculateCost({
      provider: "nonexistent",
      modelId: "model",
      usage: {
        inputTokens: 1000,
        outputTokens: 1000,
      },
    });
    expect(cost).toBeNull();
  });

  test("uses the longest prefix pricing for dated gpt-4o-mini", () => {
    const cost = expectCost({
      provider: "openai",
      modelId: "gpt-4o-mini-2024-07-18",
      usage: { inputTokens: 1_000_000, outputTokens: 1_000_000 },
    });
    expect(cost.inputCost).toBeCloseTo(0.15, 5);
    expect(cost.outputCost).toBeCloseTo(0.6, 5);
    expect(cost.totalCost).toBeCloseTo(0.75, 5);
  });

  test("handles undefined inputTokens but defined outputTokens", () => {
    const cost = expectCost({
      provider: "openai",
      modelId: "gpt-4o",
      usage: {
        outputTokens: 500,
      },
    });
    expect(cost.inputTokens).toBe(0);
    expect(cost.inputCost).toBe(0);
    expect(cost.outputTokens).toBe(500);
    expect(cost.outputCost).toBeGreaterThan(0);
  });

  test("handles defined inputTokens but undefined outputTokens", () => {
    const cost = expectCost({
      provider: "openai",
      modelId: "gpt-4o",
      usage: {
        inputTokens: 500,
      },
    });
    expect(cost.inputTokens).toBe(500);
    expect(cost.inputCost).toBeGreaterThan(0);
    expect(cost.outputTokens).toBe(0);
    expect(cost.outputCost).toBe(0);
  });

  test("calculates cost for Google Gemini Flash (cheap model)", () => {
    const cost = expectCost({
      provider: "google",
      modelId: "gemini-2.5-flash",
      usage: {
        inputTokens: 1_000_000,
        outputTokens: 1_000_000,
      },
    });
    expect(cost.inputCost).toBeCloseTo(0.075, 5);
    expect(cost.outputCost).toBeCloseTo(0.3, 5);
  });

  test("calculates cost for 1M tokens exactly", () => {
    const cost = expectCost({
      provider: "openai",
      modelId: "gpt-4o",
      usage: {
        inputTokens: 1_000_000,
        outputTokens: 1_000_000,
      },
    });
    expect(cost.inputCost).toBe(2.5);
    expect(cost.outputCost).toBe(10.0);
    expect(cost.totalCost).toBe(12.5);
  });

  test("handles very small token counts", () => {
    const cost = expectCost({
      provider: "openai",
      modelId: "gpt-4o",
      usage: {
        inputTokens: 1,
        outputTokens: 1,
      },
    });
    expect(cost.inputCost).toBeGreaterThan(0);
    expect(cost.outputCost).toBeGreaterThan(0);
    expect(cost.totalCost).toBeGreaterThan(0);
  });

  test("handles very large token counts", () => {
    const cost = expectCost({
      provider: "openai",
      modelId: "gpt-4o",
      usage: {
        inputTokens: 100_000_000,
        outputTokens: 100_000_000,
      },
    });
    expect(cost.inputCost).toBe(250);
    expect(cost.outputCost).toBe(1000);
    expect(cost.totalCost).toBe(1250);
  });
});

// ── formatCost ─────────────────────────────────────────────────────────

describe("formatCost", () => {
  test("formats simple cost", () => {
    const costInfo: CostInfo = {
      inputTokens: 1000,
      outputTokens: 2000,
      inputCost: 0.0025,
      outputCost: 0.02,
      totalCost: 0.0225,
    };
    const formatted = formatCost(costInfo);
    expect(formatted).toContain("$0.0025");
    expect(formatted).toContain("$0.0200");
    expect(formatted).toContain("$0.0225");
    expect(formatted).toContain("1,000");
    expect(formatted).toContain("2,000");
  });

  test("formats zero cost", () => {
    const costInfo: CostInfo = {
      inputTokens: 0,
      outputTokens: 0,
      inputCost: 0,
      outputCost: 0,
      totalCost: 0,
    };
    expect(formatCost(costInfo)).toBe("$0.0000 (0 tokens)");
  });

  test("formats cost with only input tokens", () => {
    const costInfo: CostInfo = {
      inputTokens: 1000,
      outputTokens: 0,
      inputCost: 0.0025,
      outputCost: 0,
      totalCost: 0.0025,
    };
    const formatted = formatCost(costInfo);
    expect(formatted).toContain("$0.0025");
    expect(formatted).toContain("1,000 in");
  });

  test("formats cost with only output tokens", () => {
    const costInfo: CostInfo = {
      inputTokens: 0,
      outputTokens: 2000,
      inputCost: 0,
      outputCost: 0.02,
      totalCost: 0.02,
    };
    const formatted = formatCost(costInfo);
    expect(formatted).toContain("$0.0200");
    expect(formatted).toContain("2,000 out");
  });

  test("handles large token counts", () => {
    const costInfo: CostInfo = {
      inputTokens: 1000000,
      outputTokens: 2000000,
      inputCost: 2.5,
      outputCost: 20.0,
      totalCost: 22.5,
    };
    const formatted = formatCost(costInfo);
    expect(formatted).toContain("1,000,000");
    expect(formatted).toContain("2,000,000");
  });

  test("formats cost with very small amounts", () => {
    const costInfo: CostInfo = {
      inputTokens: 1,
      outputTokens: 1,
      inputCost: 0.0000025,
      outputCost: 0.00001,
      totalCost: 0.0000125,
    };
    const formatted = formatCost(costInfo);
    expect(formatted).toContain("$");
    expect(formatted).toContain("1 in");
    expect(formatted).toContain("1 out");
  });

  test("format includes = sign with total cost", () => {
    const costInfo: CostInfo = {
      inputTokens: 500,
      outputTokens: 500,
      inputCost: 0.001,
      outputCost: 0.005,
      totalCost: 0.006,
    };
    const formatted = formatCost(costInfo);
    expect(formatted).toContain("=");
    expect(formatted).toContain("$0.0060");
  });

  test("format with only input does not contain + sign", () => {
    const costInfo: CostInfo = {
      inputTokens: 1000,
      outputTokens: 0,
      inputCost: 0.0025,
      outputCost: 0,
      totalCost: 0.0025,
    };
    const formatted = formatCost(costInfo);
    expect(formatted).not.toContain("+");
  });

  test("format with only output does not contain + sign", () => {
    const costInfo: CostInfo = {
      inputTokens: 0,
      outputTokens: 2000,
      inputCost: 0,
      outputCost: 0.02,
      totalCost: 0.02,
    };
    const formatted = formatCost(costInfo);
    expect(formatted).not.toContain("+");
  });
});

// ── parseModelString ───────────────────────────────────────────────────

describe("parseModelString", () => {
  test("parses provider/model format", () => {
    expect(parseModelString("openai/gpt-4o")).toEqual({
      provider: "openai",
      modelId: "gpt-4o",
    });
  });

  test("defaults to openai when no slash", () => {
    expect(parseModelString("gpt-4o-mini")).toEqual({
      provider: "openai",
      modelId: "gpt-4o-mini",
    });
  });

  test("handles model with multiple slashes", () => {
    expect(parseModelString("togetherai/meta-llama/Llama-3.3-70b")).toEqual({
      provider: "togetherai",
      modelId: "meta-llama/Llama-3.3-70b",
    });
  });

  test("handles vertex provider with slashes", () => {
    expect(parseModelString("vertex/google/cloud/llama-3.1")).toEqual({
      provider: "vertex",
      modelId: "google/cloud/llama-3.1",
    });
  });

  test("handles bedrock provider with slashes", () => {
    expect(
      parseModelString("bedrock/anthropic.claude-sonnet-4-20250514"),
    ).toEqual({
      provider: "bedrock",
      modelId: "anthropic.claude-sonnet-4-20250514",
    });
  });

  test("handles empty string (no slash)", () => {
    const result = parseModelString("");
    expect(result.provider).toBe("openai");
    expect(result.modelId).toBe("");
  });

  test("handles just a slash", () => {
    const result = parseModelString("/");
    expect(result.provider).toBe("");
    expect(result.modelId).toBe("");
  });

  test("handles slash at the end", () => {
    const result = parseModelString("openai/");
    expect(result.provider).toBe("openai");
    expect(result.modelId).toBe("");
  });

  test("handles slash at the beginning", () => {
    const result = parseModelString("/gpt-4o");
    expect(result.provider).toBe("");
    expect(result.modelId).toBe("gpt-4o");
  });

  test("handles string with only spaces (no slash)", () => {
    const result = parseModelString("   ");
    expect(result.provider).toBe("openai");
    expect(result.modelId).toBe("   ");
  });

  test("handles deeply nested model paths", () => {
    const result = parseModelString("provider/a/b/c/d/e");
    expect(result.provider).toBe("provider");
    expect(result.modelId).toBe("a/b/c/d/e");
  });
});

// ── PRICING ───────────────────────────────────────────────────────────

describe("PRICING", () => {
  test("has all supported providers", () => {
    const expectedProviders = [
      "openai",
      "anthropic",
      "google",
      "perplexity",
      "xai",
      "mistral",
      "groq",
      "deepseek",
      "cohere",
      "fireworks",
      "openrouter",
      "azure",
      "togetherai",
      "bedrock",
      "vertex",
      "ollama",
      "huggingface",
      "deepinfra",
    ];

    for (const provider of expectedProviders) {
      expect(PRICING[provider]).toBeDefined();
    }
  });

  test("each provider has default pricing", () => {
    for (const provider of Object.keys(PRICING)) {
      if (provider !== "openrouter") {
        // openrouter doesn't have default as it routes to other providers
        expect(PRICING[provider]?.default).toBeDefined();
      }
    }
  });

  test("all prices are non-negative", () => {
    for (const provider of Object.keys(PRICING)) {
      const providerPricing = PRICING[provider];
      if (!providerPricing) continue;
      for (const model of Object.keys(providerPricing)) {
        const pricing = PRICING[provider]?.[model] as ModelPricing;
        expect(pricing.inputPrice).toBeGreaterThanOrEqual(0);
        expect(pricing.outputPrice).toBeGreaterThanOrEqual(0);
      }
    }
  });
});

// ── Integration Tests ─────────────────────────────────────────────────

describe("Cost Calculation Integration", () => {
  test("end-to-end cost calculation for common models", () => {
    const testCases: Array<{
      provider: string;
      modelId: string;
      inputTokens: number;
      outputTokens: number;
      maxTotalCost: number;
    }> = [
      {
        provider: "openai",
        modelId: "gpt-4o",
        inputTokens: 100000,
        outputTokens: 100000,
        maxTotalCost: 1.25,
      },
      {
        provider: "anthropic",
        modelId: "claude-sonnet-4-5",
        inputTokens: 100000,
        outputTokens: 100000,
        maxTotalCost: 1.8,
      },
      {
        provider: "groq",
        modelId: "llama-3.3-70b-versatile",
        inputTokens: 1000000,
        outputTokens: 1000000,
        maxTotalCost: 1.4,
      },
    ];

    for (const {
      provider,
      modelId,
      inputTokens,
      outputTokens,
      maxTotalCost,
    } of testCases) {
      const cost = expectCost({
        provider,
        modelId,
        usage: { inputTokens, outputTokens },
      });
      expect(cost.totalCost).toBeLessThanOrEqual(maxTotalCost);
    }
  });

  test("cost is proportional to token count", () => {
    const cost1 = expectCost({
      provider: "openai",
      modelId: "gpt-4o",
      usage: { inputTokens: 1000, outputTokens: 1000 },
    });

    const cost2 = expectCost({
      provider: "openai",
      modelId: "gpt-4o",
      usage: { inputTokens: 2000, outputTokens: 2000 },
    });

    expect(cost2.totalCost).toBe(cost1.totalCost * 2);
  });

  test("Anthropic is more expensive than Groq for same token count", () => {
    const anthropicCost = expectCost({
      provider: "anthropic",
      modelId: "claude-sonnet-4-5",
      usage: {
        inputTokens: 10000,
        outputTokens: 10000,
      },
    });
    const groqCost = expectCost({
      provider: "groq",
      modelId: "llama-3.3-70b-versatile",
      usage: {
        inputTokens: 10000,
        outputTokens: 10000,
      },
    });
    expect(anthropicCost.totalCost).toBeGreaterThan(groqCost.totalCost);
  });

  test("default-only Ollama returns null regardless of token count", () => {
    const cost = calculateCost({
      provider: "ollama",
      modelId: "any-model",
      usage: {
        inputTokens: 10_000_000,
        outputTokens: 10_000_000,
      },
    });
    expect(cost).toBeNull();
  });

  test("Unknown model does not report a guessed positive cost", () => {
    const cost = calculateCost({
      provider: "openai",
      modelId: "totally-unknown-model",
      usage: {
        inputTokens: 10_000_000,
        outputTokens: 10_000_000,
      },
    });
    expect(cost).toBeNull();
  });

  test("output cost is typically higher than input cost per token", () => {
    // For most providers, output is more expensive than input
    const cost = expectCost({
      provider: "openai",
      modelId: "gpt-4o",
      usage: {
        inputTokens: 1000,
        outputTokens: 1000,
      },
    });
    expect(cost.outputCost).toBeGreaterThan(cost.inputCost);
  });

  test("parseModelString + calculateCost integration", () => {
    const { provider, modelId } = parseModelString(
      "anthropic/claude-sonnet-4-5",
    );
    const cost = expectCost({
      provider,
      modelId,
      usage: {
        inputTokens: 1000,
        outputTokens: 500,
      },
    });
    expect(cost.inputCost).toBeGreaterThan(0);
    expect(cost.outputCost).toBeGreaterThan(0);
    expect(cost.totalCost).toBe(cost.inputCost + cost.outputCost);
  });

  test("formatCost + calculateCost integration for zero usage", () => {
    const cost = expectCost({
      provider: "openai",
      modelId: "gpt-4o",
      usage: {},
    });
    const formatted = formatCost(cost);
    expect(formatted).toBe("$0.0000 (0 tokens)");
  });
});
