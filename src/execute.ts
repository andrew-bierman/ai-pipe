import {
  generateText,
  type ImagePart,
  type LanguageModel,
  type ModelMessage,
  RetryError,
  stepCountIs,
  streamText,
  type TextPart,
  ToolLoopAgent,
  type ToolSet,
} from "ai";
import { z } from "zod";
import { getCachedResponse, setCachedResponse } from "./cache.ts";
import type { GenerationSettings } from "./config.ts";
import {
  calculateCost,
  formatCost,
  parseModelString,
  type UsageInfo,
} from "./cost.ts";
import { formatOutput, type OutputFormat } from "./formats.ts";
import { buildUserContent } from "./input.ts";
import { renderMarkdown } from "./markdown.ts";
import { getProviderConfigEnvVar, ProviderIdSchema } from "./provider.ts";
import { printResponseStats } from "./stats.ts";
import type { StructuredOutput } from "./structured-output.ts";

/**
 * Zod schema for the structured JSON output emitted with `--json`.
 *
 * Aligned with the Vercel AI SDK's `LanguageModelUsage` and `FinishReason` types.
 * See `sdk-compat.test.ts` for compile-time alignment tests.
 */
export const JsonOutputSchema = z.object({
  text: z.string(),
  model: z.string(),
  usage: z.object({
    inputTokens: z.number().optional(),
    outputTokens: z.number().optional(),
    totalTokens: z.number().optional(),
    inputTokenDetails: z
      .object({
        noCacheTokens: z.number().optional(),
        cacheReadTokens: z.number().optional(),
        cacheWriteTokens: z.number().optional(),
      })
      .optional(),
    outputTokenDetails: z
      .object({
        textTokens: z.number().optional(),
        reasoningTokens: z.number().optional(),
      })
      .optional(),
    raw: z.record(z.string(), z.unknown()).optional(),
  }),
  finishReason: z.string(),
  sources: z
    .array(
      z.object({
        url: z.string(),
        title: z.string().optional(),
      }),
    )
    .optional(),
  reasoning: z.string().nullish(),
  toolCalls: z
    .array(
      z.looseObject({
        type: z.string().optional(),
        toolCallId: z.string(),
        toolName: z.string(),
        input: z.unknown(),
        providerExecuted: z.boolean().optional(),
      }),
    )
    .optional(),
  providerMetadata: z.record(z.string(), z.unknown()).optional(),
  response: z
    .object({
      id: z.string().optional(),
      modelId: z.string().optional(),
      headers: z.record(z.string(), z.string()).optional(),
      body: z.unknown().optional(),
    })
    .optional(),
});

/** The structured JSON output type for `--json` mode. */
export type JsonOutput = z.infer<typeof JsonOutputSchema>;

/** A source from the AI SDK (discriminated union of 'url' and 'document' types). */
export type AnySource = {
  type: "source";
  sourceType: string;
  [key: string]: unknown;
};

/** Filter sources to URL-type and extract {url, title?}. */
export function extractSources(sources: AnySource[]): JsonOutput["sources"] {
  const urlSources = sources.filter(
    (s): s is AnySource & { sourceType: "url"; url: string; title?: string } =>
      s.sourceType === "url" &&
      typeof (s as Record<string, unknown>).url === "string",
  );
  if (urlSources.length === 0) return undefined;
  return urlSources.map((s) => ({
    url: s.url,
    ...(s.title ? { title: s.title } : {}),
  }));
}

/** Build a full JsonOutput from a generateText result. */
export function buildJsonOutput(
  result: {
    text: string;
    usage: JsonOutput["usage"];
    finishReason: string;
    sources?: AnySource[];
    reasoningText?: string | undefined | null;
    toolCalls?: JsonOutput["toolCalls"];
    providerMetadata?: Record<string, unknown> | undefined;
    response?: {
      id?: string;
      modelId?: string;
      headers?: Record<string, string>;
      body?: unknown;
    };
  },
  opts: {
    modelString: string;
    text?: string;
    usage?: JsonOutput["usage"];
    raw?: boolean;
  },
): JsonOutput {
  const output: JsonOutput = {
    text: opts.text ?? result.text,
    model: opts.modelString,
    usage: opts.usage ?? result.usage,
    finishReason: result.finishReason,
  };
  const sources = extractSources(result.sources ?? []);
  if (sources) output.sources = sources;
  if (result.reasoningText) output.reasoning = result.reasoningText;
  if (result.toolCalls && result.toolCalls.length > 0) {
    output.toolCalls = result.toolCalls;
  }
  if (
    result.providerMetadata &&
    Object.keys(result.providerMetadata).length > 0
  )
    output.providerMetadata = result.providerMetadata;
  if (opts.raw && result.response) {
    const response: NonNullable<JsonOutput["response"]> = {};
    if (result.response.id !== undefined) response.id = result.response.id;
    if (result.response.modelId !== undefined)
      response.modelId = result.response.modelId;
    if (result.response.headers !== undefined)
      response.headers = result.response.headers;
    if (result.response.body !== undefined)
      response.body = result.response.body;
    if (Object.keys(response).length > 0) output.response = response;
  }
  return output;
}

/** Format sources as a numbered list for plain text output. */
export function formatSourcesText(sources: AnySource[]): string {
  const urlSources = extractSources(sources);
  if (!urlSources || urlSources.length === 0) return "";
  const lines = urlSources.map(
    (s, i) => `[${i + 1}] ${s.title ? `${s.title} — ` : ""}${s.url}`,
  );
  return `\n\nSources:\n${lines.join("\n")}`;
}

/**
 * Attach image parts to the latest user message in a conversation.
 * Falls back to appending a new user message when none exists.
 */
function attachImagesToUserMessage(
  messages: ModelMessage[],
  images: { url: string }[] | undefined,
): ModelMessage[] {
  if (!images || images.length === 0) return messages;
  const imageParts: ImagePart[] = images.map((image) => ({
    type: "image",
    image: image.url,
  }));
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message?.role !== "user") continue;
    const content = message.content;
    const existingParts: (TextPart | ImagePart)[] =
      typeof content === "string"
        ? content
          ? [{ type: "text", text: content }]
          : []
        : (content as (TextPart | ImagePart)[]);
    messages[index] = {
      ...message,
      content: [...existingParts, ...imageParts],
    };
    return messages;
  }
  messages.push({
    role: "user",
    content: buildUserContent("", images),
  });
  return messages;
}

/** Parameters for the executePrompt helper */
export interface ExecutePromptParams {
  model: LanguageModel;
  modelString: string;
  messages?: ModelMessage[];
  prompt?: string;
  system?: string;
  /** Images to attach to the current user message */
  images?: { url: string }[];
  temperature: number | undefined;
  maxOutputTokens: number | undefined;
  stream: boolean;
  json: boolean;
  raw?: boolean;
  format?: OutputFormat;
  markdown: boolean;
  showCost: boolean;
  showStats?: boolean;
  /** If provided, saves assistant response to session history */
  session?: {
    name: string;
    messages: ModelMessage[];
    saveHistory: (session: string, messages: ModelMessage[]) => Promise<void>;
  };
  structuredOutput?: StructuredOutput;
  /** If provided, enables response caching (non-session, non-streaming only) */
  cacheKey?: string | null;
  /** If provided, tools available for the model to call */
  tools?: Record<string, unknown>;
  /** If provided, warn when cost exceeds this budget (in USD) */
  budget?: number;
  generation?: GenerationSettings;
  agent?: { tools: ToolSet; steps: number };
  /** Optional transform applied to response text before output (plugin afterResponse) */
  afterResponseTransform?: (text: string, usage?: UsageInfo) => Promise<string>;
}

/**
 * Unified prompt execution for both session and non-session modes.
 * Handles streaming vs non-streaming, JSON output, markdown rendering,
 * cost display, caching, and optional session history persistence.
 */
export async function executePrompt(
  params: ExecutePromptParams,
): Promise<void> {
  const {
    model,
    modelString,
    messages,
    prompt,
    system,
    images,
    temperature,
    maxOutputTokens,
    stream,
    json,
    raw = false,
    format,
    markdown,
    showCost,
    showStats,
    structuredOutput,
    session,
    cacheKey,
    tools,
    budget,
    generation,
    agent,
    afterResponseTransform,
  } = params;

  // Check cache before making API call (only for non-session, non-streaming)
  if (cacheKey) {
    const cached = await getCachedResponse(cacheKey);
    if (cached) {
      // Cache entries hold the raw model response so plugin transforms can be
      // re-applied on cache hits without double-transforming.
      const cachedText = afterResponseTransform
        ? await afterResponseTransform(cached.text, cached.usage)
        : cached.text;
      if (format) {
        const outputData: JsonOutput = {
          text: cachedText,
          model: cached.model,
          usage: cached.usage,
          finishReason: cached.finishReason,
        };
        const output = formatOutput(outputData, format);
        process.stdout.write(`${output}\n`);
      } else if (json) {
        const output: JsonOutput = {
          text: cachedText,
          model: cached.model,
          usage: cached.usage,
          finishReason: cached.finishReason,
        };
        process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
      } else {
        const text = markdown ? renderMarkdown(cachedText) : `${cachedText}\n`;
        process.stdout.write(text);
      }
      if (showStats) console.error("Stats: cache hit");
      displayCostIfEnabled({ usage: cached.usage, modelString, showCost });
      checkBudget({ usage: cached.usage, modelString, budget });
      return;
    }
  }

  // Build the common model call options with proper type narrowing
  // Cast tools to satisfy AI SDK's ToolSet type constraint
  const baseOptions = {
    ...generation,
    model,
    temperature,
    maxOutputTokens,
    ...(structuredOutput ? { output: structuredOutput.output } : {}),
    ...(tools
      ? { tools: tools as Parameters<typeof generateText>[0]["tools"] }
      : {}),
  };
  const effectiveMessages: ModelMessage[] | undefined =
    messages !== undefined
      ? attachImagesToUserMessage(messages, images)
      : images?.length
        ? [{ role: "user", content: buildUserContent(prompt ?? "", images) }]
        : undefined;
  const callOptions =
    messages !== undefined
      ? { ...baseOptions, messages: effectiveMessages ?? messages }
      : effectiveMessages
        ? { ...baseOptions, system, messages: effectiveMessages }
        : { ...baseOptions, system, prompt: prompt ?? "" };

  if (agent || structuredOutput || json || raw || format || !stream) {
    const startedAt = performance.now();
    const result = agent
      ? await new ToolLoopAgent({
          ...baseOptions,
          instructions: system,
          allowSystemInMessages: true,
          tools: agent.tools,
          stopWhen: stepCountIs(agent.steps),
          timeout:
            typeof generation?.timeout === "number"
              ? generation.timeout
              : { totalMs: 60_000, ...generation?.timeout },
        }).generate(
          effectiveMessages
            ? { messages: effectiveMessages }
            : { prompt: prompt ?? "" },
        )
      : await generateText(callOptions);
    if (agent && result.finishReason === "tool-calls") {
      throw new Error(
        "Agent stopped before producing a final answer. Check the configured tools and step limit.",
      );
    }
    const usage = agent ? result.totalUsage : result.usage;
    const elapsedMs = performance.now() - startedAt;

    // Apply afterResponse plugin transform if provided
    const responseText = afterResponseTransform
      ? await afterResponseTransform(result.text, usage)
      : result.text;
    const structuredJson = structuredOutput?.serialize(responseText);

    // Store in cache if applicable (failures are non-fatal)
    if (cacheKey) {
      try {
        await setCachedResponse(cacheKey, {
          text: result.text,
          usage: result.usage,
          finishReason: result.finishReason,
          model: modelString,
        });
      } catch {
        // Cache write failure is not critical; the model response still succeeded
      }
    }

    // Save to session history if applicable
    if (session) {
      session.messages.push({ role: "assistant", content: responseText });
      await session.saveHistory(session.name, session.messages);
    }

    if (structuredJson !== undefined) {
      process.stdout.write(`${structuredJson}\n`);
    } else if (format) {
      const outputData = buildJsonOutput(result, {
        usage,
        modelString,
        text: responseText,
      });
      const output = formatOutput(outputData, format);
      process.stdout.write(`${output}\n`);
    } else if (json || raw) {
      const output = buildJsonOutput(result, {
        usage,
        modelString,
        text: responseText,
        raw,
      });
      process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
    } else {
      const sourcesText = formatSourcesText(result.sources ?? []);
      const output = markdown
        ? renderMarkdown(responseText + sourcesText)
        : `${responseText}${sourcesText}\n`;
      process.stdout.write(output);
    }

    if (showStats) printResponseStats({ usage, elapsedMs });
    displayCostIfEnabled({ usage, modelString, showCost });
    checkBudget({ usage, modelString, budget });
  } else {
    const startedAt = performance.now();
    let firstTextMs: number | undefined;
    // Capture API errors via the onError callback to prevent bun from
    // dumping raw stack traces with request bodies, response headers,
    // and cookies. Without this, bun's native ReadableStream error
    // handling writes the full error to stderr before JS catch blocks fire.
    let capturedApiError: unknown = null;
    const result = streamText({
      ...callOptions,
      onError: ({ error }) => {
        capturedApiError = error;
      },
    });

    // Buffer streaming chunks when a plugin must transform the full response,
    // otherwise raw model text would be written before afterResponse runs.
    const shouldBuffer = afterResponseTransform !== undefined;
    let fullResponse = "";
    for await (const chunk of result.textStream) {
      if (showStats && chunk) firstTextMs ??= performance.now() - startedAt;
      if (!shouldBuffer && !markdown) process.stdout.write(chunk);
      fullResponse += chunk;
    }
    const elapsedMs = performance.now() - startedAt;
    if (capturedApiError) throw capturedApiError;

    const sourcesText = formatSourcesText((await result.sources) ?? []);
    const usage = await result.usage;
    const responseText = afterResponseTransform
      ? await afterResponseTransform(fullResponse, usage)
      : fullResponse;

    if (shouldBuffer || markdown) {
      process.stdout.write(
        markdown
          ? renderMarkdown(responseText + sourcesText)
          : `${responseText}${sourcesText}\n`,
      );
    } else {
      process.stdout.write(`${sourcesText}\n`);
    }

    if (session) {
      session.messages.push({ role: "assistant", content: responseText });
      await session.saveHistory(session.name, session.messages);
    }

    if (showStats) printResponseStats({ usage, elapsedMs, firstTextMs });
    displayCostIfEnabled({ usage, modelString, showCost });
    checkBudget({ usage, modelString, budget });
  }
}

/**
 * Format an error for display.
 *
 * For AI SDK API call errors (which carry a `statusCode`), produce a clean
 * one-line message instead of dumping stack traces, request bodies, and
 * response headers.
 */
export function formatError(err: unknown, modelString?: string): string {
  if (RetryError.isInstance(err)) err = err.lastError;
  if (err instanceof Error && "statusCode" in err) {
    const statusCode = (err as Error & { statusCode: number }).statusCode;
    // Determine the provider name for the error message
    let providerEnvHint = "";
    if (modelString) {
      const { provider } = parseModelString(modelString);
      const parsed = ProviderIdSchema.safeParse(provider);
      if (parsed.success) {
        const keyVar = getProviderConfigEnvVar(parsed.data);
        if (keyVar) providerEnvHint = ` Check your ${keyVar}.`;
      }
    }
    if (statusCode === 401) {
      return `Invalid API key.${providerEnvHint}`;
    }
    if (statusCode === 429) {
      return "Rate limited. Please wait and try again.";
    }
    // For other HTTP errors, extract just the first line of the message
    const brief = err.message.split("\n")[0] ?? err.message;
    return `API returned ${statusCode}: ${brief}`;
  }
  return err instanceof Error ? err.message : String(err);
}

export interface DisplayCostOptions {
  usage: UsageInfo | undefined;
  modelString: string;
  showCost: boolean;
}

/**
 * Display cost information if the --cost flag is set
 */
export function displayCostIfEnabled({
  usage,
  modelString,
  showCost,
}: DisplayCostOptions): void {
  if (!showCost || !usage) return;

  const { provider, modelId } = parseModelString(modelString);
  const costInfo = calculateCost({ provider, modelId, usage });
  if (!costInfo) {
    console.error(`\n💰 Cost: unknown pricing for ${modelString}`);
    return;
  }
  const formattedCost = formatCost(costInfo);
  console.error(`\n💰 Cost: ${formattedCost}`);
}

/**
 * Check if the cost of a request exceeds the budget, and print a warning if so.
 */
export function checkBudget({
  usage,
  modelString,
  budget,
}: {
  usage: UsageInfo | undefined;
  modelString: string;
  budget: number | undefined;
}): void {
  if (budget === undefined || !usage) return;

  const { provider, modelId } = parseModelString(modelString);
  const costInfo = calculateCost({ provider, modelId, usage });
  if (!costInfo) return;
  if (costInfo.totalCost > budget) {
    console.error(
      `⚠️  Budget exceeded: $${costInfo.totalCost.toFixed(4)} (budget: $${budget.toFixed(4)})`,
    );
  }
}
