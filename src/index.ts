#!/usr/bin/env -S bun --no-env-file --config=/dev/null
import { stat } from "node:fs/promises";
import { join } from "node:path";
import type { ToolSet } from "ai";
import { defineCommand, renderUsage, runMain, showUsage } from "citty";

import pkg from "../package.json";
import { buildCacheKey, clearCache } from "./cache.ts";
import { type ChainStep, executeChain, loadChainConfig } from "./chain.ts";
import { startChat } from "./chat.ts";
import { CLI_ARGS, CLI_SUBCOMMANDS } from "./cli-meta.ts";
import { generateCompletions } from "./completions.ts";
import {
  type Config,
  DEFAULT_CONFIG_DIR,
  getGenerationSettings,
  listRoles,
  loadRole,
  resolveAlias,
} from "./config.ts";
import { handleConfigCommand } from "./config-commands.ts";
import { APP } from "./constants.ts";
import { getPricing, parseModelString } from "./cost.ts";
import {
  type DiffOptions,
  formatDiffJson,
  formatDiffResults,
  runDiff,
} from "./diff.ts";
import { loadEnvFile } from "./env-file.ts";
import { reportCliError } from "./errors.ts";
import {
  type AnySource,
  buildJsonOutput,
  type ExecutePromptParams,
  executePrompt,
  extractSources,
  formatError,
  formatSourcesText,
  type JsonOutput,
  JsonOutputSchema,
} from "./execute.ts";
import { formatOutput } from "./formats.ts";
import { runInit } from "./init.ts";
import {
  type BuildPromptOptions,
  buildPrompt,
  loadAsDataUrl,
  readFiles,
  readImages,
  readStdin,
} from "./input.ts";
import { renderMarkdown } from "./markdown.ts";
import { loadMCPConfig, MCPManager } from "./mcp.ts";
import {
  buildPartPatches,
  createPartPatchFetch,
  getMediaType,
  listSlicingFlags,
  type MediaFile,
  type PartPatch,
  readMediaFiles,
  toFileParts,
} from "./media.ts";
import { detectLocalModels, GEMMA4_PRESETS, listModels } from "./models.ts";
import {
  type CLIOptions,
  CLIOptionsSchema,
  findFlagConflict,
  findMissingValues,
  findRepeatedSlicingFlags,
  findUnknownFlags,
  loadCliConfig,
  parseNumber,
  parseRepeatableFlag,
  type RequestOptions,
  resolveOptions,
  resolveRequestOptions,
} from "./options.ts";
import { PluginManager } from "./plugins.ts";
import {
  getModelCacheScope,
  getProviderApiKeyEnvVars,
  getProviderConfigEnvVar,
  getProviderCredentialSets,
  getProviderEndpoint,
  PROVIDER_ENV_VAR_ALTERNATIVES,
  PROVIDER_OPTIONAL_ENV_VARS,
  ProviderIdSchema,
  printProviders,
  resolveModel,
} from "./provider.ts";
import {
  deleteSession,
  exportSessionJson,
  exportSessionMarkdown,
  type HistoryMessage,
  HistoryMessageSchema,
  HistorySchema,
  importSession,
  listSessions,
  loadHistory,
  type OpenSession,
  openSession,
  sanitizeSessionName,
  saveHistory,
} from "./session.ts";
import { printResponseStats } from "./stats.ts";
import {
  loadStructuredOutput,
  type StructuredOutput,
} from "./structured-output.ts";
import {
  listTemplates,
  loadTemplate,
  renderPromptTemplate,
} from "./templates.ts";
import { sanitizeForTerminal } from "./terminal.ts";
import { buildStaticTools, loadToolsConfig } from "./tools.ts";
import { checkForUpdates } from "./update.ts";

export {
  CliError,
  type CliErrorCode,
  formatCliError,
  isCliError,
  reportCliError,
  toCliError,
} from "./errors.ts";
export {
  type AnySource,
  type BuildPromptOptions,
  buildJsonOutput,
  buildPrompt,
  type CLIOptions,
  CLIOptionsSchema,
  extractSources,
  formatSourcesText,
  type HistoryMessage,
  HistoryMessageSchema,
  HistorySchema,
  type JsonOutput,
  JsonOutputSchema,
  loadAsDataUrl,
  loadHistory,
  readFiles,
  readImages,
  resolveOptions,
  sanitizeSessionName,
  saveHistory,
};

/**
 * Global options parsed by citty and forwarded to the `session` handler.
 *
 * citty consumes global flags such as `--format` before the session handler
 * runs, so they are no longer present in the positional args array.
 */
interface SessionCommandOptions {
  format?: unknown;
  force?: unknown;
  rawArgs?: string[];
}

function hasForceFlag(parsedForce: unknown, rawArgs: string[]): boolean {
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
function resolveSessionExportFormat(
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

/**
 * Handle the `session` subcommand and its sub-actions.
 *
 * Routes to: list, export, import, delete.
 * Prints usage information if no valid sub-action is provided.
 *
 * @param args - The remaining arguments after "session".
 * @param options - Global options parsed by citty (format, raw argv).
 */
async function handleSessionCommand(
  args: string[],
  options: SessionCommandOptions = {},
): Promise<void> {
  const subcommand = args[0];
  // `session delete my chat` must not delete the session "my".
  const rejectExtraArgs = (expected: number) => {
    const extra = args.slice(expected);
    if (extra.length === 0) return;
    fail(
      `Unexpected argument${extra.length === 1 ? "" : "s"}: ${extra.join(" ")}. Quote a name that contains spaces.`,
    );
  };

  if (!subcommand || subcommand === "--help" || subcommand === "-h") {
    console.log(`Usage: ai-pipe session <command>

Commands:
  list                     List all saved sessions
  export <name> [--format] Export a session (json or md, default: json)
  import <name> [file]     Import a session from file or stdin
  import <name> [file] --force  Overwrite an existing session
  delete <name>            Delete a session`);
    process.exit(0);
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
    process.exit(0);
  }

  if (subcommand === "export") {
    const rawName = args[1];
    if (!rawName) {
      console.error(
        "Error: Session name required. Usage: ai-pipe session export <name> [--format json|md]",
      );
      process.exit(1);
    }
    rejectExtraArgs(2);
    const name = sanitizeSessionName(rawName);
    const format = resolveSessionExportFormat(
      options.format,
      options.rawArgs ?? [],
    );
    if (format === "") {
      console.error('Error: Missing value for --format. Use "json" or "md".');
      process.exit(1);
    }
    if (format !== "json" && format !== "md") {
      console.error(
        `Error: Unsupported format "${format}". Use "json" or "md".`,
      );
      process.exit(1);
    }
    try {
      const output =
        format === "md"
          ? await exportSessionMarkdown(name)
          : await exportSessionJson(name);
      process.stdout.write(sanitizeForTerminal(output));
    } catch (err: unknown) {
      console.error(
        `Error: ${err instanceof Error ? err.message : String(err)}`,
      );
      process.exit(1);
    }
    return;
  }

  if (subcommand === "import") {
    const rawName = args[1];
    if (!rawName) {
      console.error(
        "Error: Session name required. Usage: ai-pipe session import <name> <file>",
      );
      process.exit(1);
    }
    rejectExtraArgs(3);
    const name = sanitizeSessionName(rawName);
    // Read from file argument or stdin
    let content: string;
    const filePath = args[2];
    if (filePath) {
      const file = Bun.file(filePath);
      if (!(await file.exists())) {
        console.error(`Error: File not found: ${filePath}`);
        process.exit(1);
      }
      content = await readOrFail(file.text());
    } else if (!process.stdin.isTTY) {
      content = await readOrFail(readStdin());
    } else {
      console.error(
        "Error: Provide a file path or pipe content via stdin. Usage: ai-pipe session import <name> <file>",
      );
      process.exit(1);
    }
    try {
      await importSession(name, content, {
        force: hasForceFlag(options.force, options.rawArgs ?? []),
      });
      console.log(`Session "${name}" imported successfully.`);
    } catch (err: unknown) {
      console.error(
        `Error: ${err instanceof Error ? err.message : String(err)}`,
      );
      process.exit(1);
    }
    return;
  }

  if (subcommand === "delete") {
    const rawName = args[1];
    if (!rawName) {
      console.error(
        "Error: Session name required. Usage: ai-pipe session delete <name>",
      );
      process.exit(1);
    }
    rejectExtraArgs(2);
    const name = sanitizeSessionName(rawName);
    try {
      await deleteSession(name);
      console.log(`Session "${name}" deleted.`);
    } catch (err: unknown) {
      console.error(
        `Error: ${err instanceof Error ? err.message : String(err)}`,
      );
      process.exit(1);
    }
    return;
  }

  console.error(`Error: Unknown session command "${subcommand}".

Usage: ai-pipe session <command>

Commands:
  list                     List all saved sessions
  export <name> [--format] Export a session (json or md, default: json)
  import <name> [file]     Import a session from file or stdin
  import <name> [file] --force  Overwrite an existing session
  delete <name>            Delete a session`);
  process.exit(1);
}

const HOME_DIR = Bun.env.HOME ?? Bun.env.USERPROFILE ?? "";

export interface VerboseConfigDiagnosticsInput {
  configDir: string;
  configLoaded: boolean;
  apiKeysLoaded: boolean;
}

/** Format config directory and file-load diagnostics for `--verbose` stderr output. */
export function formatConfigDiagnostics({
  configDir,
  configLoaded,
  apiKeysLoaded,
}: VerboseConfigDiagnosticsInput): string {
  return [
    `[verbose] Config directory: ${configDir}`,
    `[verbose] config.json: ${configLoaded ? "loaded" : "defaulted"}`,
    `[verbose] apiKeys.json: ${apiKeysLoaded ? "loaded" : "defaulted"}`,
    "",
  ].join("\n");
}

export interface VerboseModelDiagnosticsInput {
  rawModel: string;
  resolvedModel: string;
  modelSource: "cli" | "config" | "default" | "diff";
  aliasExpanded: boolean;
  config: Config;
  apiKeyEnvVars: ReadonlySet<string>;
  env?: Record<string, string | undefined>;
}

/** Format model, alias, provider, endpoint, and redacted credential diagnostics for `--verbose`. */
export function formatModelDiagnostics({
  rawModel,
  resolvedModel,
  modelSource,
  aliasExpanded,
  config,
  apiKeyEnvVars,
  env = process.env,
}: VerboseModelDiagnosticsInput): string {
  const { provider, modelId } = parseModelString(resolvedModel);
  const isCustom = Boolean(
    config.customProviders && Object.hasOwn(config.customProviders, provider),
  );
  const builtIn = ProviderIdSchema.safeParse(provider);
  const providerType = isCustom
    ? "custom"
    : builtIn.success
      ? "built-in"
      : "unknown";

  let endpoint: string | undefined;
  try {
    endpoint = getProviderEndpoint(provider, config.customProviders)?.endpoint;
  } catch {
    const rawBaseURL = isCustom
      ? config.customProviders?.[provider]?.baseURL
      : undefined;
    if (rawBaseURL) {
      const parsed = URL.parse(rawBaseURL);
      if (
        parsed &&
        (parsed.protocol === "http:" || parsed.protocol === "https:") &&
        !parsed.username &&
        !parsed.password
      ) {
        endpoint = parsed.href.replace(/\/+$/, "");
      }
    }
  }

  const getEnvStatus = (varName: string): string => {
    if (apiKeyEnvVars.has(varName)) return "set via apiKeys.json";
    if (env[varName]?.trim()) return "set via environment";
    return "missing";
  };

  let credentials: string[];
  if (isCustom) {
    const apiKeyEnv = config.customProviders?.[provider]?.apiKeyEnv;
    credentials = apiKeyEnv
      ? [`${apiKeyEnv}: ${getEnvStatus(apiKeyEnv)}`]
      : ["none required"];
  } else if (builtIn.success) {
    const alternatives = PROVIDER_ENV_VAR_ALTERNATIVES[builtIn.data];
    const sets = getProviderCredentialSets(builtIn.data);
    const isSet = (v: string) =>
      apiKeyEnvVars.has(v) || Boolean(env[v]?.trim());
    // Report a complete set if there is one, or else the documented default.
    const requiredSet = sets.find((set) => set.every(isSet)) ?? sets[0] ?? [];
    const requiredGroups = requiredSet.map((v) =>
      alternatives?.includes(v) ? alternatives : [v],
    );
    const optional = PROVIDER_OPTIONAL_ENV_VARS[builtIn.data] ?? [];
    const getGroupStatus = (group: readonly string[]): string => {
      if (group.some((v) => apiKeyEnvVars.has(v)))
        return "set via apiKeys.json";
      if (group.some((v) => env[v]?.trim())) return "set via environment";
      return "missing";
    };
    credentials =
      requiredGroups.length > 0 || optional.length > 0
        ? [
            ...requiredGroups.map(
              (group) => `${group.join(" or ")}: ${getGroupStatus(group)}`,
            ),
            ...optional.map((v) => `${v}: ${getEnvStatus(v)}`),
          ]
        : ["none required"];
  } else {
    credentials = ["unknown provider"];
  }

  const lines = [
    `[verbose] Model input: ${rawModel} (source: ${modelSource}, alias expanded: ${aliasExpanded ? "yes" : "no"})`,
    `[verbose] Resolved model: ${provider}/${modelId}`,
    `[verbose] Provider: ${provider} (${providerType})`,
  ];
  if (endpoint) {
    lines.push(`[verbose] Endpoint: ${endpoint}`);
  }
  lines.push(`[verbose] Credentials: ${credentials.join(", ")}`, "");
  return lines.join("\n");
}

/**
 * Copy keys from apiKeys.json into process.env, where the SDKs read them.
 * Variables that are already set win, unless they are blank. Blank keys are
 * skipped, because they count as missing.
 *
 * @returns The variables that were filled in.
 */
export function injectApiKeys(config: Config): Set<string> {
  const injected = new Set<string>();
  for (const [provider, key] of Object.entries(config.apiKeys ?? {})) {
    const providerId = ProviderIdSchema.safeParse(provider);
    if (!providerId.success || !key.trim()) continue;
    const keyVar = getProviderConfigEnvVar(providerId.data);
    const accepted = getProviderApiKeyEnvVars(providerId.data);
    if (keyVar && !accepted.some((envVar) => process.env[envVar]?.trim())) {
      process.env[keyVar] = key;
      injected.add(keyVar);
    }
  }
  return injected;
}

/** Print an error and exit with status 1. */
function fail(message: string): never {
  console.error(`Error: ${message}`);
  process.exit(1);
}

/** Wait for input that may be unreadable, and exit with status 1 if it is. */
async function readOrFail<T>(input: Promise<T>): Promise<T> {
  try {
    return await input;
  } catch (err: unknown) {
    return fail(formatError(err));
  }
}

/** A budget is meaningless for a model whose price is not known. */
function assertPriced(modelString: string): void {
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
async function assertConfigDir(path: string): Promise<void> {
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
function handleOutputErrors(): void {
  process.stderr.on("error", () => {});
  process.stdout.on("error", (error: NodeJS.ErrnoException) => {
    if (process.stdout.listenerCount("error") > 1) return;
    // A reader such as `head` closing the pipe is not an error.
    if (error.code === "EPIPE") process.exit(0);
    fail(`Could not write output: ${error.message}`);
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
async function runInterruptible(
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

async function runAction(
  promptArgs: string[],
  rawOpts: Record<string, unknown>,
): Promise<void> {
  const parsed = CLIOptionsSchema.safeParse(rawOpts);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      console.error(
        `Error: Invalid option "${issue.path.join(".")}": ${issue.message}`,
      );
    }
    process.exit(1);
  }
  const opts = parsed.data;
  const allowedTools = opts.agentTools?.split(",").map((name) => name.trim());
  if (opts.agent) {
    if (!opts.mcp || !allowedTools?.length || allowedTools.includes("")) {
      console.error(
        "Error: --agent requires --mcp and a comma-separated --agent-tools allowlist.",
      );
      process.exit(1);
    }
    if (opts.chat || opts.chain || opts.diff || opts.tools) {
      console.error(
        "Error: --agent is a one-shot mode and cannot be combined with --chat, --chain, --diff, or --tools.",
      );
      process.exit(1);
    }
  } else if (opts.agentTools !== undefined || opts.agentSteps !== undefined) {
    console.error("Error: --agent-tools and --agent-steps require --agent.");
    process.exit(1);
  } else if (opts.mcp) {
    console.error(
      "Error: --mcp requires --agent. Without --agent, there is no --agent-tools allowlist and every MCP tool would be exposed with execute().",
    );
    process.exit(1);
  }

  const conflict = findFlagConflict(opts, promptArgs.length > 0);
  if (conflict) fail(conflict);

  const configDir = opts.config ?? DEFAULT_CONFIG_DIR;

  // Handle info flags first
  if (opts.providers) {
    let config: Config;
    try {
      config = await loadCliConfig(opts.config);
    } catch (err: unknown) {
      reportCliError(err);
    }
    injectApiKeys(config);
    printProviders(config.customProviders);
    return;
  }

  if (opts.completions) {
    try {
      process.stdout.write(`${generateCompletions(opts.completions)}\n`);
      return;
    } catch (err: unknown) {
      console.error(`Error: ${formatError(err)}`);
      process.exit(1);
    }
  }

  // List available roles
  if (opts.roles) {
    const roles = await listRoles(configDir);
    const rolesDir = join(configDir, "roles", "/");
    if (roles.length === 0) {
      console.log(`No roles found. Create role files in ${rolesDir}`);
      console.log(`Example: ${rolesDir}reviewer.md`);
    } else {
      console.log("Available roles:");
      for (const role of roles) {
        console.log(`  - ${role}`);
      }
    }
    return;
  }

  // List available templates
  if (opts.templates) {
    const templates = await listTemplates(configDir);
    const templatesDir = join(configDir, "templates", "/");
    if (templates.length === 0) {
      console.log(
        `No templates found. Create template files in ${templatesDir}`,
      );
      console.log(`Example: ${templatesDir}review.md`);
    } else {
      console.log("Available templates:");
      for (const template of templates) {
        console.log(`  - ${template}`);
      }
    }
    return;
  }

  let structuredOutput: StructuredOutput | undefined;
  if (opts.schema !== undefined) {
    if (
      opts.chat ||
      opts.diff ||
      opts.chain ||
      opts.json ||
      opts.raw ||
      opts.format ||
      opts.markdown
    ) {
      console.error(
        "Error: --schema is for single prompts and cannot be combined with --chat, --diff, --chain, --json, --raw, --format, or --markdown.",
      );
      process.exit(1);
    }
    try {
      structuredOutput = await loadStructuredOutput(opts.schema);
    } catch (err: unknown) {
      console.error(`Error: ${formatError(err)}`);
      process.exit(1);
    }
  }

  let config: Config;
  try {
    config = await loadCliConfig(opts.config);
  } catch (err: unknown) {
    reportCliError(err);
  }

  const apiKeyEnvVars = injectApiKeys(config);

  if (opts.verbose) {
    const [configLoaded, apiKeysLoaded] = await Promise.all([
      Bun.file(join(configDir, APP.configFile)).exists(),
      Bun.file(join(configDir, APP.apiKeysFile)).exists(),
    ]);
    process.stderr.write(
      formatConfigDiagnostics({ configDir, configLoaded, apiKeysLoaded }),
    );
  }

  // In chat mode, skip stdin/prompt reading — input comes from the REPL
  const hasStdin = !opts.chat && !process.stdin.isTTY;
  const argPrompt = promptArgs.length > 0 ? promptArgs.join(" ") : null;
  const stdinContent = hasStdin ? await readOrFail(readStdin()) : null;

  // Gemini reads PDFs, Office files, audio and video itself. Every other file
  // is added to the prompt as text.
  let readsMedia = false;
  if (!opts.chat && !opts.diff && !opts.chain) {
    try {
      const target = resolveAlias(
        config,
        opts.model ?? config.model ?? APP.defaultModel,
      );
      const { provider } = parseModelString(target);
      readsMedia =
        (provider === "google" || provider === "vertex") &&
        !Object.hasOwn(config.customProviders ?? {}, provider);
      const slicingFlags = listSlicingFlags(opts);
      if (slicingFlags.length > 0 && !readsMedia) {
        throw new Error(
          `${slicingFlags.join(", ")} can only be used with google/ and vertex/ models, not ${target}.`,
        );
      }
    } catch (err: unknown) {
      fail(formatError(err));
    }
  }
  const isMedia = (path: string) =>
    readsMedia && getMediaType(path) !== undefined;
  const textPaths = opts.file?.filter((path) => !isMedia(path)) ?? [];

  let fileContent: string | null = null;
  let mediaFiles: MediaFile[] = [];
  try {
    fileContent = textPaths.length ? await readFiles(textPaths) : null;
    mediaFiles = await readMediaFiles(opts.file?.filter(isMedia) ?? []);
  } catch (err: unknown) {
    console.error(`Error: ${formatError(err)}`);
    process.exit(1);
  }

  let images: { url: string }[] = [];
  try {
    images = opts.image?.length ? await readImages(opts.image) : [];
  } catch (err: unknown) {
    console.error(`Error: ${formatError(err)}`);
    process.exit(1);
  }

  let partPatches: PartPatch[] = [];
  if (readsMedia) {
    try {
      partPatches = buildPartPatches(opts, mediaFiles, images);
    } catch (err: unknown) {
      fail(formatError(err));
    }
  }

  let prompt = buildPrompt({ prompt: argPrompt, fileContent, stdinContent });

  // Apply template if --template is set
  if (opts.template) {
    const templateContent = await readOrFail(
      loadTemplate(opts.template, configDir),
    );
    if (templateContent !== null) {
      prompt = renderPromptTemplate(templateContent, prompt);
    } else {
      const templateFilename = opts.template.endsWith(".md")
        ? opts.template
        : `${opts.template}.md`;
      console.error(
        `Error: Template "${opts.template}" not found. Create it at ${join(configDir, "templates", templateFilename)} or run "ai-pipe --templates" to see available templates.`,
      );
      process.exit(1);
    }
  }

  if (
    !opts.chat &&
    !opts.diff &&
    !prompt &&
    images.length === 0 &&
    mediaFiles.length === 0
  ) {
    // Help text would be taken for the answer by whatever reads stdout.
    if (hasStdin) {
      fail(
        'No prompt: stdin was empty and none was given. Run "ai-pipe --help" for usage.',
      );
    }
    await showUsage(mainCommand);
    process.exit(0);
  }

  // --system takes precedence over --role. Both override configured prompts.
  let explicitSystem = opts.system;
  if (opts.role && opts.system === undefined) {
    const roleContent = await readOrFail(loadRole(opts.role, configDir));
    if (roleContent === null) {
      const roleFilename = opts.role.endsWith(".md")
        ? opts.role
        : `${opts.role}.md`;
      fail(
        `Role "${opts.role}" not found. Create it at ${join(configDir, "roles", roleFilename)} or run "ai-pipe --roles" to see available roles.`,
      );
    }
    explicitSystem = roleContent;
  }
  const requestOptionsFor = (model: string): RequestOptions =>
    resolveRequestOptions(model, { ...opts, system: explicitSystem }, config);

  // Handle --diff: compare multiple models for the same prompt
  if (opts.diff) {
    let models: string[];
    try {
      models = opts.diff
        .split(",")
        .map((m) => m.trim())
        .filter(Boolean)
        .map((m) => resolveAlias(config, m));
    } catch (err: unknown) {
      fail(formatError(err));
    }

    if (models.length < 2) {
      console.error(
        'Error: --diff requires at least 2 comma-separated models (e.g., --diff "openai/gpt-4o,anthropic/claude-sonnet-4-5")',
      );
      process.exit(1);
    }

    if (!prompt) {
      console.error("Error: --diff requires a prompt.");
      process.exit(1);
    }

    const diffOptions: DiffOptions = {
      models,
      customProviders: config.customProviders,
      optionsForModel: requestOptionsFor,
      prompt,
      showCost: opts.cost,
    };

    if (opts.verbose) {
      const rawDiffModels = opts.diff
        .split(",")
        .map((m) => m.trim())
        .filter(Boolean);
      for (const rawModel of rawDiffModels) {
        const resolvedModel = resolveAlias(config, rawModel);
        process.stderr.write(
          formatModelDiagnostics({
            rawModel,
            resolvedModel,
            modelSource: "diff",
            aliasExpanded: resolvedModel !== rawModel,
            config,
            apiKeyEnvVars,
          }),
        );
      }
    }

    try {
      await runInterruptible(async (abortSignal) => {
        const results = await runDiff({ ...diffOptions, abortSignal });
        // Interrupted requests come back as failed results.
        abortSignal.throwIfAborted();
        if (opts.stats) {
          for (const result of results) {
            if (result.durationMs > 0) {
              printResponseStats({
                usage: result.usage,
                elapsedMs: result.durationMs,
                label: result.model,
              });
            }
          }
        }
        const output = opts.json
          ? formatDiffJson(results)
          : formatDiffResults(results);
        process.stdout.write(`${sanitizeForTerminal(output)}\n`);
        if (results.every((result) => result.error !== undefined)) {
          process.exitCode = 1;
        }
      });
    } catch (err: unknown) {
      fail(formatError(err));
    }
    return;
  }

  let resolved: ReturnType<typeof resolveOptions>;
  try {
    resolved = resolveOptions({ ...opts, system: explicitSystem }, config);
    if (opts.budget !== undefined) assertPriced(resolved.modelString);
  } catch (err: unknown) {
    fail(formatError(err));
  }
  const {
    modelString,
    system: systemPrompt,
    temperature,
    maxOutputTokens,
    markdown,
  } = resolved;

  let chainSteps: ChainStep[] | undefined;
  if (opts.chain) {
    try {
      chainSteps = await loadChainConfig(opts.chain);
    } catch (err: unknown) {
      fail(formatError(err));
    }
  }

  const resolveMainModel = () => {
    try {
      return resolveModel(
        modelString,
        config.customProviders,
        partPatches.length > 0 ? createPartPatchFetch(partPatches) : undefined,
      );
    } catch (err: unknown) {
      return fail(formatError(err, modelString));
    }
  };

  if (opts.verbose) {
    const rawModel = opts.model ?? config.model ?? APP.defaultModel;
    const modelSource = opts.model
      ? "cli"
      : config.model
        ? "config"
        : "default";
    process.stderr.write(
      formatModelDiagnostics({
        rawModel,
        resolvedModel: modelString,
        modelSource,
        aliasExpanded: modelString !== rawModel,
        config,
        apiKeyEnvVars,
      }),
    );
  }

  // If --chain is set, execute chain mode (non-streaming, sequential LLM calls)
  if (chainSteps) {
    const steps = chainSteps;
    // The default model needs credentials only when a step relies on it.
    const defaultModel = steps.some((step) => !step.model)
      ? resolveMainModel()
      : undefined;
    try {
      await runInterruptible(async (abortSignal) => {
        const result = await executeChain({
          steps,
          initialInput: prompt,
          defaultModel,
          defaultModelString: modelString,
          config,
          maxRetries: opts.retries,
          temperature: opts.temperature,
          maxOutputTokens: opts.maxOutputTokens,
          verbose: opts.verbose,
          showStats: opts.stats,
          abortSignal,
        });
        const text = sanitizeForTerminal(result.text);
        if (opts.format || opts.json) {
          const output: JsonOutput = { ...result };
          process.stdout.write(
            `${sanitizeForTerminal(formatOutput(output, opts.format ?? "json"))}\n`,
          );
        } else {
          process.stdout.write(markdown ? renderMarkdown(text) : `${text}\n`);
        }
      });
    } catch (err: unknown) {
      fail(formatError(err));
    }
    return;
  }

  const model = resolveMainModel();

  // If --chat is set, enter interactive chat mode instead of one-shot execution
  if (opts.chat) {
    let catalog:
      | { provider: string; expiresAt: number; models: Promise<string[]> }
      | undefined;
    await startChat({
      model,
      modelString,
      optionsForModel: requestOptionsFor,
      modelSuggestions: async (currentModel, query) => {
        const provider = query.includes("/")
          ? parseModelString(query).provider
          : parseModelString(currentModel).provider;
        const aliases = Object.keys(config.aliases ?? {});
        if (catalog?.provider !== provider || Date.now() >= catalog.expiresAt) {
          catalog = {
            provider,
            expiresAt: Date.now() + 15_000,
            models: listModels(provider, config).catch(() => []),
          };
        }
        const models = await catalog.models;
        const presets = Object.keys(GEMMA4_PRESETS);
        return [...new Set([...aliases, ...models, ...presets])]
          .filter((id) => id.toLowerCase().includes(query.toLowerCase()))
          .slice(0, 60);
      },
      resolveChatModel: (id) => {
        const selected = resolveAlias(config, id);
        if (opts.budget !== undefined) assertPriced(selected);
        return {
          model: resolveModel(selected, config.customProviders),
          modelString: selected,
        };
      },
      markdown:
        opts.markdown ?? Boolean(process.stdin.isTTY && process.stdout.isTTY),
      showCost: opts.cost,
      showStats: opts.stats,
      budget: opts.budget,
    });
    return;
  }

  // Load tools from config file if --tools flag is provided
  let staticTools: ToolSet = {};
  try {
    const toolConfigs = await loadToolsConfig(opts.tools);
    staticTools = buildStaticTools(toolConfigs);
  } catch (err: unknown) {
    console.error(`Error: ${formatError(err)}`);
    process.exit(1);
  }

  try {
    const finished = await runInterruptible(async (abortSignal) => {
      let mcpManager: MCPManager | undefined;
      let pluginManager: PluginManager | undefined;
      try {
        // Read the session and plugins first, so that a broken file is reported
        // before any MCP server starts.
        const sessionName = opts.session
          ? sanitizeSessionName(opts.session)
          : null;
        const session: OpenSession | undefined = sessionName
          ? await openSession(sessionName)
          : undefined;

        const defaultPluginsPath = join(HOME_DIR, ".ai-pipe", "plugins.json");
        const pluginsConfigPath = opts.plugins ?? defaultPluginsPath;
        try {
          // An explicitly supplied --plugins file must exist. Only the default
          // config path is optional.
          if (
            opts.plugins !== undefined ||
            (await Bun.file(pluginsConfigPath).exists())
          ) {
            pluginManager = new PluginManager();
            await pluginManager.loadPlugins(pluginsConfigPath);
          }
        } catch (err) {
          throw new Error(`Could not load plugins: ${formatError(err)}`);
        }

        const selectedNames = opts.agent ? new Set(allowedTools) : undefined;
        let mcpTools: ToolSet = {};
        if (opts.mcp) {
          try {
            const mcpConfig = await loadMCPConfig(opts.mcp);
            mcpManager = new MCPManager({ verbose: opts.verbose });
            // Each server has its own time limit, so a slow one can't end the rest.
            await mcpManager.connect(mcpConfig, abortSignal);
            mcpTools = await mcpManager.getTools(selectedNames, abortSignal);
          } catch (err) {
            throw new Error(`Could not load MCP config: ${formatError(err)}`);
          }
        }

        let agent: ExecutePromptParams["agent"];
        if (selectedNames) {
          for (const name of selectedNames) {
            if (!Object.hasOwn(mcpTools, name) || !mcpTools[name]?.execute) {
              throw new Error(
                `MCP tool "${name}" is unavailable or cannot execute.`,
              );
            }
          }
          agent = { tools: mcpTools, steps: opts.agentSteps ?? 5 };
        }

        const allTools = { ...staticTools, ...mcpTools };
        const tools = Object.keys(allTools).length > 0 ? allTools : undefined;

        if (pluginManager) {
          prompt = await pluginManager.beforeRequest({
            prompt,
            model: modelString,
            system: systemPrompt,
          });
        }

        if (structuredOutput) {
          prompt = `${prompt}\n\n${structuredOutput.instruction}`;
        }
        const messages = session?.messages ?? [];

        if (session) {
          const hasSystem = messages[0]?.role === "system";
          // A configured prompt only applies to new sessions. An explicit --system
          // or --role replaces the one the session started with.
          if (explicitSystem !== undefined && hasSystem) messages.shift();
          const newSystem =
            messages.length === 0 ? systemPrompt : explicitSystem;
          if (newSystem)
            messages.unshift({ role: "system", content: newSystem });
          // The files themselves are not saved, so name them in the history.
          const attached = mediaFiles.map(({ name }) => name).join(", ");
          messages.push({
            role: "user",
            content: buildPrompt({
              prompt,
              fileContent: attached && `[Attached: ${attached}]`,
            }),
          });
        }

        const generation = getGenerationSettings(
          config,
          modelString,
          opts.retries,
        );
        // Build cache key for non-session mode when caching is enabled
        const useCache =
          !agent &&
          !tools &&
          !sessionName &&
          !structuredOutput &&
          opts.cache &&
          !opts.raw &&
          (opts.json || opts.format || !opts.stream);
        const cacheKey = useCache
          ? buildCacheKey({
              model: modelString,
              ...getModelCacheScope(modelString, config.customProviders),
              system: systemPrompt,
              prompt,
              temperature,
              maxOutputTokens,
              generation,
              images,
              attachments: [...mediaFiles, ...partPatches],
            })
          : null;

        const activePluginManager = pluginManager;
        await executePrompt({
          model,
          modelString,
          messages: sessionName ? messages : undefined,
          prompt: sessionName ? undefined : prompt,
          system: sessionName ? undefined : systemPrompt,
          images,
          files: toFileParts(mediaFiles),
          temperature,
          maxOutputTokens,
          stream: opts.stream,
          json: opts.json,
          raw: opts.raw,
          format: opts.format,
          structuredOutput,
          markdown,
          showCost: opts.cost,
          showStats: opts.stats,
          session:
            session && sessionName
              ? {
                  name: sessionName,
                  messages,
                  saveHistory: (_name, turn) => session.save(turn),
                }
              : undefined,
          abortSignal,
          cacheKey,
          tools: agent ? undefined : tools,
          agent,
          budget: opts.budget,
          generation,
          afterResponseTransform: activePluginManager?.hasAfterResponseHook()
            ? async (text: string, usage) =>
                activePluginManager.afterResponse({
                  text,
                  model: modelString,
                  usage,
                })
            : undefined,
        });
      } finally {
        // Clean up MCP server connections on exit
        if (mcpManager) {
          await mcpManager.close();
        }
        // Clean up plugins on exit
        if (pluginManager) {
          await pluginManager.cleanup();
        }
      }
    });
    if (!finished) return;
  } catch (err: unknown) {
    console.error(`Error: ${formatError(err, modelString)}`);
    process.exitCode = 1;
    return;
  }

  // Check for updates (bounded wait, printed to stderr)
  if (opts.updateCheck !== false) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 3000);
    try {
      const updateMessage = await checkForUpdates(undefined, controller.signal);
      if (updateMessage) {
        process.stderr.write(updateMessage);
      }
    } catch {
      // Timeout or abort — silently ignore
    } finally {
      clearTimeout(timeout);
    }
  }
}

/**
 * citty command definition for the CLI.
 *
 * All options are defined as citty args. Repeatable flags (-f, -i) are
 * handled separately via parseRepeatableFlag() since citty does not
 * support repeatable options natively.
 */
export const mainCommand = defineCommand({
  meta: {
    name: APP.name,
    version: pkg.version,
    description: APP.description,
  },
  args: CLI_ARGS,
  async run({ args, rawArgs }) {
    // Collect positional args (prompt words) from citty's _ array
    const promptArgs = args._ || [];

    const unknownFlags = findUnknownFlags(rawArgs, CLI_ARGS);
    if (unknownFlags.length > 0) {
      fail(
        `Unknown option${unknownFlags.length === 1 ? "" : "s"}: ${unknownFlags.join(", ")}. Run "ai-pipe --help" for available options. To send text that starts with a dash, pipe it in.`,
      );
    }
    const repeatedFlags = findRepeatedSlicingFlags(rawArgs);
    if (repeatedFlags.length > 0) {
      fail(
        `${repeatedFlags.join(", ")} can only be given once and applies to every attached file of a matching type.`,
      );
    }
    // `session export` reports a missing format itself, with its own choices.
    const missingValues = findMissingValues(args).filter(
      (flag) => flag !== "--format" || promptArgs[0] !== "session",
    );
    if (missingValues.length > 0) {
      fail(`Missing value for ${missingValues.join(", ")}.`);
    }
    if (args.config !== undefined) await assertConfigDir(args.config);
    if (args.envFile !== undefined) {
      try {
        await loadEnvFile(args.envFile);
      } catch (err: unknown) {
        fail(formatError(err));
      }
    }

    // Detect subcommands before normal flag processing. Words after "--" are
    // always a prompt, even if the first one is the name of a command.
    const separator = rawArgs.indexOf("--");
    const isPrompt =
      separator !== -1 && promptArgs.length === rawArgs.length - separator - 1;
    const firstArg = isPrompt ? undefined : promptArgs[0];
    if (firstArg === "init") {
      await runInit();
      return;
    }
    if (firstArg === "config") {
      try {
        await handleConfigCommand(promptArgs.slice(1), args.config);
      } catch (err: unknown) {
        reportCliError(err);
      }
      return;
    }
    if (firstArg === "session") {
      await handleSessionCommand(promptArgs.slice(1), {
        format: args.format,
        force: args.force,
        rawArgs,
      });
      return;
    }
    // Only the exact command: "cache" is also a likely first word of a prompt.
    if (
      firstArg === "cache" &&
      (promptArgs.length === 1 ||
        (promptArgs.length === 2 && promptArgs[1] === "clear"))
    ) {
      if (promptArgs.length === 1) fail("Usage: ai-pipe cache clear");
      const removed = await clearCache();
      console.log(
        `Removed ${removed} cached response${removed === 1 ? "" : "s"}.`,
      );
      return;
    }
    if (firstArg === "models") {
      try {
        const config = await loadCliConfig(args.config);
        const defaultModel = resolveAlias(
          config,
          config.model ?? APP.defaultModel,
        );
        const provider =
          promptArgs[1] ?? parseModelString(defaultModel).provider;
        if (promptArgs.length > 2)
          throw new Error("Usage: ai-pipe models [provider]");
        if (args.detect && promptArgs[1])
          throw new Error("Use models --detect without a provider.");
        const models = args.detect
          ? await detectLocalModels(config)
          : await listModels(provider, config);
        if (models.length > 0) process.stdout.write(`${models.join("\n")}\n`);
      } catch (err: unknown) {
        reportCliError(err);
      }
      return;
    }

    // Parse repeatable flags manually (citty does not support repeatable options)
    const files = parseRepeatableFlag(rawArgs, "-f", "--file");
    const images = parseRepeatableFlag(rawArgs, "-i", "--image");

    // Map citty's parsed args to the CLIOptions shape
    const rawOpts: Record<string, unknown> = {
      model: args.model,
      system: args.system,
      role: args.role,
      file: files,
      image: images,
      pageRange: args.pageRange,
      sheet: args.sheet,
      cells: args.cells,
      timeRange: args.timeRange,
      fps: args.fps,
      resolution: args.resolution,
      layers: args.layers,
      json: args.json,
      raw: args.raw,
      schema: args.schema,
      format: args.format,
      stream: args.stream,
      cache: args.cache,
      markdown: args.markdown,
      cost: args.cost,
      stats: args.stats,
      chat: args.chat,
      temperature: parseNumber(args.temperature),
      maxOutputTokens: parseNumber(args.maxOutputTokens),
      config: args.config,
      envFile: args.envFile,
      session: args.session,
      providers: args.providers,
      roles: args.roles,
      template: args.template,
      templates: args.templates,
      completions: args.completions,
      retries: parseNumber(args.retries),
      tools: args.tools,
      mcp: args.mcp,
      agent: args.agent,
      agentTools: args.agentTools,
      agentSteps: parseNumber(args.agentSteps),
      budget: parseNumber(args.budget),
      chain: args.chain,
      verbose: args.verbose,
      plugins: args.plugins,
      diff: args.diff,
      updateCheck: args.updateCheck,
    };

    await runAction(promptArgs, rawOpts);
  },
});

// Only run CLI when executed directly (Bun), not when imported
if (import.meta.main) {
  handleOutputErrors();

  globalThis.AI_SDK_LOG_WARNINGS = ({ provider, model, warnings }) => {
    for (const warning of warnings) {
      const detail =
        warning.type === "other"
          ? warning.message
          : (warning.details ?? `${warning.type}: ${warning.feature}`);
      console.warn(`AI SDK warning (${provider}/${model}): ${detail}`);
    }
  };

  // When stdin is a TTY (e.g. `ai-pipe "say hello"` without piping),
  // Bun keeps the process alive because the TTY stream holds an active
  // ref on the event loop. This prevents `process.exit()` from terminating
  // the process when called from within citty's async `runMain` handler.
  // Monkey-patching process.exit to destroy stdin first ensures clean exit.
  const originalExit = process.exit.bind(process);
  process.exit = ((code?: number) => {
    if (process.stdin.isTTY) {
      process.stdin.destroy();
    }
    originalExit(code);
  }) as typeof process.exit;

  // Intercept subcommand --help before citty processes it, since citty
  // treats --help globally and shows the main help instead of routing to
  // the subcommand handler.
  const argv = process.argv.slice(2);
  // citty only recognizes --version, because it reserves -v for its own alias.
  if (argv.length === 1 && argv[0] === "-V") {
    console.log(pkg.version);
    process.exit(0);
  }
  if (
    argv[0] === "session" &&
    (argv.includes("--help") || argv.includes("-h"))
  ) {
    handleSessionCommand(["--help"]);
    // handleSessionCommand calls process.exit(0)
  }
  if (
    argv[0] === "config" &&
    (argv.includes("--help") || argv.includes("-h"))
  ) {
    await handleConfigCommand(["--help"]);
    process.exit(0);
  }

  runMain(mainCommand, {
    showUsage: async (cmd, parent) => {
      const usage = await renderUsage(cmd, parent);
      const maxName = Math.max(
        ...CLI_SUBCOMMANDS.map((subcommand) => subcommand.usageName.length),
      );
      const lines = CLI_SUBCOMMANDS.map(
        (subcommand) =>
          `  \x1b[36m${subcommand.usageName.padEnd(maxName)}\x1b[0m  ${subcommand.description}`,
      ).join("\n");
      console.log(
        `${usage}\n\n\x1b[1m\x1b[4mCOMMANDS\x1b[0m\n\n${lines}\n\n  Use \x1b[36m${APP.name} <command> --help\x1b[0m for more information about a command.\n`,
      );
    },
  });
}
