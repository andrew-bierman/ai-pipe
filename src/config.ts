import { basename, join } from "node:path";

import { z } from "zod";

import { APP } from "./constants.ts";
import { GEMMA4_PRESETS } from "./models.ts";
import {
  acceptsConfigApiKey,
  CustomProvidersSchema,
  ProviderIdSchema,
  parseModel,
} from "./provider.ts";

/** Zod schema for the API keys file. Unknown provider keys are filtered by loadConfig. */
const ApiKeysSchema = z.record(z.string(), z.string());

const MillisecondsSchema = z.number().int().positive();
const GenerationSettingsSchema = z.strictObject({
  topP: z.number().min(0).max(1).optional(),
  topK: z.number().int().positive().optional(),
  presencePenalty: z.number().optional(),
  frequencyPenalty: z.number().optional(),
  stopSequences: z.array(z.string().min(1)).optional(),
  seed: z.number().int().optional(),
  maxRetries: z.number().int().nonnegative().optional(),
  timeout: z
    .union([
      MillisecondsSchema,
      z.strictObject({
        totalMs: MillisecondsSchema.optional(),
        stepMs: MillisecondsSchema.optional(),
        chunkMs: MillisecondsSchema.optional(),
      }),
    ])
    .optional(),
  providerOptions: z
    .record(z.string(), z.record(z.string(), z.json()))
    .optional(),
});

export type GenerationSettings = z.infer<typeof GenerationSettingsSchema>;

/**
 * Zod schema for per-provider config overrides.
 *
 * Each provider entry can override model, system prompt, temperature,
 * and maxOutputTokens. All fields are optional.
 */
export const ProviderConfigSchema = z.object({
  model: z.string().optional(),
  system: z.string().optional(),
  temperature: z
    .number()
    .min(APP.temperature.min)
    .max(APP.temperature.max)
    .optional(),
  maxOutputTokens: z.number().int().positive().optional(),
  generation: GenerationSettingsSchema.optional(),
});

/** Type for a single provider's config overrides. */
export type ProviderConfig = z.infer<typeof ProviderConfigSchema>;

/** Follow an alias to its final target. Throws if the aliases form a cycle. */
function followAlias(aliases: Record<string, string>, name: string): string {
  const visited = [name];
  let current = name;
  while (Object.hasOwn(aliases, current)) {
    const next = aliases[current] as string;
    if (next === current) break; // An identity alias is harmless
    if (visited.includes(next)) {
      throw new Error(
        `Model aliases form a cycle: ${[...visited, next].join(" -> ")}`,
      );
    }
    visited.push(next);
    current = next;
  }
  return current;
}

const AliasesSchema = z
  .record(z.string(), z.string())
  .superRefine((aliases, ctx) => {
    for (const name of Object.keys(aliases)) {
      try {
        followAlias(aliases, name);
      } catch (err: unknown) {
        ctx.addIssue({ code: "custom", message: (err as Error).message });
        return;
      }
    }
  });

/**
 * Zod schema for `config.json`.
 *
 * Validates model string, system prompt, temperature (within APP bounds),
 * and maxOutputTokens (positive integer). All fields are optional.
 * Supports an optional `providers` record for per-provider overrides.
 */
export const ConfigSchema = z.object({
  model: z.string().optional(),
  system: z.string().optional(),
  temperature: z
    .number()
    .min(APP.temperature.min)
    .max(APP.temperature.max)
    .optional(),
  maxOutputTokens: z.number().int().positive().optional(),
  generation: GenerationSettingsSchema.optional(),
  providers: z.record(z.string(), ProviderConfigSchema).optional(),
  customProviders: CustomProvidersSchema.optional(),
  aliases: AliasesSchema.optional(),
});

/**
 * Application configuration type.
 *
 * Extends the ConfigSchema fields with an optional `apiKeys` map that is
 * loaded from a separate `apiKeys.json` file for security isolation.
 */
export type Config = z.infer<typeof ConfigSchema> & {
  apiKeys?: Record<string, string>;
  aliases?: Record<string, string>;
};

/**
 * Get provider-specific config overrides merged with global config values.
 *
 * Looks up the `providers[providerId]` section from the config and returns
 * the provider-specific values. Fields not set in the provider section are
 * omitted (callers should fall through to global config values).
 *
 * @param config - The loaded application config.
 * @param providerId - The provider identifier (e.g., "anthropic", "openai").
 * @returns The provider-specific overrides, or an empty object if none exist.
 */
export function getProviderDefaults(
  config: Config,
  providerId: string,
): ProviderConfig {
  return config.providers?.[providerId] ?? {};
}

export function getGenerationSettings(
  config: Config,
  model: string,
  maxRetries?: number,
): GenerationSettings {
  const base = config.generation;
  const override = getProviderDefaults(
    config,
    parseModel(model).provider,
  ).generation;
  const providerOptions = Object.fromEntries(
    Object.entries({
      ...base?.providerOptions,
      ...override?.providerOptions,
    }).map(([namespace, values]) => [
      namespace,
      { ...base?.providerOptions?.[namespace], ...values },
    ]),
  );
  return {
    ...base,
    ...override,
    ...(Object.keys(providerOptions).length ? { providerOptions } : {}),
    ...(maxRetries === undefined ? {} : { maxRetries }),
  };
}

/**
 * Resolve a model alias or bare provider name to its full model string.
 *
 * Aliases may point to other aliases or to a built-in Gemma 4 preset, and win
 * over a preset of the same name. If the result is exactly the name of a
 * provider with `providers.<name>.model` configured, that model is used.
 * Anything else is returned unchanged.
 *
 * @param config - The loaded application config.
 * @param modelString - The model string (possibly an alias) to resolve.
 * @returns The resolved model string.
 * @throws If the aliases form a cycle.
 */
export function resolveAlias(config: Config, modelString: string): string {
  const target = followAlias(config.aliases ?? {}, modelString);
  const resolved = Object.hasOwn(GEMMA4_PRESETS, target)
    ? (GEMMA4_PRESETS[target] as string)
    : target;
  const providers = config.providers ?? {};
  const providerModel = Object.hasOwn(providers, resolved)
    ? providers[resolved]?.model
    : undefined;
  if (!providerModel) return resolved;
  return providerModel.startsWith(`${resolved}/`)
    ? providerModel
    : `${resolved}/${providerModel}`;
}

const HOME_DIR = Bun.env.HOME ?? Bun.env.USERPROFILE ?? "";
if (!HOME_DIR) {
  console.warn(
    "Warning: Neither HOME nor USERPROFILE environment variable is set. Config paths may not resolve correctly.",
  );
}
export const DEFAULT_CONFIG_DIR = join(HOME_DIR, APP.configDirName);

interface JsonSyntaxIssue {
  index: number;
  message: string;
}

class JsonSyntaxFailure extends Error {
  readonly index: number;

  constructor(index: number, message: string) {
    super(message);
    this.index = index;
  }
}

/**
 * Minimal JSON scanner used only to locate syntax errors when `JSON.parse`
 * fails. Bun's parse errors do not expose an error position, so this reports
 * the offset, line, and column of the first malformed token.
 */
class JsonSyntaxScanner {
  private index = 0;
  private readonly source: string;

  constructor(source: string) {
    this.source = source;
  }

  scan(): JsonSyntaxIssue | null {
    try {
      this.skipWhitespace();
      if (this.index >= this.source.length) {
        this.fail("Unexpected end of JSON input");
      }
      this.parseValue();
      this.skipWhitespace();
      if (this.index < this.source.length) {
        this.fail(`Unexpected token '${this.source[this.index]}'`);
      }
      return null;
    } catch (err: unknown) {
      if (err instanceof JsonSyntaxFailure) {
        return { index: err.index, message: err.message };
      }
      throw err;
    }
  }

  private fail(message: string, index = this.index): never {
    throw new JsonSyntaxFailure(index, message);
  }

  private skipWhitespace(): void {
    while (this.index < this.source.length) {
      const ch = this.source[this.index];
      if (ch !== " " && ch !== "\t" && ch !== "\n" && ch !== "\r") return;
      this.index++;
    }
  }

  private parseValue(): void {
    this.skipWhitespace();
    const ch = this.source[this.index];
    if (ch === undefined) this.fail("Unexpected end of JSON input");
    if (ch === "{") {
      this.parseObject();
      return;
    }
    if (ch === "[") {
      this.parseArray();
      return;
    }
    if (ch === '"') {
      this.parseString();
      return;
    }
    if (ch === "-" || (ch >= "0" && ch <= "9")) {
      this.parseNumber();
      return;
    }
    if (this.source.startsWith("true", this.index)) {
      this.index += 4;
      return;
    }
    if (this.source.startsWith("false", this.index)) {
      this.index += 5;
      return;
    }
    if (this.source.startsWith("null", this.index)) {
      this.index += 4;
      return;
    }
    this.fail(`Unexpected token '${ch}'`);
  }

  private parseObject(): void {
    this.index++;
    this.skipWhitespace();
    if (this.source[this.index] === "}") {
      this.index++;
      return;
    }
    while (true) {
      this.skipWhitespace();
      const ch = this.source[this.index];
      if (ch === undefined) {
        this.fail("Unexpected end of JSON input: unterminated object");
      }
      if (ch !== '"') {
        this.fail("Property name must be a string literal");
      }
      this.parseString();
      this.skipWhitespace();
      if (this.source[this.index] !== ":") {
        this.fail("Expected ':' after property name");
      }
      this.index++;
      this.parseValue();
      this.skipWhitespace();
      const next = this.source[this.index];
      if (next === undefined) {
        this.fail("Unexpected end of JSON input: unterminated object");
      }
      if (next === ",") {
        this.index++;
        continue;
      }
      if (next === "}") {
        this.index++;
        return;
      }
      this.fail("Expected ',' or '}' after property value");
    }
  }

  private parseArray(): void {
    this.index++;
    this.skipWhitespace();
    if (this.source[this.index] === "]") {
      this.index++;
      return;
    }
    while (true) {
      this.parseValue();
      this.skipWhitespace();
      const next = this.source[this.index];
      if (next === undefined) {
        this.fail("Unexpected end of JSON input: unterminated array");
      }
      if (next === ",") {
        this.index++;
        continue;
      }
      if (next === "]") {
        this.index++;
        return;
      }
      this.fail("Expected ',' or ']' after array element");
    }
  }

  private parseString(): void {
    this.index++;
    while (this.index < this.source.length) {
      const ch = this.source[this.index];
      if (ch === '"') {
        this.index++;
        return;
      }
      if (ch === "\\") {
        this.index++;
        const escaped = this.source[this.index];
        if (escaped === undefined) {
          this.fail("Unterminated string literal");
        }
        if (escaped === "u") {
          const hex = this.source.slice(this.index + 1, this.index + 5);
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) {
            this.fail("Invalid Unicode escape in string literal");
          }
          this.index += 5;
          continue;
        }
        if (!'"\\/bfnrt'.includes(escaped)) {
          this.fail(`Invalid escape sequence '\\${escaped}' in string literal`);
        }
        this.index++;
        continue;
      }
      if (ch !== undefined && ch.charCodeAt(0) < 0x20) {
        this.fail("Unescaped control character in string literal");
      }
      this.index++;
    }
    this.fail("Unterminated string literal", this.source.length);
  }

  private parseNumber(): void {
    const match = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(
      this.source.slice(this.index),
    );
    if (!match) this.fail("Invalid number");
    this.index += match[0].length;
  }
}

function formatJsonSyntaxError(
  path: string,
  source: string,
  issue: JsonSyntaxIssue,
): string {
  const index = Math.max(0, Math.min(issue.index, source.length));
  let line = 1;
  let column = 1;
  for (let i = 0; i < index; i++) {
    if (source[i] === "\n") {
      line++;
      column = 1;
    } else {
      column++;
    }
  }
  return `Invalid config file ${path}: JSON syntax error at position ${index + 1} (line ${line}, column ${column}): ${issue.message}`;
}

/**
 * Parse JSON text, reporting the file path and syntax position on failure.
 *
 * Shared by config readers so every malformed config file fails with the
 * same diagnostic, including the line and column of the first bad token.
 */
export function parseJsonText(path: string, text: string): unknown {
  try {
    return JSON.parse(text);
  } catch (err: unknown) {
    const scanned = new JsonSyntaxScanner(text).scan();
    if (scanned) {
      throw new Error(formatJsonSyntaxError(path, text, scanned));
    }
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Invalid config file ${path}: JSON syntax error: ${message}`,
    );
  }
}

/**
 * Validate parsed `config.json` data against ConfigSchema.
 *
 * @throws If any field is invalid; the error names the file path and every
 * invalid field.
 */
export function validateConfigData(path: string, data: unknown): Config {
  const parsed = ConfigSchema.safeParse(data);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => {
        const field = issue.path.length > 0 ? issue.path.join(".") : "(root)";
        return `${field}: ${issue.message}`;
      })
      .join("; ");
    throw new Error(`Invalid config file ${path}: ${details}`);
  }
  return parsed.data;
}

/**
 * Load application configuration from a directory.
 *
 * Reads `config.json` and `apiKeys.json` from the specified directory
 * (or the default `~/.ai-pipe/` directory).
 *
 * - A missing `config.json` returns an empty configuration.
 * - A present `config.json` with invalid JSON or an invalid schema throws an
 *   error naming the file path, the problem, and (for schema errors) each
 *   invalid field.
 * - A present `apiKeys.json` with invalid JSON or an invalid schema throws as
 *   well. Unknown provider keys, and entries for providers that need more than
 *   one credential, are skipped with a warning and only the valid keys are
 *   merged into the config.
 *
 * @param configDir - Optional path to the config directory. Defaults to `~/.ai-pipe/`.
 * @returns The merged configuration object.
 */
export async function loadConfig(configDir?: string): Promise<Config> {
  const dir = configDir ?? DEFAULT_CONFIG_DIR;
  const configPath = join(dir, APP.configFile);
  const apiKeysPath = join(dir, APP.apiKeysFile);

  const configFile = Bun.file(configPath);
  const apiKeysFile = Bun.file(apiKeysPath);
  const [configExists, apiKeysExists] = await Promise.all([
    configFile.exists(),
    apiKeysFile.exists(),
  ]);

  let configData: Config = {};
  if (configExists) {
    let configText: string;
    try {
      configText = await configFile.text();
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      throw new Error(`Could not read config file ${configPath}: ${message}`);
    }
    configData = validateConfigData(
      configPath,
      parseJsonText(configPath, configText),
    );
  }

  let keys: Record<string, string> | null = null;
  if (apiKeysExists) {
    let apiKeysText: string;
    try {
      apiKeysText = await apiKeysFile.text();
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      throw new Error(`Could not read config file ${apiKeysPath}: ${message}`);
    }
    const parsedKeys = ApiKeysSchema.safeParse(
      parseJsonText(apiKeysPath, apiKeysText),
    );
    if (!parsedKeys.success) {
      const details = parsedKeys.error.issues
        .map((issue) => {
          const field = issue.path.length > 0 ? issue.path.join(".") : "(root)";
          return `${field}: ${issue.message}`;
        })
        .join("; ");
      throw new Error(`Invalid config file ${apiKeysPath}: ${details}`);
    }

    const validKeys: Record<string, string> = {};
    const unknownKeys: string[] = [];
    const multiCredentialKeys: string[] = [];
    for (const [key, value] of Object.entries(parsedKeys.data)) {
      if (!ProviderIdSchema.safeParse(key).success) {
        unknownKeys.push(key);
      } else if (!acceptsConfigApiKey(key)) {
        multiCredentialKeys.push(key);
      } else {
        validKeys[key] = value;
      }
    }
    if (unknownKeys.length > 0) {
      const plural = unknownKeys.length === 1 ? "key" : "keys";
      console.warn(
        `Warning: Ignoring unknown provider ${plural} in ${apiKeysPath}: ${unknownKeys.join(", ")}`,
      );
    }
    if (multiCredentialKeys.length > 0) {
      console.warn(
        `Warning: Ignoring ${multiCredentialKeys.join(", ")} in ${apiKeysPath}: these credentials must be set with environment variables. Run "ai-pipe --providers" to see which ones.`,
      );
    }
    if (Object.keys(validKeys).length > 0) {
      keys = validKeys;
    }
  }

  return {
    ...configData,
    ...(keys ? { apiKeys: keys } : {}),
  };
}

const ROLES_DIR = "roles";

/**
 * Load a role's system prompt from a `.md` file in the roles directory.
 *
 * Role files are stored as `~/.ai-pipe/roles/<name>.md`. The role name is
 * sanitized to prevent path traversal attacks. If the role name includes
 * a `.md` extension, it is stripped to avoid double-extension issues.
 *
 * @param roleName - The role name (e.g., "reviewer" or "reviewer.md").
 * @param configDir - Optional config directory. Defaults to `~/.ai-pipe/`.
 * @returns The role file contents, or `null` if the role does not exist.
 */
export async function loadRole(
  roleName: string,
  configDir?: string,
): Promise<string | null> {
  const dir = configDir ?? DEFAULT_CONFIG_DIR;
  // Sanitize roleName to prevent path traversal attacks
  const sanitizedName = basename(roleName);
  // Strip .md extension if present to avoid double extension
  const nameWithoutExt = sanitizedName.replace(/\.md$/i, "");
  const rolesPath = join(dir, ROLES_DIR, nameWithoutExt);

  // Only load .md role files
  const mdFile = Bun.file(`${rolesPath}.md`);
  if (await mdFile.exists()) {
    return mdFile.text();
  }

  return null;
}

/**
 * List all available role names from the roles directory.
 *
 * Scans `~/.ai-pipe/roles/` for `.md` files and returns their names
 * (without extension), sorted alphabetically and deduplicated.
 *
 * @param configDir - Optional config directory. Defaults to `~/.ai-pipe/`.
 * @returns A sorted array of role names, or an empty array if none exist.
 */
export async function listRoles(configDir?: string): Promise<string[]> {
  const dir = configDir ?? DEFAULT_CONFIG_DIR;
  const rolesPath = join(dir, ROLES_DIR);

  try {
    // Only scan for .md role files
    const glob = new Bun.Glob("*.md");
    const roleFiles = await Array.fromAsync(
      glob.scan({ cwd: rolesPath, followSymlinks: true }),
    );
    const roles: string[] = roleFiles.map((path) => basename(path, ".md"));

    return [...new Set(roles)].sort();
  } catch {
    return [];
  }
}
