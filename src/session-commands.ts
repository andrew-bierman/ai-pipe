import { CliError } from "./errors.ts";
import { formatError } from "./execute.ts";
import { readStdin } from "./input.ts";
import {
  deleteSession,
  exportSessionJson,
  exportSessionMarkdown,
  importSession,
  listSessions,
  sanitizeSessionName,
} from "./session.ts";
import { sanitizeForTerminal } from "./terminal.ts";

export const SESSION_USAGE = `Usage: ai-pipe session <command>

Commands:
  list                     List all saved sessions
  export <name> [--format] Export a session (json or md, default: json)
  import <name> [file]     Import a session from file or stdin
  import <name> [file] --force  Overwrite an existing session
  delete <name>            Delete a session`;

/** Global options parsed by citty and forwarded to the `session` handler. */
export interface SessionCommandOptions {
  format?: unknown;
  force?: unknown;
  rawArgs?: string[];
}

export function hasForceFlag(parsedForce: unknown, rawArgs: string[]): boolean {
  return (
    parsedForce === true ||
    rawArgs.some((arg) => arg === "--force" || arg === "--force=true")
  );
}

/**
 * Resolve the export format for `session export`.
 *
 * Prefers the raw argv value (so a `--format` flag without a value is
 * reported instead of silently defaulting), then falls back to citty's
 * parsed format arg, and finally to the default `json`.
 */
export function resolveSessionExportFormat(
  parsedFormat: unknown,
  rawArgs: string[],
): string {
  for (let i = 0; i < rawArgs.length; i++) {
    const arg = rawArgs[i];
    if (arg === undefined) continue;
    if (arg === "--format" || arg === "-F") {
      return rawArgs[i + 1] ?? "";
    }
    if (arg.startsWith("--format=")) {
      return arg.slice("--format=".length);
    }
  }
  if (typeof parsedFormat === "string") return parsedFormat;
  if (parsedFormat !== undefined) return String(parsedFormat);
  return "json";
}

async function readOrThrow<T>(input: Promise<T>): Promise<T> {
  try {
    return await input;
  } catch (err: unknown) {
    throw new CliError(formatError(err), { code: "io", cause: err });
  }
}

function sessionError(
  message: string,
  code: CliError["code"] = "session",
): CliError {
  return new CliError(message, { code });
}

/**
 * Handle the `session` subcommand and its sub-actions.
 *
 * Routes to: list, export, import, delete. Throws `CliError` for
 * usage and I/O failures instead of exiting, so the caller can funnel
 * every failure through one error boundary; `--help` prints usage
 * and returns.
 */
export async function handleSessionCommand(
  args: string[],
  options: SessionCommandOptions = {},
): Promise<void> {
  const subcommand = args[0];
  // `session delete my chat` must not delete the session "my".
  const rejectExtraArgs = (expected: number) => {
    const extra = args.slice(expected);
    if (extra.length === 0) return;
    throw sessionError(
      `Unexpected argument${extra.length === 1 ? "" : "s"}: ${extra.join(" ")}. Quote a name that contains spaces.`,
      "usage",
    );
  };

  if (!subcommand || subcommand === "--help" || subcommand === "-h") {
    console.log(SESSION_USAGE);
    return;
  }

  if (subcommand === "list") {
    const sessions = await listSessions();
    if (sessions.length === 0) {
      console.log("No saved sessions.");
    } else {
      console.log("Saved sessions:");
      for (const name of sessions) {
        console.log(`  - ${name}`);
      }
    }
    return;
  }

  if (subcommand === "export") {
    const rawName = args[1];
    if (!rawName) {
      throw sessionError(
        "Session name required. Usage: ai-pipe session export <name> [--format json|md]",
        "usage",
      );
    }
    rejectExtraArgs(2);
    const name = sanitizeSessionName(rawName);
    const format = resolveSessionExportFormat(
      options.format,
      options.rawArgs ?? [],
    );
    if (format === "") {
      throw sessionError(
        'Missing value for --format. Use "json" or "md".',
        "usage",
      );
    }
    if (format !== "json" && format !== "md") {
      throw sessionError(
        `Unsupported format "${format}". Use "json" or "md".`,
        "usage",
      );
    }
    try {
      const output =
        format === "md"
          ? await exportSessionMarkdown(name)
          : await exportSessionJson(name);
      process.stdout.write(sanitizeForTerminal(output));
    } catch (err: unknown) {
      if (err instanceof CliError) throw err;
      throw sessionError(formatError(err), "session");
    }
    return;
  }

  if (subcommand === "import") {
    const rawName = args[1];
    if (!rawName) {
      throw sessionError(
        "Session name required. Usage: ai-pipe session import <name> <file>",
        "usage",
      );
    }
    rejectExtraArgs(3);
    const name = sanitizeSessionName(rawName);
    let content: string;
    const filePath = args[2];
    if (filePath) {
      const file = Bun.file(filePath);
      if (!(await file.exists())) {
        throw sessionError(`File not found: ${filePath}`, "io");
      }
      content = await readOrThrow(file.text());
    } else if (!process.stdin.isTTY) {
      content = await readOrThrow(readStdin());
    } else {
      throw sessionError(
        "Provide a file path or pipe content via stdin. Usage: ai-pipe session import <name> <file>",
        "usage",
      );
    }
    try {
      await importSession(name, content, {
        force: hasForceFlag(options.force, options.rawArgs ?? []),
      });
      console.log(`Session "${name}" imported successfully.`);
    } catch (err: unknown) {
      if (err instanceof CliError) throw err;
      throw sessionError(formatError(err), "session");
    }
    return;
  }

  if (subcommand === "delete") {
    const rawName = args[1];
    if (!rawName) {
      throw sessionError(
        "Session name required. Usage: ai-pipe session delete <name>",
        "usage",
      );
    }
    rejectExtraArgs(2);
    const name = sanitizeSessionName(rawName);
    try {
      await deleteSession(name);
      console.log(`Session "${name}" deleted.`);
    } catch (err: unknown) {
      if (err instanceof CliError) throw err;
      throw sessionError(formatError(err), "session");
    }
    return;
  }

  throw sessionError(
    `Unknown session command "${subcommand}".\n\n${SESSION_USAGE}`,
    "usage",
  );
}
