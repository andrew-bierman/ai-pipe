import { type LanguageModel, type ModelMessage, streamText } from "ai";
import { assertComplete, finishWarning } from "./completion.ts";
import type { UsageInfo } from "./cost.ts";
import {
  calculateCost,
  formatCost,
  isUsageMissing,
  parseModelString,
} from "./cost.ts";
import { formatError } from "./execute.ts";
import { renderMarkdown } from "./markdown.ts";
import type { RequestOptions } from "./options.ts";
import { formatResponseStats } from "./stats.ts";
import { createTerminalFilter } from "./terminal.ts";

export const EXIT_COMMANDS = new Set(["exit", "quit", "/bye"]);
export const CLEAR_COMMAND = "/clear";

export interface ChatOptions {
  model: LanguageModel;
  modelString: string;
  resolveChatModel?: (id: string) => {
    model: LanguageModel;
    modelString: string;
  };
  modelSuggestions?: (currentModel: string, query: string) => Promise<string[]>;
  /** Settings for each model, including system prompt and sampling. */
  optionsForModel?: (model: string) => RequestOptions;
  markdown: boolean;
  showCost: boolean;
  showStats?: boolean;
  budget?: number;
}

function createLineChat(model: string, markdown: boolean) {
  const input = Bun.stdin
    .stream()
    .pipeThrough(new TextDecoderStream())
    .getReader();
  let pending = "";
  let ended = false;

  async function readLine(): Promise<string | undefined> {
    let newline = pending.indexOf("\n");
    while (newline === -1 && !ended) {
      const { value, done } = await input.read();
      ended = done;
      pending += value ?? "";
      newline = pending.indexOf("\n");
    }
    if (newline === -1 && !pending) return;
    const line = newline === -1 ? pending : pending.slice(0, newline);
    pending = newline === -1 ? "" : pending.slice(newline + 1);
    return line.endsWith("\r") ? line.slice(0, -1) : line;
  }

  const notice = (text: string) => console.error(text);
  notice(`ai-pipe chat · ${model} · /help`);
  return {
    async read(prompt?: string) {
      if (prompt) notice(prompt);
      let text = "";
      while (true) {
        const line = await readLine();
        if (line === undefined) return text || undefined;
        if (!line.endsWith("\\")) return text + line;
        text += `${line.slice(0, -1)}\n`;
      }
    },
    setModel: (id: string) => notice(`Model: ${id}`),
    remember: undefined,
    notice,
    response: (_prompt: string) => {
      let written = 0;
      return (text: string, complete = false) => {
        if (markdown) {
          if (complete && text) process.stdout.write(renderMarkdown(text));
        } else {
          process.stdout.write(text.slice(written));
          written = text.length;
          if (complete && text) process.stdout.write("\n");
        }
      };
    },
    close: () => {
      pending = "";
      ended = true;
      void input.cancel().catch(() => {});
    },
  };
}

export async function startChat(options: ChatOptions): Promise<void> {
  let { model, modelString } = options;
  if (!model) throw new Error("Chat requires a model.");
  const messages: ModelMessage[] = [];
  let lastPrompt: string | undefined;
  let lastPromptIndex = 0;
  let active: AbortController | undefined;
  let totalCost = 0;
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let closing = false;
  let overBudget = false;
  let outputFailed = false;
  const interactive = process.stdin.isTTY && process.stdout.isTTY;
  const view = interactive
    ? (await import("./chat-tui.ts")).createChatTui({
        model: modelString,
        markdown: options.markdown,
        interrupt,
        suggestModels: (query) =>
          options.modelSuggestions?.(modelString, query) ?? Promise.resolve([]),
      })
    : createLineChat(modelString, options.markdown);

  function close() {
    closing = true;
    active?.abort();
    view.close();
  }

  function interrupt() {
    if (active) active.abort();
    else close();
  }

  function terminate() {
    // Scripts need the status that shells use for SIGTERM.
    if (!interactive) process.exitCode = 143;
    close();
  }

  function onSigint() {
    // Someone typing can cancel one reply. Piped prompts have nobody to decide
    // about the next one, so Ctrl+C ends the whole run, as without --chat.
    if (process.stdin.isTTY) {
      interrupt();
      return;
    }
    process.exitCode = 130;
    close();
  }

  // Not removed on exit: a broken pipe can be reported after the last write.
  function onStdoutError(error: NodeJS.ErrnoException) {
    if (outputFailed) return;
    outputFailed = true;
    // A reader such as `head` closing the pipe is not an error.
    if (error.code !== "EPIPE") {
      console.error(`Error: Could not write output: ${error.message}`);
      process.exitCode = 1;
    }
    close();
  }

  // The running cost is kept: clearing the context does not refund it.
  function reset() {
    messages.length = 0;
    lastPrompt = undefined;
    lastPromptIndex = 0;
  }

  const warningLogger = globalThis.AI_SDK_LOG_WARNINGS;
  if (interactive) {
    globalThis.AI_SDK_LOG_WARNINGS = ({ warnings }) => {
      for (const warning of warnings) {
        view.notice(
          warning.type === "other"
            ? warning.message
            : (warning.details ?? warning.feature),
        );
      }
    };
  }
  process.on("SIGINT", onSigint);
  process.on("SIGTERM", terminate);
  process.stdout.on("error", onStdoutError);
  try {
    while (!closing) {
      const input = (await view.read())?.trim();
      // Closing ends the input, which can hand back a half-typed prompt.
      if (
        closing ||
        input === undefined ||
        EXIT_COMMANDS.has(input.toLowerCase())
      )
        break;
      if (!input) continue;
      if (overBudget) {
        view.notice(
          `Error: Stopped because the session passed the budget of $${options.budget}.`,
        );
        process.exitCode = 1;
        break;
      }
      const command = input.toLowerCase();
      if (command === "/help") {
        view.notice(
          "/model [id]  ·  /settings  ·  /retry  ·  /clear  ·  /bye\nEnter submits. Shift+Enter or Ctrl+J adds a line.",
        );
        continue;
      }
      if (command === "/settings") {
        const {
          temperature,
          maxOutputTokens,
          maxRetries = "SDK default",
          providerOptions,
          system: _system,
          ...settings
        } = options.optionsForModel?.(modelString) ?? {};
        const activeSettings = {
          model: modelString,
          markdown: options.markdown,
          stats: Boolean(options.showStats),
          cost: Boolean(options.showCost),
          budget: options.budget,
          temperature,
          maxOutputTokens,
          maxRetries,
          ...settings,
        };
        const lines = Object.entries(activeSettings)
          .filter(([, value]) => value !== undefined)
          .map(
            ([key, value]) =>
              `${key}: ${typeof value === "string" ? value : JSON.stringify(value)}`,
          );
        if (providerOptions)
          lines.push(
            `provider options: ${Object.keys(providerOptions).join(", ")}`,
          );
        view.notice(lines.join("\n"));
        continue;
      }
      if (command === CLEAR_COMMAND) {
        reset();
        view.notice("Conversation context cleared.");
        continue;
      }
      if (command === "/model" || command.startsWith("/model ")) {
        const id = input.slice(6).trim();
        if (id && options.resolveChatModel) {
          try {
            ({ model, modelString } = options.resolveChatModel(id));
            view.setModel(modelString);
          } catch (error) {
            if (!interactive) process.exitCode = 1;
            view.notice(formatError(error));
          }
        } else view.notice(`Model: ${modelString}`);
        continue;
      }

      let prompt = input;
      const retry = command === "/retry";
      if (retry) {
        if (lastPrompt === undefined) {
          view.notice("Send a message before retrying.");
          continue;
        }
        prompt = lastPrompt;
      } else {
        view.remember?.(prompt);
        lastPromptIndex = messages.length;
      }
      lastPrompt = prompt;
      const update = view.response(prompt);
      const started = performance.now();
      let firstTextMs: number | undefined;
      let text = "";
      let shown = "";
      const filter = createTerminalFilter();
      let streamError: unknown;
      let usage: UsageInfo | undefined;
      let failed = false;
      let warning: string | undefined;
      const controller = new AbortController();
      active = controller;
      try {
        const result = streamText({
          ...options.optionsForModel?.(modelString),
          model,
          messages: [
            ...messages.slice(0, lastPromptIndex),
            { role: "user", content: prompt },
          ],
          abortSignal: controller.signal,
          onError: ({ error }) => {
            streamError = error;
          },
        });
        for await (const chunk of result.textStream) {
          if (chunk) firstTextMs ??= performance.now() - started;
          text += chunk;
          shown += filter(chunk);
          update(shown);
        }
        if (controller.signal.aborted) throw controller.signal.reason;
        if (streamError) throw streamError;
        const finishReason = await result.finishReason;
        // Read before the check below: a failed turn can still cost money.
        usage = await result.usage;
        assertComplete({
          finishReason,
          rawFinishReason: await result.rawFinishReason,
          streamed: true,
        });
        warning = finishWarning({ finishReason });
        if (!text.trim()) warning ??= "The model returned an empty response.";
        // An empty reply is left out: providers reject it in later requests.
        if (text.trim()) {
          if (retry) messages.length = lastPromptIndex;
          messages.push(
            { role: "user", content: prompt },
            { role: "assistant", content: text },
          );
        }
      } catch (error) {
        update(shown, true);
        // Scripts that pipe input need a failure status. People see the notice.
        if (!interactive && !controller.signal.aborted) process.exitCode = 1;
        if (!closing) {
          view.notice(
            controller.signal.aborted
              ? "Response cancelled."
              : `Error: ${formatError(error, modelString)}`,
          );
        }
        if (!usage) continue;
        failed = true;
      } finally {
        active = undefined;
      }
      if (closing) break;
      const elapsedMs = performance.now() - started;
      if (!failed) update(shown, true);
      if (warning) view.notice(warning);
      if (options.showStats)
        view.notice(formatResponseStats({ usage, elapsedMs, firstTextMs }));
      if (!usage || (!options.showCost && options.budget === undefined))
        continue;
      if (isUsageMissing(usage)) {
        view.notice(
          `Cost: unknown (the provider did not report token usage)${options.budget === undefined ? "" : ". The budget cannot be enforced for this turn."}`,
        );
        continue;
      }

      const { provider, modelId } = parseModelString(modelString);
      const cost = calculateCost({ provider, modelId, usage });
      if (cost) {
        totalCost += cost.totalCost;
        totalInputTokens += cost.inputTokens;
        totalOutputTokens += cost.outputTokens;
        if (options.showCost) {
          view.notice(
            `Cost: ${formatCost(cost)} · session $${totalCost.toFixed(4)}`,
          );
        }
      } else if (options.showCost) {
        view.notice(
          `Cost: unknown pricing for ${modelString} · session $${totalCost.toFixed(4)}`,
        );
      }
      if (options.budget !== undefined && totalCost > options.budget) {
        // Piped input holds prompts, not an answer to this question.
        if (!interactive) {
          overBudget = true;
          continue;
        }
        const answer = (
          await view.read(
            `Budget exceeded ($${totalCost.toFixed(4)}). Continue? [y/N]`,
          )
        )
          ?.trim()
          .toLowerCase();
        if (answer !== "y" && answer !== "yes") break;
      }
    }
  } finally {
    globalThis.AI_SDK_LOG_WARNINGS = warningLogger;
    process.off("SIGINT", onSigint);
    process.off("SIGTERM", terminate);
    close();
    if (options.showCost && totalCost > 0) {
      console.error(
        `Session total cost: $${totalCost.toFixed(4)} (${totalInputTokens.toLocaleString()} in, ${totalOutputTokens.toLocaleString()} out)`,
      );
    }
  }
}
