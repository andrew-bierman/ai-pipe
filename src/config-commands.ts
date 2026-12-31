import { chmodSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";

import { z } from "zod";

import { writeFileAtomic } from "./atomic-write.ts";
import { ConfigSchema, parseJsonText, validateConfigData } from "./config.ts";
import { APP } from "./constants.ts";
import { withDirectoryLock } from "./directory-lock.ts";
import { CliError } from "./errors.ts";
import {
  acceptsConfigApiKey,
  getProviderApiKeyEnvVars,
  PROVIDER_ENV_VARS,
  PROVIDER_OPTIONAL_ENV_VARS,
  SUPPORTED_PROVIDERS,
} from "./provider.ts";

const HOME_DIR = Bun.env.HOME ?? Bun.env.USERPROFILE ?? "";
const CONFIG_DIR = join(HOME_DIR, APP.configDirName);

/**
 * Known API key provider IDs. When `configSet` receives one of these
 * as a key (e.g., "openai", "anthropic"), the value is written to
 * `apiKeys.json` rather than `config.json`.
 */
const API_KEY_PROVIDERS = new Set<string>(SUPPORTED_PROVIDERS);

/**
 * Read a JSON file and return its parsed contents, or an empty object
 * if the file does not exist. Throws when the file exists but cannot be
 * parsed, so callers never overwrite a corrupt configuration file.
 */
async function readJsonFile(path: string): Promise<Record<string, unknown>> {
  const file = Bun.file(path);
  if (!(await file.exists())) return {};
  let content: string;
  try {
    content = await file.text();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new CliError(`Could not read config file ${path}: ${message}`, {
      code: "config",
    });
  }
  let parsed: unknown;
  try {
    parsed = parseJsonText(path, content);
  } catch (err) {
    throw new CliError(err instanceof Error ? err.message : String(err), {
      code: "config",
      cause: err,
    });
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new CliError(`Invalid config file ${path}: expected a JSON object`, {
      code: "config",
    });
  }
  return parsed as Record<string, unknown>;
}

/**
 * Ensure the default config directory exists with restricted permissions.
 *
 * A directory chosen with --config belongs to the user, so its permissions
 * are left alone. Missing directories are created owner-only on write.
 */
function ensureConfigDir(configDir: string): void {
  if (configDir !== CONFIG_DIR) return;
  if (!HOME_DIR) {
    throw new CliError("HOME or USERPROFILE environment variable is not set.", {
      code: "config",
      hint: "Set HOME (or USERPROFILE on Windows) before running ai-pipe.",
    });
  }
  mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
  // Ensure permissions even if directory already existed
  try {
    chmodSync(CONFIG_DIR, 0o700);
  } catch {
    // Best effort — may fail on some platforms
  }
}

/**
 * Read a JSON file, change it and write it back. Locked, because two commands
 * that both read the old file would otherwise drop one of the changes.
 */
async function updateJsonFile(
  path: string,
  change: (data: Record<string, unknown>) => void,
): Promise<void> {
  const dir = dirname(path);
  ensureConfigDir(dir);
  await withDirectoryLock(dir, "config directory", async () => {
    const data = await readJsonFile(path);
    change(data);
    await writeJsonFile(path, data);
  });
}

/** Write an object to an owner-only JSON file in the config directory. */
async function writeJsonFile(
  path: string,
  data: Record<string, unknown>,
): Promise<void> {
  ensureConfigDir(dirname(path));
  await writeFileAtomic(path, `${JSON.stringify(data, null, 2)}\n`);
}

/**
 * Split a dot-notation key. A backslash keeps a dot literal, so
 * `aliases.gpt-4\.1` addresses the alias "gpt-4.1".
 */
function parseKeyPath(keyPath: string): string[] {
  const keys = keyPath
    .split(/(?<!\\)\./)
    .map((part) => part.replaceAll("\\.", "."));
  if (keys.includes("")) {
    throw new Error(`Invalid config key "${keyPath}": empty path segment.`);
  }
  const unsafe = keys.find((key) =>
    ["__proto__", "constructor", "prototype"].includes(key),
  );
  if (unsafe) {
    throw new Error(
      `Invalid config key "${keyPath}": "${unsafe}" is reserved.`,
    );
  }
  return keys;
}

/** Find the ConfigSchema node at a key path, rejecting unknown settings. */
function findSettingSchema(keyPath: string, keys: string[]): z.core.$ZodType {
  let schema: z.core.$ZodType = ConfigSchema;
  for (const key of keys) {
    schema = unwrapOptional(schema);
    if (schema instanceof z.ZodUnion) {
      schema =
        schema.options.find((option) => option instanceof z.ZodObject) ??
        schema;
    }
    if (schema instanceof z.ZodObject) {
      const next: z.core.$ZodType | undefined = Object.hasOwn(schema.shape, key)
        ? schema.shape[key]
        : undefined;
      if (!next) {
        throw new Error(
          `Unknown config key "${keyPath}". Expected one of these in place of "${key}": ${Object.keys(schema.shape).join(", ")}. Use "\\." for a literal dot in a name.`,
        );
      }
      schema = next;
    } else if (schema instanceof z.ZodRecord) {
      schema = schema.valueType;
    } else if (!(schema instanceof z.ZodLazy)) {
      // z.json() is lazy and accepts any nesting; other leaves have no children.
      throw new Error(
        `Unknown config key "${keyPath}": "${key}" is not a setting. Use "\\." for a literal dot in a name.`,
      );
    }
  }
  return unwrapOptional(schema);
}

function unwrapOptional(schema: z.core.$ZodType): z.core.$ZodType {
  return schema instanceof z.ZodOptional ? schema.unwrap() : schema;
}

/**
 * Set a value at a key path, creating missing parent objects.
 */
function setNestedValue(
  obj: Record<string, unknown>,
  keys: string[],
  value: unknown,
): void {
  let current = obj;
  for (const key of keys.slice(0, -1)) {
    const child = current[key];
    if (typeof child !== "object" || child === null || Array.isArray(child)) {
      current[key] = {};
    }
    current = current[key] as Record<string, unknown>;
  }
  current[keys.at(-1) as string] = value;
}

/**
 * Convert a command-line value for the setting it is assigned to. String
 * settings keep the text as typed; others are read as JSON when possible.
 */
function coerceValue(schema: z.core.$ZodType, raw: string): unknown {
  if (schema instanceof z.ZodString) return raw;
  try {
    return JSON.parse(raw);
  } catch {
    // JSON has no ".5" or "+1"; accept them for numbers.
    const number = Number(raw);
    return raw.trim() && Number.isFinite(number) ? number : raw;
  }
}

/**
 * Set a configuration value.
 *
 * - If the key matches a known provider ID (e.g., "openai"), the value
 *   is treated as an API key and written to `apiKeys.json`.
 * - Otherwise the key/value is written to `config.json`, supporting
 *   dot-notation for nested keys. The resulting file is validated first, so
 *   an unknown key or invalid value leaves it unchanged.
 *
 * @param key - The config key (e.g., "model", "temperature", "providers.anthropic.temperature", or a provider ID for API keys).
 * @param value - The string value to set.
 * @param configDir - Config directory. Defaults to `~/.ai-pipe/`.
 */
export async function configSet(
  key: string,
  value: string,
  configDir: string = CONFIG_DIR,
): Promise<void> {
  // If the key is a known provider, treat the value as an API key
  if (API_KEY_PROVIDERS.has(key)) {
    if (!acceptsConfigApiKey(key)) {
      throw new Error(
        `"${key}" does not use a single API key. Set its credentials with environment variables instead; run "ai-pipe --providers" to see which ones.`,
      );
    }
    const apiKeysPath = getApiKeysPath(configDir);
    await updateJsonFile(apiKeysPath, (apiKeys) => {
      apiKeys[key] = value;
    });
    console.log(`API key for "${key}" saved to ${apiKeysPath}`);
    return;
  }

  const keys = parseKeyPath(key);
  const coerced = coerceValue(findSettingSchema(key, keys), value);
  const configFilePath = getConfigPath(configDir);
  await updateJsonFile(configFilePath, (config) => {
    setNestedValue(config, keys, coerced);
    const result = ConfigSchema.safeParse(config);
    if (result.success) return;
    const details = result.error.issues
      .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
      .join("; ");
    throw new Error(
      `Cannot set "${key}" to ${JSON.stringify(coerced)}; ${configFilePath} was not changed. ${details}`,
    );
  });
  console.log(`Set "${key}" = ${JSON.stringify(coerced)} in ${configFilePath}`);
}

/**
 * Mask a string, showing only the last 4 characters.
 *
 * Example: "sk-ant-abc123xyz789" -> "sk-...x789"
 */
export function maskApiKey(key: string): string {
  if (key.length <= 8) return "****";
  return `${key.slice(0, 3)}...${key.slice(-4)}`;
}

/**
 * Pretty-print the current configuration.
 *
 * Reads both `config.json` and `apiKeys.json`, masks API key values,
 * and prints a clean, readable output with aligned columns.
 */
export async function configShow(
  configDir: string = CONFIG_DIR,
): Promise<void> {
  const configPath = getConfigPath(configDir);
  const config = validateConfigData(configPath, await readJsonFile(configPath));
  const apiKeys = await readJsonFile(getApiKeysPath(configDir));

  console.log(`\n  ai-pipe configuration\n`);
  console.log(`  Config directory: ${configDir}`);
  console.log("");

  // Separate aliases from other settings to display in their own section
  const { aliases: configAliases, ...configWithoutAliases } = config as Record<
    string,
    unknown
  > & { aliases?: Record<string, unknown> };

  // Show config.json values (excluding aliases)
  const configEntries = flattenObject(
    configWithoutAliases as Record<string, unknown>,
  );
  if (configEntries.length > 0) {
    console.log("  Settings (config.json):");
    const maxKeyLen = Math.max(...configEntries.map(([k]) => k.length));
    for (const [k, v] of configEntries) {
      console.log(`    ${k.padEnd(maxKeyLen)}  ${formatValue(v)}`);
    }
  } else {
    console.log("  Settings (config.json): (empty)");
  }

  // Show aliases in their own section
  if (
    configAliases &&
    typeof configAliases === "object" &&
    Object.keys(configAliases).length > 0
  ) {
    console.log("");
    console.log("  Model Aliases:");
    const aliasEntries = Object.entries(configAliases);
    const maxAliasLen = Math.max(...aliasEntries.map(([k]) => k.length));
    for (const [alias, target] of aliasEntries) {
      console.log(`    ${alias.padEnd(maxAliasLen)}  -> ${String(target)}`);
    }
  }

  console.log("");

  // Show API keys (masked)
  const apiKeyEntries = Object.entries(apiKeys);
  if (apiKeyEntries.length > 0) {
    console.log("  API Keys (apiKeys.json):");
    const maxKeyLen = Math.max(...apiKeyEntries.map(([k]) => k.length));
    for (const [provider, key] of apiKeyEntries) {
      const masked = maskApiKey(String(key));
      console.log(`    ${provider.padEnd(maxKeyLen)}  ${masked}`);
    }
  } else {
    console.log("  API Keys (apiKeys.json): (none configured)");
  }

  // Show environment variable status
  console.log("");
  console.log("  Environment Variables:");
  let anyEnvSet = false;
  for (const provider of SUPPORTED_PROVIDERS) {
    const required = PROVIDER_ENV_VARS[provider];
    const optional = PROVIDER_OPTIONAL_ENV_VARS[provider] ?? [];
    const accepted = getProviderApiKeyEnvVars(provider);
    // A key can be set under any of its accepted names, such as AZURE_API_KEY.
    const inUse = required.map((variable) =>
      (accepted.includes(variable) ? accepted : [variable]).find(
        (name) => !!process.env[name]?.trim(),
      ),
    );
    const envVars = [
      ...(inUse.every((name) => name !== undefined) ? inUse : []),
      ...optional.filter((variable) => !!process.env[variable]?.trim()),
    ];
    if (envVars.length > 0) {
      anyEnvSet = true;
      console.log(`    ${provider}: ${envVars.join(", ")} (set)`);
    }
  }
  if (!anyEnvSet) {
    console.log("    (no provider env vars detected)");
  }

  console.log("");
}

/**
 * Flatten an object into dot-notation key-value pairs.
 */
function flattenObject(
  obj: Record<string, unknown>,
  prefix = "",
): [string, unknown][] {
  const result: [string, unknown][] = [];
  for (const [key, value] of Object.entries(obj)) {
    const fullKey = prefix ? `${prefix}.${key}` : key;
    if (typeof value === "object" && value !== null && !Array.isArray(value)) {
      result.push(...flattenObject(value as Record<string, unknown>, fullKey));
    } else {
      result.push([fullKey, value]);
    }
  }
  return result;
}

/**
 * Format a value for display.
 */
function formatValue(value: unknown): string {
  if (typeof value === "string") return value;
  return JSON.stringify(value);
}

/**
 * Reset config.json to an empty object.
 *
 * @param skipConfirmation - If true, skip the confirmation prompt (for testing).
 * @param configDir - Config directory. Defaults to `~/.ai-pipe/`.
 */
export async function configReset(
  skipConfirmation = false,
  configDir: string = CONFIG_DIR,
): Promise<void> {
  const configFilePath = getConfigPath(configDir);
  // Refuse to overwrite an existing config.json that cannot be parsed.
  await readJsonFile(configFilePath);

  if (!skipConfirmation) {
    process.stdout.write(
      "This will reset config.json to defaults. API keys will not be affected.\nContinue? (y/N) ",
    );
    const reader = Bun.stdin.stream().getReader();
    const { value } = await reader.read();
    reader.releaseLock();
    const answer = value
      ? Buffer.from(value).toString("utf-8").trim().toLowerCase()
      : "";
    if (answer !== "y" && answer !== "yes") {
      console.log("Reset cancelled.");
      return;
    }
  }

  await updateJsonFile(configFilePath, (config) => {
    for (const key of Object.keys(config)) delete config[key];
  });
  console.log(`Config reset. ${configFilePath} is now empty.`);
}

/**
 * Print the path to the config directory.
 */
export function configPath(configDir: string = CONFIG_DIR): void {
  console.log(configDir);
}

/**
 * Get the config directory path (for use in other modules).
 */
export function getConfigDir(): string {
  return CONFIG_DIR;
}

/**
 * Get the config file path (for use in other modules).
 */
export function getConfigPath(configDir: string = CONFIG_DIR): string {
  return join(configDir, APP.configFile);
}

/**
 * Get the API keys file path (for use in other modules).
 */
export function getApiKeysPath(configDir: string = CONFIG_DIR): string {
  return join(configDir, APP.apiKeysFile);
}

export const CONFIG_USAGE = `Usage: ai-pipe config <command>

Commands:
  set <key> <value>  Set a config value
  show               Show current config
  reset              Reset config to defaults
  path               Print config directory path

Examples:
  ai-pipe config set model anthropic/claude-sonnet-4-5
  ai-pipe config set temperature 0.7
  ai-pipe config set openai sk-your-api-key
  ai-pipe config show
  ai-pipe config path`;

const CONFIG_SET_USAGE = `Usage: ai-pipe config set <key> <value>

Examples:
  ai-pipe config set model anthropic/claude-sonnet-4-5
  ai-pipe config set temperature 0.7
  ai-pipe config set providers.anthropic.temperature 0.5
  ai-pipe config set openai sk-your-api-key`;

/**
 * Handle config subcommands from CLI args. Throws `CliError` for usage
 * errors instead of exiting, so the caller can funnel every failure
 * through one error boundary.
 *
 * @param args - The positional arguments after "config" (e.g., ["set", "model", "openai/gpt-4o"]).
 * @param configDir - Config directory from --config. Defaults to `~/.ai-pipe/`.
 */
export async function handleConfigCommand(
  args: string[],
  configDir: string = CONFIG_DIR,
): Promise<void> {
  const subcommand = args[0];

  if (subcommand === "--help" || subcommand === "-h") {
    console.log(CONFIG_USAGE);
    return;
  }

  switch (subcommand) {
    case "set": {
      const key = args[1];
      const value = args[2];
      if (!key || !value) {
        throw new CliError(CONFIG_SET_USAGE, {
          code: "usage",
          hint: 'Run "ai-pipe config --help" for all commands.',
        });
      }
      if (args.length > 3) {
        throw new CliError(
          `config set takes one value, but got ${args.length - 2}. Quote a value that contains spaces.`,
          { code: "usage" },
        );
      }
      await configSet(key, value, configDir);
      break;
    }
    case "show":
      await configShow(configDir);
      break;
    case "reset":
      await configReset(false, configDir);
      break;
    case "path":
      configPath(configDir);
      break;
    default:
      throw new CliError(CONFIG_USAGE, {
        code: "usage",
        hint: 'Run "ai-pipe config --help" for all commands.',
      });
  }
}
