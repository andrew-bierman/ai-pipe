import { generateText } from "ai";
import { assertComplete, finishWarning } from "./completion.ts";
import type { UsageInfo } from "./cost.ts";
import {
  calculateCost,
  formatCost,
  isUsageMissing,
  parseModelString,
} from "./cost.ts";
import { formatError } from "./execute.ts";
import type { RequestOptions } from "./options.ts";
import { type CustomProviders, resolveModel } from "./provider.ts";

export interface DiffResult {
  model: string;
  /** Response text. Empty when the request failed. */
  text: string;
  /** Why the request failed. Unset for successful responses. */
  error?: string;
  /** Set when the response is usable but incomplete. */
  warning?: string;
  usage?: UsageInfo;
  cost?: string;
  durationMs: number;
  sources?: Array<{ url: string; title?: string }>;
  reasoning?: string;
}

export interface DiffOptions {
  models: string[];
  customProviders?: CustomProviders;
  /** Settings for each model, including system prompt and sampling. */
  optionsForModel?: (model: string) => RequestOptions;
  prompt: string;
  showCost?: boolean;
  abortSignal?: AbortSignal;
}

/**
 * Run the same prompt against multiple models and collect results.
 * Models are queried in parallel for speed.
 */
export async function runDiff(options: DiffOptions): Promise<DiffResult[]> {
  const results = await Promise.allSettled(
    options.models.map(async (modelString) => {
      const model = resolveModel(modelString, options.customProviders);
      const start = performance.now();

      const result = await generateText({
        ...options.optionsForModel?.(modelString),
        model,
        prompt: options.prompt,
        abortSignal: options.abortSignal,
      });
      assertComplete(result);

      const durationMs = performance.now() - start;
      const { provider, modelId } = parseModelString(modelString);
      const costInfo =
        options.showCost && !isUsageMissing(result.usage)
          ? calculateCost({ provider, modelId, usage: result.usage })
          : null;
      const cost = costInfo ? formatCost(costInfo) : undefined;

      const sources =
        result.sources?.length > 0
          ? result.sources
              .filter(
                (s): s is Extract<typeof s, { sourceType: "url" }> =>
                  s.sourceType === "url",
              )
              .map((s) => ({
                url: s.url,
                ...(s.title ? { title: s.title } : {}),
              }))
          : undefined;

      return {
        model: modelString,
        text: result.text,
        warning: finishWarning(result),
        usage: result.usage,
        cost,
        durationMs,
        sources,
        reasoning: result.reasoningText ?? undefined,
      };
    }),
  );

  return results.map((r, i) => {
    if (r.status === "fulfilled") return r.value;
    return {
      model: options.models[i] ?? "unknown",
      text: "",
      error: formatError(r.reason, options.models[i]),
      durationMs: 0,
    };
  });
}

/**
 * Format diff results for terminal display.
 * Shows each model's response with a separator.
 */
export function formatDiffResults(results: DiffResult[]): string {
  const separator = "\u2500".repeat(60);
  const parts: string[] = [];

  for (const result of results) {
    const header = [
      `\ud83d\udcca ${result.model}`,
      `   \u23f1\ufe0f  ${(result.durationMs / 1000).toFixed(2)}s`,
      result.cost ? `   \ud83d\udcb0 ${result.cost}` : null,
      result.usage?.totalTokens
        ? `   \ud83d\udcdd ${result.usage.totalTokens} tokens`
        : null,
    ]
      .filter(Boolean)
      .join("\n");

    const body =
      result.error === undefined
        ? [result.warning, result.text].filter(Boolean).join("\n\n")
        : `Error: ${result.error}`;
    parts.push(`${separator}\n${header}\n${separator}\n\n${body}\n`);
  }

  return parts.join("\n");
}

/**
 * Format diff results as JSON.
 */
export function formatDiffJson(results: DiffResult[]): string {
  return JSON.stringify(
    results.map((r) => ({
      model: r.model,
      text: r.text,
      ...(r.error === undefined ? {} : { error: r.error }),
      ...(r.warning ? { warning: r.warning } : {}),
      usage: r.usage,
      cost: r.cost,
      durationMs: Math.round(r.durationMs),
      ...(r.sources ? { sources: r.sources } : {}),
      ...(r.reasoning ? { reasoning: r.reasoning } : {}),
    })),
    null,
    2,
  );
}
