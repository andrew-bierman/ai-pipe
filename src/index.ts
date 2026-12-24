#!/usr/bin/env bun
import { join } from "node:path";
import type { ModelMessage, ToolSet } from "ai";
import { defineCommand, renderUsage, runMain, showUsage } from "citty";
import { z } from "zod";

import pkg from "../package.json";
import { writeFileAtomic } from "./atomic-write.ts";
import { buildCacheKey } from "./cache.ts";
import { executeChain, loadChainConfig } from "./chain.ts";
import { startChat } from "./chat.ts";
import { CLI_ARGS, CLI_SUBCOMMANDS } from "./cli-meta.ts";
import { generateCompletions } from "./completions.ts";
import {
  type Config,
  DEFAULT_CONFIG_DIR,
  getGenerationSettings,
  getProviderDefaults,
  listRoles,
  loadRole,
  resolveAlias,
} from "./config.ts";
import { handleConfigCommand } from "./config-commands.ts";
import { APP } from "./constants.ts";
import { parseModelString } from "./cost.ts";
import {
  type DiffOptions,
  formatDiffJson,
  formatDiffResults,
  runDiff,
} from "./diff.ts";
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
import { detectLocalModels, listModels } from "./models.ts";
import {
  type CLIOptions,
  CLIOptionsSchema,
  loadCliConfig,
  parseRepeatableFlag,
  resolveOptions,
  resolveSamplingOptions,
} from "./options.ts";
import { PluginManager } from "./plugins.ts";
import {
  getModelCacheScope,
  getProviderApiKeyEnvVars,
  getProviderConfigEnvVar,
  getProviderEndpoint,
  PROVIDER_ENV_VAR_ALTERNATIVES,
  PROVIDER_ENV_VARS,
  PROVIDER_OPTIONAL_ENV_VARS,
  ProviderIdSchema,
  printProviders,
  resolveModel,
} from "./provider.ts";
import {
  deleteSession,
  exportSessionJson,
  exportSessionMarkdown,
  importSession,
  listSessions,
} from "./session.ts";
import { printResponseStats } from "./stats.ts";
import {
  loadStructuredOutput,
  type StructuredOutput,
} from "./structured-output.ts";
import { applyTemplate, listTemplates, loadTemplate } from "./templates.ts";
import { buildStaticTools, loadToolsConfig } from "./tools.ts";
import { checkForUpdates } from "./update.ts";

// Session name sanitization: only allow alphanumeric, hyphens, underscores
const SESSION_NAME_REGEX = /^[A-Za-z0-9_-]+$/;

/**
 * Sanitize a session name by replacing invalid characters with underscores.
 *
 * Only alphanumeric characters, hyphens, and underscores are preserved.
 * All other characters are replaced with "_" to prevent directory traversal
 * and filesystem issues.
 *
 * @param session - The raw session name to sanitize.
 * @returns A sanitized session name safe for use as a filename.
 */
export function sanitizeSessionName(session: string): string {
  return session.replace(/[^A-Za-z0-9_-]/g, "_");
}

/**
 * Check whether a session name contains only valid characters.
 *
 * Valid characters: A-Z, a-z, 0-9, hyphens, and underscores.
 *
 * @param session - The session name to validate.
 * @returns `true` if the session name is valid, `false` otherwise.
 */
export function isValidSessionName(session: string): boolean {
  return SESSION_NAME_REGEX.test(session);
}

/** Zod schema for one multimodal content part in conversation history. */
export const HistoryContentPartSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("text"), text: z.string() }),
  z.object({
    type: z.literal("image"),
    image: z.string(),
    mediaType: z.string().optional(),
  }),
]);

/** Zod schema for a single conversation history message. */
export const HistoryMessageSchema = z.object({
  role: z.enum(["user", "assistant", "system"]),
  content: z.union([z.string(), z.array(HistoryContentPartSchema)]),
});

/** A single message in the conversation history. */
export type HistoryMessage = z.infer<typeof HistoryMessageSchema>;

/** Zod schema for validating a full conversation history (array of messages). */
export const HistorySchema = z.array(HistoryMessageSchema);

export {
  type AnySource,
  type BuildPromptOptions,
  buildJsonOutput,
  buildPrompt,
  type CLIOptions,
  CLIOptionsSchema,
  extractSources,
  formatSourcesText,
  type JsonOutput,
  JsonOutputSchema,
  loadAsDataUrl,
  readFiles,
  readImages,
  resolveOptions,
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
      process.stdout.write(output);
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
      content = await file.text();
    } else if (!process.stdin.isTTY) {
      content = await readStdin();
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

  // Unknown or missing subcommand — print usage
  console.log(`Usage: ai-pipe session <command>

Commands:
  list                     List all saved sessions
  export <name> [--format] Export a session (json or md, default: json)
  import <name> [file]     Import a session from file or stdin
  import <name> [file] --force  Overwrite an existing session
  delete <name>            Delete a session`);
}

const HOME_DIR = Bun.env.HOME ?? Bun.env.USERPROFILE ?? "";
if (!HOME_DIR) {
  console.warn(
    "Warning: Neither HOME nor USERPROFILE environment variable is set. History paths may not resolve correctly.",
  );
}
const HISTORY_DIR = join(HOME_DIR, ".ai-pipe", "history");

function getHistoryPath(session: string): string {
  return join(HISTORY_DIR, `${session}.json`);
}

/**
 * Load conversation history for a named session from disk.
 *
 * History is stored as JSON in `~/.ai-pipe/history/<session>.json`.
 * Returns an empty array if the file does not exist. Throws when the file
 * exists but cannot be read, contains invalid JSON, or fails Zod validation,
 * so callers never silently overwrite a corrupt session history.
 *
 * @param session - The sanitized session name.
 * @returns An array of conversation messages, or an empty array for a new session.
 */
export async function loadHistory(session: string): Promise<ModelMessage[]> {
  const path = getHistoryPath(session);
  const file = Bun.file(path);
  if (!(await file.exists())) {
    return [];
  }
  let content: string;
  try {
    content = await file.text();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`Could not read session history file ${path}: ${message}`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(content);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Invalid session history file ${path}: JSON syntax error: ${message}`,
    );
  }
  const result = HistorySchema.safeParse(raw);
  if (!result.success) {
    const details = result.error.issues
      .map((issue) => {
        const field = issue.path.length > 0 ? issue.path.join(".") : "(root)";
        return `${field}: ${issue.message}`;
      })
      .join("; ");
    throw new Error(`Invalid session history file ${path}: ${details}`);
  }
  return result.data as ModelMessage[];
}

/**
 * Save conversation history for a named session to disk.
 *
 * Creates the history directory (`~/.ai-pipe/history/`) if it does not exist.
 * The session file is written as pretty-printed JSON.
 *
 * @param session - The sanitized session name.
 * @param messages - The full conversation history to persist.
 */
export async function saveHistory(
  session: string,
  messages: ModelMessage[],
): Promise<void> {
  const path = getHistoryPath(session);
  await writeFileAtomic(path, JSON.stringify(messages, null, 2));
}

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
    if (env[varName]) return "set via environment";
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
    const requiredGroups = PROVIDER_ENV_VARS[builtIn.data].map((v) =>
      alternatives?.includes(v) ? alternatives : [v],
    );
    const optional = PROVIDER_OPTIONAL_ENV_VARS[builtIn.data] ?? [];
    const getGroupStatus = (group: readonly string[]): string => {
      if (group.some((v) => apiKeyEnvVars.has(v)))
        return "set via apiKeys.json";
      if (group.some((v) => env[v])) return "set via environment";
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

  if (opts.image?.length && (opts.chat || opts.chain || opts.diff)) {
    const modes = [
      opts.chat ? "--chat" : null,
      opts.chain ? "--chain" : null,
      opts.diff ? "--diff" : null,
    ].filter((mode): mode is string => mode !== null);
    console.error(
      `Error: --image (-i) is not supported with ${modes.join(", ")}.`,
    );
    process.exit(1);
  }

  // Handle info flags first
  if (opts.providers) {
    const config = await loadCliConfig(opts.config);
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
    const roles = await listRoles();
    const rolesDir = `~/${APP.configDirName}/roles/`;
    if (roles.length === 0) {
      console.log(`No roles found. Create role files in ${rolesDir}`);
      console.log(`Example: ${rolesDir}reviewer.txt`);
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
    const templates = await listTemplates();
    const templatesDir = `~/${APP.configDirName}/templates/`;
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
      opts.format ||
      opts.markdown
    ) {
      console.error(
        "Error: --schema is for single prompts and cannot be combined with --chat, --diff, --chain, --json, --format, or --markdown.",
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

  const configDir = opts.config ?? DEFAULT_CONFIG_DIR;
  const config = await loadCliConfig(opts.config);

  // Inject config API keys into process.env (env vars take precedence)
  const apiKeyEnvVars = new Set<string>();
  if (config.apiKeys) {
    for (const [provider, key] of Object.entries(config.apiKeys)) {
      const providerId = ProviderIdSchema.safeParse(provider);
      if (!providerId.success) continue;
      const keyVar = getProviderConfigEnvVar(providerId.data);
      const acceptedEnvVars = getProviderApiKeyEnvVars(providerId.data);
      if (
        keyVar &&
        !acceptedEnvVars.some((envVar) => Boolean(process.env[envVar]))
      ) {
        process.env[keyVar] = key;
        apiKeyEnvVars.add(keyVar);
      }
    }
  }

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
  const stdinContent = hasStdin ? await readStdin() : null;

  let fileContent: string | null = null;
  try {
    fileContent = opts.file?.length ? await readFiles(opts.file) : null;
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

  let prompt = buildPrompt({ prompt: argPrompt, fileContent, stdinContent });

  // Apply template if --template is set
  if (opts.template) {
    const templateContent = await loadTemplate(opts.template);
    if (templateContent) {
      prompt = applyTemplate(templateContent, { input: prompt });
    } else {
      const templateFilename = opts.template.endsWith(".md")
        ? opts.template
        : `${opts.template}.md`;
      console.error(
        `Error: Template "${opts.template}" not found. Create it at ~/${APP.configDirName}/templates/${templateFilename} or run "ai-pipe --templates" to see available templates.`,
      );
      process.exit(1);
    }
  }

  if (!opts.chat && !opts.diff && !prompt && images.length === 0) {
    await showUsage(mainCommand);
    process.exit(0);
  }

  // Handle --diff: compare multiple models for the same prompt
  if (opts.diff) {
    const models = opts.diff
      .split(",")
      .map((m) => m.trim())
      .filter(Boolean)
      .map((m) => resolveAlias(config, m));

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

    // Resolve system prompt from role or --system flag
    let diffSystem = opts.system;
    if (opts.role && opts.system === undefined) {
      const roleContent = await loadRole(opts.role);
      if (roleContent) {
        diffSystem = roleContent;
      }
    }

    const diffOptions: DiffOptions = {
      models,
      customProviders: config.customProviders,
      generationForModel: (id) =>
        getGenerationSettings(config, id, opts.retries),
      prompt,
      system: diffSystem,
      temperature: opts.temperature,
      maxOutputTokens: opts.maxOutputTokens,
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
      const results = await runDiff(diffOptions);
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
      if (opts.json) {
        process.stdout.write(`${formatDiffJson(results)}\n`);
      } else {
        process.stdout.write(`${formatDiffResults(results)}\n`);
      }
    } catch (err: unknown) {
      console.error(`Error: ${formatError(err)}`);
      process.exit(1);
    }
    return;
  }

  const { modelString, system, temperature, maxOutputTokens, markdown } =
    resolveOptions(opts, config);

  // Resolve system prompt from role, CLI --system, or config
  // CLI --system takes precedence over role
  let systemPrompt = system;
  if (opts.role && opts.system === undefined) {
    const roleContent = await loadRole(opts.role);
    if (roleContent) {
      systemPrompt = roleContent;
    } else {
      const roleFilename = opts.role.endsWith(".md")
        ? opts.role
        : `${opts.role}.md`;
      console.error(
        `Error: Role "${opts.role}" not found. Create it at ~/${APP.configDirName}/roles/${roleFilename} or run "ai-pipe --roles" to see available roles.`,
      );
      process.exit(1);
    }
  }

  // Validate chain config file exists before resolving model (which checks API keys)
  if (opts.chain) {
    const chainFile = Bun.file(opts.chain);
    if (!(await chainFile.exists())) {
      console.error(`Error: Chain config not found: ${opts.chain}`);
      process.exit(1);
    }
  }

  let model: ReturnType<typeof resolveModel>;
  try {
    model = resolveModel(modelString, config.customProviders);
  } catch (err: unknown) {
    console.error(`Error: ${formatError(err, modelString)}`);
    process.exit(1);
  }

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

  // If --chat is set, enter interactive chat mode instead of one-shot execution
  if (opts.chat) {
    let catalog:
      | { provider: string; expiresAt: number; models: Promise<string[]> }
      | undefined;
    await startChat({
      model,
      modelString,
      generationForModel: (id) => ({
        ...getGenerationSettings(config, id, opts.retries),
        ...resolveSamplingOptions(
          opts,
          config,
          getProviderDefaults(config, parseModelString(id).provider),
        ),
      }),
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
        return [...new Set([...aliases, ...models])]
          .filter((id) => id.toLowerCase().includes(query.toLowerCase()))
          .slice(0, 60);
      },
      resolveChatModel: (id) => {
        const selected = resolveAlias(config, id);
        return {
          model: resolveModel(selected, config.customProviders),
          modelString: selected,
        };
      },
      system: systemPrompt,
      markdown:
        opts.markdown ?? Boolean(process.stdin.isTTY && process.stdout.isTTY),
      showCost: opts.cost,
      showStats: opts.stats,
      budget: opts.budget,
    });
    return;
  }

  // If --chain is set, execute chain mode (non-streaming, sequential LLM calls)
  if (opts.chain) {
    try {
      const steps = await loadChainConfig(opts.chain);
      const result = await executeChain({
        steps,
        initialInput: prompt,
        defaultModel: model,
        defaultModelString: modelString,
        config,
        maxRetries: opts.retries,
        temperature,
        maxOutputTokens,
        verbose: opts.verbose,
        showStats: opts.stats,
      });

      if (opts.format) {
        const outputData: JsonOutput = {
          text: result,
          model: modelString,
          usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
          finishReason: "stop",
        };
        const output = formatOutput(outputData, opts.format);
        process.stdout.write(`${output}\n`);
      } else if (opts.json) {
        const output: JsonOutput = {
          text: result,
          model: modelString,
          usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
          finishReason: "stop",
        };
        process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
      } else {
        const output = markdown ? renderMarkdown(result) : `${result}\n`;
        process.stdout.write(output);
      }
    } catch (err: unknown) {
      console.error(`Error: ${formatError(err)}`);
      process.exit(1);
    }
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

  let mcpManager: MCPManager | undefined;
  let pluginManager: PluginManager | undefined;
  try {
    const selectedNames = opts.agent ? new Set(allowedTools) : undefined;
    let mcpTools: ToolSet = {};
    if (opts.mcp) {
      try {
        const mcpConfig = await loadMCPConfig(opts.mcp);
        mcpManager = new MCPManager();
        const discoverySignal = selectedNames
          ? AbortSignal.timeout(15_000)
          : undefined;
        await mcpManager.connect(mcpConfig, discoverySignal);
        mcpTools = await mcpManager.getTools(selectedNames, discoverySignal);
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
    const sessionName = opts.session ? sanitizeSessionName(opts.session) : null;
    const messages: ModelMessage[] = sessionName
      ? await loadHistory(sessionName)
      : [];

    if (sessionName) {
      if (systemPrompt && messages.length === 0) {
        messages.unshift({ role: "system", content: systemPrompt });
      }
      messages.push({ role: "user", content: prompt });
    }

    const generation = getGenerationSettings(config, modelString, opts.retries);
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
      session: sessionName
        ? { name: sessionName, messages, saveHistory }
        : undefined,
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
  } catch (err: unknown) {
    console.error(`Error: ${formatError(err, modelString)}`);
    process.exitCode = 1;
    return;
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

    // Detect subcommands before normal flag processing
    const firstArg = promptArgs[0];
    if (firstArg === "init") {
      await runInit();
      return;
    }
    if (firstArg === "config") {
      await handleConfigCommand(promptArgs.slice(1));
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
        console.error(`Error: ${formatError(err)}`);
        process.exit(1);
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
      temperature:
        args.temperature !== undefined
          ? Number.parseFloat(args.temperature)
          : undefined,
      maxOutputTokens:
        args.maxOutputTokens !== undefined
          ? Number.parseInt(args.maxOutputTokens, 10)
          : undefined,
      config: args.config,
      session: args.session,
      providers: args.providers,
      roles: args.roles,
      template: args.template,
      templates: args.templates,
      completions: args.completions,
      retries:
        args.retries !== undefined
          ? Number.parseInt(args.retries, 10)
          : undefined,
      tools: args.tools,
      mcp: args.mcp,
      agent: args.agent,
      agentTools: args.agentTools,
      agentSteps:
        args.agentSteps === undefined ? undefined : Number(args.agentSteps),
      budget:
        args.budget !== undefined ? Number.parseFloat(args.budget) : undefined,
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
  if (
    argv[0] === "session" &&
    (argv.includes("--help") || argv.includes("-h"))
  ) {
    handleSessionCommand(["--help"]);
    // handleSessionCommand calls process.exit(0)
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
