import { generateText, type LanguageModel } from "ai";
import { z } from "zod";

import { checkCompletion } from "./completion.ts";
import { type Config, resolveAlias } from "./config.ts";
import type { UsageInfo } from "./cost.ts";
import { formatError } from "./execute.ts";
import { type RequestOptions, resolveRequestOptions } from "./options.ts";
import { resolveModel } from "./provider.ts";
import { printResponseStats } from "./stats.ts";
import { sanitizeForTerminal } from "./terminal.ts";

/**
 * Zod schema for a single chain step.
 *
 * Each step must have a `prompt` string containing `{{input}}` placeholders.
 * Optionally, a `model` override and `system` prompt can be specified per step.
 * Unknown keys are rejected, so a misspelled one is not silently ignored.
 */
export const ChainStepSchema = z.strictObject({
  model: z.string().optional(),
  system: z.string().optional(),
  prompt: z.string().min(1, "Chain step prompt cannot be empty"),
});

/** Zod schema for a chain config file (array of chain steps). */
export const ChainStepsSchema = z
  .array(ChainStepSchema)
  .min(1, "Chain must have at least one step");

/** A single step in a chain of LLM calls. */
export type ChainStep = z.infer<typeof ChainStepSchema>;

/** Options for executing a chain of LLM calls. */
export interface ChainOptions {
  steps: ChainStep[];
  initialInput: string;
  /** Required only when a step does not set its own `model`. */
  defaultModel?: LanguageModel;
  defaultModelString: string;
  config: Config;
  /** Command-line overrides. They apply to every step. */
  temperature?: number;
  maxOutputTokens?: number;
  maxRetries?: number;
  /** Print intermediate outputs to stderr. */
  verbose?: boolean;
  showStats?: boolean;
  abortSignal?: AbortSignal;
}

/** The outcome of a completed chain. */
export interface ChainResult {
  /** Output of the last step. */
  text: string;
  /** Model used by the last step. */
  model: string;
  finishReason: string;
  /** Token counts summed over every step. */
  usage: Pick<UsageInfo, "inputTokens" | "outputTokens" | "totalTokens">;
}

/** Add token counts, keeping "unknown" when no step reported a value. */
function addTokens(a?: number, b?: number): number | undefined {
  return a === undefined && b === undefined ? undefined : (a ?? 0) + (b ?? 0);
}

/** Resolve the model for one step, falling back to the default model. */
function resolveStepModel(
  options: ChainOptions,
  index: number,
  modelString: string,
): LanguageModel {
  if (options.steps[index]?.model) {
    return resolveModel(modelString, options.config.customProviders);
  }
  if (!options.defaultModel) {
    throw new Error(
      `Step ${index + 1} does not set a model and no default model was provided.`,
    );
  }
  return options.defaultModel;
}

/**
 * Execute a chain of LLM calls sequentially.
 *
 * Each step's output becomes `{{input}}` for the next step. The first step
 * receives `initialInput` as its `{{input}}` value. Per-step model overrides
 * are supported via the `model` field in each chain step.
 *
 * @param options - Chain execution options.
 * Every model is resolved before the first call, so a missing key in a later
 * step fails before any request is paid for.
 *
 * @returns The last step's output and the usage of the whole chain.
 */
export async function executeChain(
  options: ChainOptions,
): Promise<ChainResult> {
  const steps = options.steps.map((step, i) => {
    const modelString = step.model
      ? resolveAlias(options.config, step.model)
      : options.defaultModelString;
    const requestOptions: RequestOptions = resolveRequestOptions(
      modelString,
      {
        temperature: options.temperature,
        maxOutputTokens: options.maxOutputTokens,
        retries: options.maxRetries,
      },
      options.config,
    );
    return {
      ...step,
      modelString,
      requestOptions,
      model: resolveStepModel(options, i, modelString),
    };
  });

  let currentInput = options.initialInput;
  let finishReason = "stop";
  let usage: ChainResult["usage"] = {};

  for (const [i, step] of steps.entries()) {
    options.abortSignal?.throwIfAborted();
    const { model, modelString, requestOptions } = step;
    const prompt = step.prompt.replace(/\{\{input\}\}/g, () => currentInput);

    if (options.verbose) {
      process.stderr.write(
        `\n🔗 Step ${i + 1}/${options.steps.length}: ${step.prompt.slice(0, 50)}...\n`,
      );
    }

    const startedAt = performance.now();
    const result = await generateText({
      ...requestOptions,
      model,
      system: step.system ?? requestOptions.system,
      prompt,
      abortSignal: options.abortSignal,
    }).catch((err: unknown) => {
      if (options.abortSignal?.aborted) throw err;
      throw new Error(
        `Step ${i + 1} (${modelString}): ${formatError(err, modelString)}`,
        { cause: err },
      );
    });
    // Spreading the result would drop these, because they are getters.
    finishReason = result.finishReason;
    checkCompletion({
      finishReason,
      rawFinishReason: result.rawFinishReason,
      label: `Step ${i + 1}`,
    });
    usage = {
      inputTokens: addTokens(usage.inputTokens, result.usage.inputTokens),
      outputTokens: addTokens(usage.outputTokens, result.usage.outputTokens),
      totalTokens: addTokens(usage.totalTokens, result.usage.totalTokens),
    };

    if (options.showStats) {
      printResponseStats({
        usage: result.usage,
        elapsedMs: performance.now() - startedAt,
        label: `step ${i + 1}: ${modelString}`,
      });
    }
    if (!result.text.trim()) {
      const message = `Step ${i + 1} returned an empty response`;
      if (i < steps.length - 1) throw new Error(message);
      console.error(`Warning: ${message}.`);
    }
    currentInput = result.text;

    if (options.verbose) {
      process.stderr.write(
        `   ✓ ${sanitizeForTerminal(currentInput.slice(0, 80), process.stderr)}...\n`,
      );
    }
  }

  return {
    text: currentInput,
    model: steps.at(-1)?.modelString ?? options.defaultModelString,
    finishReason,
    usage,
  };
}

/** Format a schema issue as `step N field: message`. */
function formatChainIssue({ path, message }: z.core.$ZodIssue): string {
  const [index, ...field] = path;
  if (typeof index !== "number") return message;
  return `${[`step ${index + 1}`, ...field].join(" ")}: ${message}`;
}

/**
 * Parse a chain definition from a JSON file.
 *
 * The file must contain a JSON array of chain step objects, each with at least
 * a `prompt` field. The array is validated against `ChainStepsSchema`.
 *
 * @param path - Path to the chain config JSON file.
 * @returns A validated array of chain steps.
 * @throws If the file does not exist or contains invalid JSON/schema.
 */
export async function loadChainConfig(path: string): Promise<ChainStep[]> {
  const file = Bun.file(path);
  if (!(await file.exists())) {
    throw new Error(`Chain config not found: ${path}`);
  }
  const content = await file.text();
  let raw: unknown;
  try {
    raw = JSON.parse(content);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`Invalid JSON in chain config ${path}: ${message}`);
  }
  const result = ChainStepsSchema.safeParse(raw);
  if (!result.success) {
    const issues = result.error.issues.map(formatChainIssue).join("; ");
    throw new Error(`Invalid chain config ${path}: ${issues}`);
  }
  return result.data;
}
