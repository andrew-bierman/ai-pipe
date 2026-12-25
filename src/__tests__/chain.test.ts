import { describe, expect, test } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { MockLanguageModelV3 } from "ai/test";

import {
  ChainStepSchema,
  ChainStepsSchema,
  executeChain,
  loadChainConfig,
} from "../chain.ts";

const tmpDir = tmpdir();
const uid = () => `${Date.now()}-${Math.random().toString(36).slice(2)}`;

function makeTmpDir(): string {
  const dir = join(tmpDir, `ai-chain-${uid()}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

// ── loadChainConfig ──────────────────────────────────────────────────────

describe("loadChainConfig", () => {
  test("loads valid JSON config", async () => {
    const dir = makeTmpDir();
    const configPath = join(dir, "chain.json");
    const config = [
      { prompt: "Translate to French: {{input}}" },
      { prompt: "Summarize: {{input}}" },
    ];
    await Bun.write(configPath, JSON.stringify(config));

    const result = await loadChainConfig(configPath);
    expect(result).toEqual(config);

    rmSync(dir, { recursive: true });
  });

  test("loads config with model and system overrides", async () => {
    const dir = makeTmpDir();
    const configPath = join(dir, "chain.json");
    const config = [
      {
        model: "anthropic/claude-sonnet-4-5",
        system: "You are a translator.",
        prompt: "Translate to French: {{input}}",
      },
      { prompt: "Summarize: {{input}}" },
    ];
    await Bun.write(configPath, JSON.stringify(config));

    const result = await loadChainConfig(configPath);
    expect(result).toEqual(config);
    expect(result[0]?.model).toBe("anthropic/claude-sonnet-4-5");
    expect(result[0]?.system).toBe("You are a translator.");

    rmSync(dir, { recursive: true });
  });

  test("throws on missing file", async () => {
    const missingPath = join(tmpDir, `nonexistent-chain-${uid()}.json`);
    await expect(loadChainConfig(missingPath)).rejects.toThrow(
      "Chain config not found",
    );
  });

  test("throws on invalid schema (missing prompt field)", async () => {
    const dir = makeTmpDir();
    const configPath = join(dir, "chain.json");
    const invalidConfig = [{ prompt: "ok" }, { model: "openai/gpt-4o" }];
    await Bun.write(configPath, JSON.stringify(invalidConfig));

    const error = await loadChainConfig(configPath).catch((e) => e);
    expect(error.message).toStartWith(
      `Invalid chain config ${configPath}: step 2 prompt: `,
    );
    expect(error.message).not.toContain("\n");

    rmSync(dir, { recursive: true });
  });

  test("rejects misspelled keys and names them", async () => {
    const dir = makeTmpDir();
    const configPath = join(dir, "chain.json");
    await Bun.write(
      configPath,
      JSON.stringify([{ prompt: "ok", sytem: "x", Model: "openai/gpt-4o" }]),
    );

    const error = await loadChainConfig(configPath).catch((e) => e);
    expect(error.message).toStartWith(
      `Invalid chain config ${configPath}: step 1: `,
    );
    expect(error.message).toContain('"sytem"');
    expect(error.message).toContain('"Model"');

    rmSync(dir, { recursive: true });
  });

  test("throws on empty array", async () => {
    const dir = makeTmpDir();
    const configPath = join(dir, "chain.json");
    await Bun.write(configPath, JSON.stringify([]));

    await expect(loadChainConfig(configPath)).rejects.toThrow(
      `Invalid chain config ${configPath}: Chain must have at least one step`,
    );

    rmSync(dir, { recursive: true });
  });

  test("throws on invalid JSON", async () => {
    const dir = makeTmpDir();
    const configPath = join(dir, "chain.json");
    await Bun.write(configPath, "not valid json {{{");

    await expect(loadChainConfig(configPath)).rejects.toThrow(
      `Invalid JSON in chain config ${configPath}: `,
    );

    rmSync(dir, { recursive: true });
  });
});

// ── ChainStepSchema ──────────────────────────────────────────────────────

describe("ChainStepSchema", () => {
  test("validates step with prompt only", () => {
    const result = ChainStepSchema.safeParse({
      prompt: "Translate: {{input}}",
    });
    expect(result.success).toBe(true);
  });

  test("validates step with all fields", () => {
    const result = ChainStepSchema.safeParse({
      model: "openai/gpt-4o",
      system: "Be concise.",
      prompt: "Summarize: {{input}}",
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.model).toBe("openai/gpt-4o");
      expect(result.data.system).toBe("Be concise.");
      expect(result.data.prompt).toBe("Summarize: {{input}}");
    }
  });

  test("rejects missing prompt", () => {
    const result = ChainStepSchema.safeParse({
      model: "openai/gpt-4o",
    });
    expect(result.success).toBe(false);
  });

  test("rejects empty prompt", () => {
    const result = ChainStepSchema.safeParse({ prompt: "" });
    expect(result.success).toBe(false);
  });

  test("accepts step without model and system (optional fields)", () => {
    const result = ChainStepSchema.safeParse({
      prompt: "Just a prompt.",
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.model).toBeUndefined();
      expect(result.data.system).toBeUndefined();
    }
  });
});

// ── ChainStepsSchema ─────────────────────────────────────────────────────

describe("ChainStepsSchema", () => {
  test("validates array of steps", () => {
    const result = ChainStepsSchema.safeParse([
      { prompt: "Step 1: {{input}}" },
      { prompt: "Step 2: {{input}}" },
    ]);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data).toHaveLength(2);
    }
  });

  test("rejects empty array", () => {
    const result = ChainStepsSchema.safeParse([]);
    expect(result.success).toBe(false);
  });

  test("rejects non-array", () => {
    const result = ChainStepsSchema.safeParse({
      prompt: "not an array",
    });
    expect(result.success).toBe(false);
  });
});

// ── executeChain literal substitution patterns ────────────────────────────

function createStubModel(outputs: string[]): MockLanguageModelV3 {
  let callIndex = 0;
  return new MockLanguageModelV3({
    doGenerate: async () => {
      const text = outputs[callIndex] ?? "";
      callIndex++;
      return {
        content: [{ type: "text", text }],
        finishReason: { unified: "stop", raw: "stop" },
        usage: {
          inputTokens: {
            total: 1,
            noCache: 1,
            cacheRead: undefined,
            cacheWrite: undefined,
          },
          outputTokens: {
            total: 1,
            text: 1,
            reasoning: undefined,
          },
        },
        warnings: [],
      };
    },
  });
}

function userPromptTexts(model: MockLanguageModelV3): string[] {
  return model.doGenerateCalls.map((call) => {
    const userMessage = call.prompt.find((message) => message.role === "user");
    if (!userMessage) {
      return "";
    }
    return userMessage.content
      .filter((part) => part.type === "text")
      .map((part) => part.text)
      .join("");
  });
}

describe("executeChain {{input}} substitution patterns", () => {
  const patterns = ["$$", "$&", "$'", "$`", "$1"] as const;

  for (const pattern of patterns) {
    test(`preserves ${pattern} in initialInput on the first step`, async () => {
      const initialInput = `start ${pattern} end`;
      const model = createStubModel(["done"]);

      await executeChain({
        steps: [{ prompt: "Input: {{input}}" }],
        initialInput,
        defaultModel: model,
        defaultModelString: "openai/gpt-4o",
        config: {},
      });

      expect(userPromptTexts(model)).toEqual([`Input: ${initialInput}`]);
    });

    test(`preserves ${pattern} in a previous step output chained into the next step`, async () => {
      const stepOneOutput = `step one output with ${pattern} intact`;
      const model = createStubModel([stepOneOutput, "final"]);

      const result = await executeChain({
        steps: [
          { prompt: "First: {{input}}" },
          { prompt: "Second: {{input}}" },
        ],
        initialInput: "seed",
        defaultModel: model,
        defaultModelString: "openai/gpt-4o",
        config: {},
      });

      expect(result.text).toBe("final");
      expect(userPromptTexts(model)).toEqual([
        "First: seed",
        `Second: ${stepOneOutput}`,
      ]);
    });
  }

  test("preserves all special replacement patterns together", async () => {
    const input = "Price $$; match $&; before $`; after $'; group $1";
    const model = createStubModel(["final"]);

    await executeChain({
      steps: [{ prompt: "Payload: {{input}}" }],
      initialInput: input,
      defaultModel: model,
      defaultModelString: "openai/gpt-4o",
      config: {},
    });

    expect(userPromptTexts(model)).toEqual([`Payload: ${input}`]);
  });
});

// ── executeChain failures ────────────────────────────────────────────────

describe("executeChain failures", () => {
  const twoSteps = [
    { prompt: "First: {{input}}" },
    { prompt: "Second: {{input}}" },
  ];
  const base = {
    steps: twoSteps,
    initialInput: "seed",
    defaultModelString: "openai/gpt-4o",
    config: {},
  };

  test("stops when a non-final step returns blank output", async () => {
    const model = createStubModel([" \n", "final"]);
    await expect(
      executeChain({ ...base, defaultModel: model }),
    ).rejects.toThrow("Step 1 returned an empty response");
    expect(model.doGenerateCalls).toHaveLength(1);
  });

  test("allows a blank final step", async () => {
    const model = createStubModel(["first", ""]);
    const result = await executeChain({ ...base, defaultModel: model });
    expect(result.text).toBe("");
  });

  test("prefixes an API error with the step and model and keeps the cause", async () => {
    const apiError = Object.assign(new Error("Unauthorized"), {
      statusCode: 401,
    });
    const stub = createStubModel(["first"]);
    const model = new MockLanguageModelV3({
      doGenerate: async (options) => {
        if (model.doGenerateCalls.length > 1) throw apiError;
        return stub.doGenerate(options);
      },
    });
    const error = await executeChain({ ...base, defaultModel: model }).catch(
      (e) => e,
    );
    expect(error.message).toBe(
      "Step 2 (openai/gpt-4o): Invalid API key. Check your OPENAI_API_KEY.",
    );
    expect(error.cause).toBe(apiError);
  });

  test("rethrows the original error when a request is aborted", async () => {
    const controller = new AbortController();
    const reason = new Error("Interrupted.");
    const model = new MockLanguageModelV3({
      doGenerate: async () => {
        controller.abort(reason);
        throw reason;
      },
    });
    const error = await executeChain({
      ...base,
      defaultModel: model,
      abortSignal: controller.signal,
    }).catch((e) => e);
    expect(error).toBe(reason);
  });

  test("does not start the next step after an abort", async () => {
    const controller = new AbortController();
    const reason = new Error("Interrupted.");
    const stub = createStubModel(["first", "second"]);
    const model = new MockLanguageModelV3({
      doGenerate: async (options) => {
        const result = await stub.doGenerate(options);
        controller.abort(reason);
        return result;
      },
    });
    const error = await executeChain({
      ...base,
      defaultModel: model,
      abortSignal: controller.signal,
    }).catch((e) => e);
    expect(error).toBe(reason);
    expect(model.doGenerateCalls).toHaveLength(1);
  });
});
