import {
  AISDKError,
  APICallError,
  type FilePart,
  generateText,
  type ImagePart,
  type LanguageModel,
  type ModelMessage,
  RetryError,
  type StopCondition,
  stepCountIs,
  streamText,
  type TextPart,
  ToolLoopAgent,
  type ToolSet,
} from "ai";
import { z } from "zod";
import { getCachedResponse, setCachedResponse } from "./cache.ts";
import { checkCompletion } from "./completion.ts";
import type { GenerationSettings } from "./config.ts";
import {
  calculateCost,
  formatCost,
  isUsageMissing,
  parseModelString,
  type UsageInfo,
} from "./cost.ts";
import { formatOutput, type OutputFormat } from "./formats.ts";
import { buildUserContent } from "./input.ts";
import { renderMarkdown } from "./markdown.ts";
import { getProviderConfigEnvVar, ProviderIdSchema } from "./provider.ts";
import { printResponseStats } from "./stats.ts";
import type { StructuredOutput } from "./structured-output.ts";
import {
  createTerminalFilter,
  sanitizeForTerminal,
  TerminalSanitizer,
} from "./terminal.ts";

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

/** The parts of a model result, or of a cached one, that can be printed. */
interface PrintableResult {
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
}

/** Build a full JsonOutput from a generateText result. */
export function buildJsonOutput(
  result: PrintableResult,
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

/**
 * Add native files to the last user message, without changing `messages`.
 * Session history is saved from that array and must not keep the file bytes:
 * later turns would send the whole file again, without its slicing.
 */
function withFileParts(
  messages: ModelMessage[],
  files: FilePart[] | undefined,
): ModelMessage[] {
  if (!files?.length) return messages;
  const index = messages.findLastIndex(({ role }) => role === "user");
  const message = messages[index];
  if (message?.role !== "user")
    return [...messages, { role: "user", content: files }];
  const { content } = message;
  const parts =
    typeof content !== "string"
      ? content
      : content
        ? [{ type: "text" as const, text: content }]
        : [];
  return messages.with(index, { ...message, content: [...parts, ...files] });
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
  /** Files to send natively with the current user message. Never saved. */
  files?: FilePart[];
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
  /** Budget in USD. Stops an agent between steps; otherwise only warns. */
  budget?: number;
  generation?: GenerationSettings;
  agent?: { tools: ToolSet; steps: number };
  /** Optional transform applied to response text before output (plugin afterResponse) */
  afterResponseTransform?: (text: string, usage?: UsageInfo) => Promise<string>;
  abortSignal?: AbortSignal;
}

/** Write model output, stripping control sequences when stdout is a terminal. */
function writeOutput(text: string): void {
  process.stdout.write(sanitizeForTerminal(text));
}

/**
 * Render model output as Markdown without passing through its own escapes.
 * Sources are not Markdown: rendering would join their lines, or place them
 * inside a code block that the model left open.
 */
function writeMarkdown(text: string, sourcesText = ""): void {
  process.stdout.write(renderMarkdown(sanitizeForTerminal(text)));
  // The rendered text already ends with a newline.
  if (sourcesText) writeOutput(`${sourcesText.replace(/^\n/, "")}\n`);
}

/** Print a complete response in the requested output mode. */
function printResponse(
  result: PrintableResult,
  {
    text,
    modelString,
    json,
    raw,
    format,
    markdown,
  }: Pick<
    ExecutePromptParams,
    "modelString" | "json" | "raw" | "format" | "markdown"
  > & { text: string },
): void {
  if (format) {
    const output = buildJsonOutput(result, { modelString, text });
    writeOutput(`${formatOutput(output, format)}\n`);
  } else if (json || raw) {
    const output = buildJsonOutput(result, { modelString, text, raw });
    writeOutput(`${JSON.stringify(output, null, 2)}\n`);
  } else {
    const sourcesText = formatSourcesText(result.sources ?? []);
    if (markdown) writeMarkdown(text, sourcesText);
    else writeOutput(`${text}${sourcesText}\n`);
  }
}

/** Collect tool calls and sources from every step, listing each URL once. */
function collectSteps(
  steps: { toolCalls: { toolName: string }[]; sources: AnySource[] }[],
): Pick<PrintableResult, "toolCalls" | "sources"> {
  const urls = new Set<unknown>();
  return {
    toolCalls: steps.flatMap(
      (step) => step.toolCalls as NonNullable<JsonOutput["toolCalls"]>,
    ),
    sources: steps
      .flatMap((step) => step.sources)
      .filter((source) => {
        if (source.sourceType !== "url") return true;
        if (urls.has(source.url)) return false;
        urls.add(source.url);
        return true;
      }),
  };
}

/** Add a completed turn to the session, or warn when the reply was blank. */
async function finishTurn({
  session,
  text,
  modelText,
  toolCalls,
  jsonShown,
}: {
  session: ExecutePromptParams["session"];
  text: string;
  /** The text before any plugin changed it. */
  modelText: string;
  toolCalls: { toolName: string }[];
  /** Whether the output already shows an empty text and any tool calls. */
  jsonShown: boolean;
}): Promise<void> {
  if (text.trim()) {
    if (!session) return;
    session.messages.push({ role: "assistant", content: text });
    await session.saveHistory(session.name, session.messages);
    return;
  }
  // A plugin may blank the text on purpose; that only matters to a session.
  if (!session && (jsonShown || modelText.trim())) return;
  const names = new Set(
    toolCalls.map(({ toolName }) =>
      new TerminalSanitizer().write(toolName).replace(/\s+/g, " "),
    ),
  );
  const warning = names.size
    ? `The model returned only tool calls (${[...names].join(", ")}).${jsonShown ? "" : " Use --json to see them."}`
    : modelText.trim()
      ? "A plugin returned an empty response."
      : "The model returned an empty response.";
  console.error(
    `Warning: ${warning}${session ? " This turn was not saved." : ""}`,
  );
}

/** Total cost of the given usage, or undefined when the price is unknown. */
function getTotalCost(
  modelString: string,
  usage: UsageInfo,
): number | undefined {
  const { provider, modelId } = parseModelString(modelString);
  return calculateCost({ provider, modelId, usage })?.totalCost;
}

/** Warn that a budget has no effect because token usage is incomplete. */
function warnUnenforcedBudget(
  usage: UsageInfo,
  budget: number | undefined,
): boolean {
  if (
    budget === undefined ||
    (usage.inputTokens !== undefined && usage.outputTokens !== undefined)
  )
    return false;
  console.error(
    "Warning: The provider did not report token usage, so the budget cannot be enforced.",
  );
  return true;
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
    files,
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
    abortSignal,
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
      printResponse(cached, {
        text: cachedText,
        modelString: cached.model,
        json,
        format,
        markdown,
      });
      if (showStats) console.error("Stats: cache hit");
      if (showCost) console.error("\n💰 Cost: $0.0000 (cache hit)");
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
    abortSignal,
    // Session history carries its system prompt as a message.
    allowSystemInMessages: true,
    ...(structuredOutput ? { output: structuredOutput.output } : {}),
    ...(tools
      ? { tools: tools as Parameters<typeof generateText>[0]["tools"] }
      : {}),
  };
  const effectiveMessages: ModelMessage[] | undefined =
    messages !== undefined
      ? withFileParts(attachImagesToUserMessage(messages, images), files)
      : images?.length || files?.length
        ? withFileParts(
            [{ role: "user", content: buildUserContent(prompt ?? "", images) }],
            files,
          )
        : undefined;
  const callOptions =
    messages !== undefined
      ? { ...baseOptions, messages: effectiveMessages ?? messages }
      : effectiveMessages
        ? { ...baseOptions, system, messages: effectiveMessages }
        : { ...baseOptions, system, prompt: prompt ?? "" };

  if (agent || structuredOutput || json || raw || format || !stream) {
    const startedAt = performance.now();
    let overBudget = false;
    let warnedNoUsage = false;
    const budgetReached: StopCondition<ToolSet> = ({ steps }) => {
      if (budget === undefined) return false;
      const usage = steps.reduce(
        (total, step) => ({
          inputTokens: total.inputTokens + (step.usage.inputTokens ?? 0),
          outputTokens: total.outputTokens + (step.usage.outputTokens ?? 0),
        }),
        { inputTokens: 0, outputTokens: 0 },
      );
      overBudget = (getTotalCost(modelString, usage) ?? 0) > budget;
      return overBudget;
    };
    const result = agent
      ? await new ToolLoopAgent({
          ...baseOptions,
          instructions: system,
          tools: agent.tools,
          stopWhen: [stepCountIs(agent.steps), budgetReached],
          onStepFinish: ({ usage }) => {
            if (!warnedNoUsage)
              warnedNoUsage = warnUnenforcedBudget(usage, budget);
          },
          timeout:
            typeof generation?.timeout === "number"
              ? generation.timeout
              : { totalMs: 60_000, ...generation?.timeout },
        }).generate(
          effectiveMessages
            ? { messages: effectiveMessages, abortSignal }
            : { prompt: prompt ?? "", abortSignal },
        )
      : await generateText(callOptions);
    const elapsedMs = performance.now() - startedAt;
    const usage = agent ? result.totalUsage : result.usage;
    const printUsage = () => {
      if (showStats) printResponseStats({ usage, elapsedMs });
      displayCostIfEnabled({ usage, modelString, showCost });
      if (!agent) warnUnenforcedBudget(usage, budget);
      checkBudget({ usage, modelString, budget });
    };
    try {
      checkCompletion(result);
      // Some providers report "stop" along with tool calls. The loop only ends
      // on a step with local tool calls when it reached a limit.
      if (
        agent &&
        (result.finishReason === "tool-calls" ||
          result.toolCalls.some((call) => !call.providerExecuted))
      ) {
        throw new Error(
          overBudget
            ? "Agent stopped before producing a final answer because it reached the budget."
            : "Agent stopped before producing a final answer. Check the configured tools and step limit.",
        );
      }

      // Cache only complete answers. Failures to write are non-fatal. Done before
      // the plugins run, so that retrying after one fails is not paid for again.
      if (cacheKey && result.finishReason === "stop" && result.text.trim()) {
        try {
          await setCachedResponse(cacheKey, {
            text: result.text,
            usage: result.usage,
            finishReason: result.finishReason,
            model: modelString,
            sources: result.sources,
            reasoningText: result.reasoningText,
            providerMetadata: result.providerMetadata,
          });
        } catch {
          // Cache write failure is not critical; the model response still succeeded
        }
      }

      // Apply afterResponse plugin transform if provided
      const responseText = afterResponseTransform
        ? await afterResponseTransform(result.text, usage)
        : result.text;
      const structuredJson = structuredOutput?.serialize(responseText);

      if (structuredJson !== undefined) {
        writeOutput(`${structuredJson}\n`);
      } else {
        printResponse(
          {
            text: result.text,
            usage,
            finishReason: result.finishReason,
            reasoningText: result.reasoningText,
            providerMetadata: result.providerMetadata,
            response: result.response,
            ...collectSteps(agent ? result.steps : [result]),
          },
          { text: responseText, modelString, json, raw, format, markdown },
        );
      }

      // Saved after printing, so a failed save never hides a paid answer.
      await finishTurn({
        session,
        text: responseText,
        modelText: result.text,
        toolCalls: result.toolCalls,
        jsonShown:
          structuredJson !== undefined ||
          (format ? format === "json" : json || raw),
      });
    } finally {
      // The request was paid for, even if the answer is rejected or not saved.
      printUsage();
    }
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
    const filter = createTerminalFilter();
    let fullResponse = "";
    const readStream = async () => {
      for await (const chunk of result.textStream) {
        if (showStats && chunk) firstTextMs ??= performance.now() - startedAt;
        if (!shouldBuffer && !markdown) process.stdout.write(filter(chunk));
        fullResponse += chunk;
      }
      const elapsedMs = performance.now() - startedAt;
      // An aborted stream ends normally, so check the signal explicitly.
      abortSignal?.throwIfAborted();
      if (capturedApiError) throw capturedApiError;
      // After a timeout the stream also ends normally, and these reject.
      return {
        elapsedMs,
        finishReason: await result.finishReason,
        rawFinishReason: await result.rawFinishReason,
        sources: await result.sources,
        toolCalls: await result.toolCalls,
        usage: await result.usage,
      };
    };
    const {
      elapsedMs,
      finishReason,
      rawFinishReason,
      sources,
      toolCalls,
      usage,
    } = await readStream().catch((error: unknown) => {
      if (fullResponse.trim()) {
        if (shouldBuffer) {
          console.error(
            "Warning: A partial response was discarded because afterResponse plugins need the complete text.",
          );
        } else if (markdown) {
          writeMarkdown(fullResponse);
        } else if (!fullResponse.endsWith("\n")) {
          process.stdout.write("\n");
        }
      }
      throw error;
    });
    try {
      const sourcesText = formatSourcesText(sources ?? []);
      const responseText = afterResponseTransform
        ? await afterResponseTransform(fullResponse, usage)
        : fullResponse;

      if (markdown) {
        writeMarkdown(responseText, sourcesText);
      } else if (shouldBuffer) {
        writeOutput(`${responseText}${sourcesText}\n`);
      } else {
        writeOutput(`${sourcesText}\n`);
      }

      // Checked after printing: partial text is shown but never saved.
      checkCompletion({ finishReason, rawFinishReason, streamed: true });
      await finishTurn({
        session,
        text: responseText,
        modelText: fullResponse,
        toolCalls,
        jsonShown: false,
      });
    } finally {
      // The request was paid for, even if the answer is rejected or not saved.
      if (showStats) printResponseStats({ usage, elapsedMs, firstTextMs });
      displayCostIfEnabled({ usage, modelString, showCost });
      warnUnenforcedBudget(usage, budget);
      checkBudget({ usage, modelString, budget });
    }
  }
}

/**
 * First line of a message, shortened because some quote a whole response.
 * Providers control this text, so terminal control sequences are removed.
 */
function firstLine(message: string): string {
  const line = new TerminalSanitizer().write(
    message.trim().split(/[\r\n]/)[0] ?? "",
  );
  return line.length > 300 ? `${line.slice(0, 300)}…` : line;
}

/** Reduce URLs to their origin; paths and query strings can hold keys. */
function redactUrls(message: string): string {
  return message.replace(/\bhttps?:\/\/[^\s"'<>]+/gi, (url) =>
    URL.canParse(url) ? new URL(url).origin : "[url]",
  );
}

/** Drop credentials and query strings, but keep links readable. */
function redactLinks(message: string): string {
  return message
    .replace(/(\bhttps?:\/\/)[^\s"'<>/?#]*@/gi, "$1")
    .replace(/(\bhttps?:\/\/[^\s"'<>?]+)\?[^\s"'<>]*/gi, "$1");
}

/** Find the message in an error body: `message`, `error.message` or `error`. */
function findMessage(body: unknown): string | undefined {
  if (typeof body !== "object" || body === null) return undefined;
  const { message, error } = body as { message?: unknown; error?: unknown };
  const nested =
    typeof error === "object" && error !== null && "message" in error
      ? error.message
      : error;
  for (const candidate of [message, nested]) {
    if (typeof candidate === "string" && candidate.trim()) return candidate;
  }
  return undefined;
}

/**
 * The provider's message for a failed request. The SDK reports only the status
 * text when the body does not have the shape it expects.
 */
function getProviderMessage(err: Error): string {
  if (!APICallError.isInstance(err) || err.data !== undefined)
    return err.message;
  try {
    return findMessage(JSON.parse(err.responseBody ?? "")) ?? err.message;
  } catch {
    return err.message;
  }
}

/** Describe a thrown value that is not an Error, such as a stream error part. */
function formatNonError(err: unknown): string {
  if (typeof err !== "object" || err === null) return String(err);
  try {
    return firstLine(redactLinks(findMessage(err) ?? JSON.stringify(err)));
  } catch {
    return `Unknown error with fields: ${Object.keys(err).join(", ")}`;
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
  if (!(err instanceof Error)) return formatNonError(err);
  const statusCode = "statusCode" in err ? err.statusCode : undefined;
  if (typeof statusCode !== "number") {
    // The SDK's error when a timeout ends the wait before a retry.
    if (err.name === "AbortError" && err.message === "Delay was aborted")
      return "The operation timed out while waiting to retry a failed request.";
    // Some SDK errors quote the whole response and a multi-line cause.
    if (!APICallError.isInstance(err))
      return AISDKError.isInstance(err)
        ? firstLine(redactLinks(err.message))
        : err.message;
    const origin = URL.canParse(err.url) ? new URL(err.url).origin : undefined;
    const brief = firstLine(redactUrls(err.message));
    return origin ? `${brief} (${origin})` : brief;
  }
  if (statusCode < 400) {
    const brief = firstLine(redactLinks(err.message));
    const cause =
      err.cause instanceof Error
        ? firstLine(redactUrls(err.cause.message))
        : "";
    return `The connection dropped or the response was invalid (HTTP ${statusCode}): ${brief}${cause && cause !== brief ? `: ${cause}` : ""}`;
  }
  if (statusCode === 401) {
    if (!modelString) return "Invalid API key.";
    const { provider } = parseModelString(modelString);
    const parsed = ProviderIdSchema.safeParse(provider);
    if (!parsed.success)
      return `Invalid API key. Check the key for provider "${provider}".`;
    const keyVar = getProviderConfigEnvVar(parsed.data);
    return `Invalid API key.${keyVar ? ` Check your ${keyVar}.` : ""}`;
  }
  const brief = firstLine(redactLinks(getProviderMessage(err)));
  if (statusCode === 429) {
    const hint = "Rate limited. Please wait and try again.";
    return brief ? `${hint} Provider message: ${brief}` : hint;
  }
  return `API returned ${statusCode}${brief ? `: ${brief}` : "."}`;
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
  if (isUsageMissing(usage)) {
    console.error(
      "\n💰 Cost: unknown (the provider did not report token usage)",
    );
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
