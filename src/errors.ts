/**
 * Typed CLI errors.
 *
 * Handlers throw `CliError` instead of printing and calling
 * `process.exit(1)` themselves, so they can be tested in isolation.
 * The single top-level boundary, `reportCliError`, formats the error
 * and exits; every other exit for a failed command goes through it.
 */

export const CliErrorCodes = [
  "usage",
  "config",
  "io",
  "session",
  "model",
  "unknown",
] as const;

export type CliErrorCode = (typeof CliErrorCodes)[number];

export interface CliErrorOptions {
  code?: CliErrorCode;
  exitCode?: number;
  hint?: string;
  cause?: unknown;
}

export class CliError extends Error {
  readonly code: CliErrorCode;
  readonly exitCode: number;
  readonly hint?: string;

  constructor(message: string, options: CliErrorOptions = {}) {
    super(message, { cause: options.cause });
    this.name = "CliError";
    this.code = options.code ?? "unknown";
    this.exitCode = options.exitCode ?? 1;
    if (options.hint !== undefined) this.hint = options.hint;
  }
}

export function isCliError(err: unknown): err is CliError {
  return err instanceof CliError;
}

/** Return `err` unchanged when it is a CliError, otherwise wrap it. */
export function toCliError(
  err: unknown,
  code: CliErrorCode = "unknown",
): CliError {
  if (err instanceof CliError) return err;
  return new CliError(err instanceof Error ? err.message : String(err), {
    code,
    cause: err,
  });
}

/** Format an error for stderr: `Error: <message>`, plus a hint line. */
export function formatCliError(err: unknown): string {
  const error = toCliError(err);
  return error.hint === undefined
    ? `Error: ${error.message}`
    : `Error: ${error.message}\nHint: ${error.hint}`;
}

/** Print an error to stderr and exit with its exit code. */
export function reportCliError(err: unknown): never {
  const error = toCliError(err);
  console.error(formatCliError(error));
  process.exit(error.exitCode);
}
