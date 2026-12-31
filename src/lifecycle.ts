import { stat } from "node:fs/promises";

import { getPricing, parseModelString } from "./cost.ts";
import { CliError, type CliErrorCode, reportCliError } from "./errors.ts";
import { formatError } from "./execute.ts";

/** Throw a `CliError` so the single top-level boundary reports it. */
export function fail(message: string, code: CliErrorCode = "unknown"): never {
  throw new CliError(message, { code });
}

/** Wait for input that may be unreadable, throwing a `CliError` if it is. */
export async function readOrFail<T>(input: Promise<T>): Promise<T> {
  try {
    return await input;
  } catch (err: unknown) {
    return fail(formatError(err));
  }
}

/** A budget is meaningless for a model whose price is not known. */
export function assertPriced(modelString: string): void {
  const { provider, modelId } = parseModelString(modelString);
  if (!getPricing(provider, modelId)) {
    throw new Error(
      `--budget cannot be used with ${modelString} because its price is unknown.`,
    );
  }
}

/**
 * Reject a --config path that is a file, such as one to config.json itself.
 * Every lookup inside it would fail as "missing" and use the defaults. A path
 * that does not exist is fine: `config set` creates it.
 */
export async function assertConfigDir(path: string): Promise<void> {
  const info = await stat(path).catch(() => undefined);
  if (info && !info.isDirectory()) {
    fail(`--config must be a directory, but ${path} is a file.`);
  }
}

/**
 * Handle output that can't be written, which otherwise crashes the process.
 *
 * Diagnostics that nobody reads must not cost the user the answer. Requests and
 * chat add their own stdout listener, because they have cleanup to do first.
 */
export function handleOutputErrors(): void {
  process.stderr.on("error", () => {});
  process.stdout.on("error", (error: NodeJS.ErrnoException) => {
    if (process.stdout.listenerCount("error") > 1) return;
    // A reader such as `head` closing the pipe is not an error.
    if (error.code === "EPIPE") process.exit(0);
    reportCliError(
      new CliError(`Could not write output: ${error.message}`, { code: "io" }),
    );
  });
}

/** Exit codes that shells use for a process ended by a signal. */
const SIGNAL_EXIT_CODES = { SIGINT: 130, SIGTERM: 143 } as const;

/**
 * Run a request that stops cleanly on Ctrl+C, SIGTERM, or a closed pipe.
 *
 * Aborting instead of exiting lets `finally` blocks close MCP servers and
 * plugins. A second signal uses the default behavior and ends the process.
 *
 * @returns Whether the request finished without being interrupted.
 */
export async function runInterruptible(
  run: (signal: AbortSignal) => Promise<void>,
): Promise<boolean> {
  const controller = new AbortController();
  let exitCode: number | undefined;
  let outputError: Error | undefined;
  let settled = false;
  const interrupt = (code: number) => {
    exitCode ??= code;
    controller.abort(new Error("Interrupted."));
  };
  const onInt = () => interrupt(SIGNAL_EXIT_CODES.SIGINT);
  const onTerm = () => interrupt(SIGNAL_EXIT_CODES.SIGTERM);
  // A reader such as `head` closing the pipe is not an error.
  const onStdoutError = (error: NodeJS.ErrnoException) => {
    if (error.code === "EPIPE") {
      interrupt(0);
      return;
    }
    // Later writes fail the same way; one report is enough.
    if (outputError) return;
    // Throwing from this listener would skip the cleanup of the run.
    const failure = new Error(`Could not write output: ${error.message}`);
    if (settled) {
      console.error(`Error: ${failure.message}`);
      process.exitCode = 1;
      return;
    }
    outputError ??= failure;
    controller.abort(failure);
  };
  // Pending promises do not keep the process alive, so a request that can no
  // longer settle would otherwise exit with status 0 and no output.
  const onBeforeExit = () => {
    if (exitCode !== undefined) {
      process.exitCode = exitCode;
      return;
    }
    console.error("Error: The request ended without a response.");
    process.exitCode = 1;
  };
  process.once("SIGINT", onInt);
  process.once("SIGTERM", onTerm);
  process.stdout.on("error", onStdoutError);
  process.once("beforeExit", onBeforeExit);
  try {
    await run(controller.signal);
  } catch (error) {
    if (!controller.signal.aborted) throw error;
  } finally {
    process.off("SIGINT", onInt);
    process.off("SIGTERM", onTerm);
    process.off("beforeExit", onBeforeExit);
    settled = true;
    // The stdout listener stays: a broken pipe can be reported after the run.
  }
  if (outputError) throw outputError;
  if (exitCode === undefined) return true;
  process.exitCode = exitCode;
  return false;
}
