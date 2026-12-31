import type { ArgsDef } from "citty";
import { z } from "zod";
import { BUILTIN_CLI_FLAGS, CLI_ARGS } from "./cli-meta.ts";
import {
  type Config,
  type GenerationSettings,
  getGenerationSettings,
  getProviderDefaults,
  loadConfig,
  resolveAlias,
} from "./config.ts";
import { APP } from "./constants.ts";
import { parseModelString } from "./cost.ts";
import { CliError } from "./errors.ts";
import { formatError } from "./execute.ts";
import { OutputFormatSchema } from "./formats.ts";
import { SLICING_FLAGS } from "./media.ts";

/** Zod schema for validating and coercing CLI options from citty. */
export const CLIOptionsSchema = z.object({
  model: z.string().optional(),
  system: z.string().optional(),
  role: z.string().optional(),
  file: z.array(z.string()).optional(),
  image: z.array(z.string()).optional(),
  pageRange: z.string().optional(),
  sheet: z.string().optional(),
  cells: z.string().optional(),
  timeRange: z.string().optional(),
  fps: z.string().optional(),
  resolution: z.string().optional(),
  layers: z.string().optional(),
  json: z.boolean(),
  raw: z.boolean().optional().default(false),
  schema: z.string().min(1).optional(),
  stream: z.boolean(),
  markdown: z.boolean().optional(),
  cost: z.boolean().optional().default(false),
  stats: z.boolean().optional(),
  chat: z.boolean().optional().default(false),
  temperature: z
    .number()
    .min(APP.temperature.min)
    .max(APP.temperature.max)
    .optional(),
  maxOutputTokens: z.number().int().positive().optional(),
  config: z.string().optional(),
  envFile: z.string().optional(),
  providers: z.boolean().optional(),
  completions: z.string().optional(),
  session: z.string().optional(),
  roles: z.boolean().optional(),
  template: z.string().optional(),
  templates: z.boolean().optional(),
  cache: z.boolean().optional().default(true),
  updateCheck: z.boolean().optional().default(true),
  retries: z.number().int().nonnegative().optional(),
  format: OutputFormatSchema.optional(),
  tools: z.string().optional(),
  mcp: z.string().optional(),
  agent: z.boolean().optional(),
  agentTools: z.string().optional(),
  agentSteps: z.number().int().min(2).max(20).optional(),
  budget: z.number().positive().optional(),
  chain: z.string().optional(),
  verbose: z.boolean().optional().default(false),
  plugins: z.string().optional(),
  diff: z.string().optional(),
});

/** CLI option values accepted by CLIOptionsSchema. */
export type CLIOptions = z.input<typeof CLIOptionsSchema>;

/**
 * Resolve effective options by merging CLI flags, provider config, global config, and defaults.
 *
 * Priority order (highest to lowest): CLI flags > provider-specific config > global config > built-in defaults.
 *
 * After resolving the model string, the provider is extracted (e.g., "anthropic" from
 * "anthropic/claude-sonnet-4-5") and used to look up provider-specific overrides from
 * the config's `providers` section.
 *
 * @param opts - CLI options as parsed by citty.
 * @param config - Loaded configuration from config files.
 * @returns The merged options with all values resolved.
 */
export function resolveOptions(
  opts: CLIOptions,
  config: Config,
): {
  modelString: string;
  system: string | undefined;
  temperature: number | undefined;
  maxOutputTokens: number | undefined;
  markdown: boolean;
} {
  // First resolve the model string to determine the provider
  const modelString = resolveAlias(
    config,
    opts.model ?? config.model ?? APP.defaultModel,
  );
  const { system, temperature, maxOutputTokens } = resolveRequestOptions(
    modelString,
    opts,
    config,
  );

  return {
    modelString,
    system,
    temperature,
    maxOutputTokens,
    markdown: opts.markdown ?? false,
  };
}

/** Settings that depend on the model a request is sent to. */
export interface RequestOptions extends GenerationSettings {
  system?: string;
  temperature?: number;
  maxOutputTokens?: number;
}

/**
 * Resolve every model-dependent setting for one request.
 *
 * Chat, chain and diff can each use several models, so they call this once per
 * model instead of reusing the settings of the first one.
 */
export function resolveRequestOptions(
  modelString: string,
  opts: Pick<
    CLIOptions,
    "system" | "temperature" | "maxOutputTokens" | "retries"
  >,
  config: Config,
): RequestOptions {
  const defaults = getProviderDefaults(
    config,
    parseModelString(modelString).provider,
  );
  return {
    ...getGenerationSettings(config, modelString, opts.retries),
    system: opts.system ?? defaults.system ?? config.system,
    ...resolveSamplingOptions(opts, config, defaults),
  };
}

export function resolveSamplingOptions(
  opts: Pick<CLIOptions, "temperature" | "maxOutputTokens">,
  config: Config,
  providerDefaults: ReturnType<typeof getProviderDefaults>,
) {
  return {
    temperature:
      opts.temperature ??
      providerDefaults.temperature ??
      config.temperature ??
      undefined,
    maxOutputTokens:
      opts.maxOutputTokens ??
      providerDefaults.maxOutputTokens ??
      config.maxOutputTokens ??
      undefined,
  };
}

/**
 * Load the CLI configuration from disk, throwing a `CliError` on error
 * instead of exiting, so callers can funnel failures through one boundary.
 *
 * @param configDir - Optional config directory override.
 * @returns The loaded configuration object.
 */
export async function loadCliConfig(configDir?: string): Promise<Config> {
  try {
    return await loadConfig(configDir);
  } catch (err: unknown) {
    throw new CliError(formatError(err), { code: "config", cause: err });
  }
}

/** Short flags that take a value, such as -m. */
const SHORT_VALUES = new Set<string>(
  Object.values(CLI_ARGS).flatMap((def) =>
    def.type === "string" && "alias" in def ? [def.alias] : [],
  ),
);

const toKebabCase = (name: string) =>
  name.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);

/** Long flags that take a value, in both spellings that citty accepts. */
const LONG_VALUES = new Set<string>(
  Object.entries(CLI_ARGS).flatMap(([name, def]) =>
    def.type === "string" ? [`--${name}`, `--${toKebabCase(name)}`] : [],
  ),
);

/**
 * Read the value of a numeric flag. Unlike parseFloat and parseInt, this gives
 * NaN for "100k" and does not read "1e3" as 1.
 */
export function parseNumber(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  return value.trim() ? Number(value) : Number.NaN;
}

/**
 * Find flags given with an empty value or, as in `ai-pipe hi --chain`, none.
 *
 * citty reads both as an empty string, which would otherwise look like the
 * flag was not given. Only a system prompt can be blank on purpose.
 */
export function findMissingValues(args: Record<string, unknown>): string[] {
  return Object.entries(CLI_ARGS)
    .filter(
      ([name, def]) =>
        def.type === "string" && name !== "system" && args[name] === "",
    )
    .map(([name]) => `--${toKebabCase(name)}`);
}

/**
 * Collect all values for a repeatable CLI flag from raw argv.
 *
 * citty does not support repeatable options natively, so we manually
 * extract all occurrences of the specified flags from process.argv.
 *
 * @param rawArgs - The raw argv array (typically process.argv.slice(2)).
 * @param shortFlag - The short form, e.g. "-f".
 * @param longFlag - The long form, e.g. "--file".
 * @returns An array of collected values, or undefined if none found.
 */
export function parseRepeatableFlag(
  rawArgs: string[],
  shortFlag: string,
  longFlag: string,
): string[] | undefined {
  const values: string[] = [];
  const short = shortFlag.slice(1);
  for (let i = 0; i < rawArgs.length; i++) {
    const arg = rawArgs[i] ?? "";
    if (arg === "--") break;
    if (arg.startsWith(`${longFlag}=`)) {
      values.push(arg.slice(longFlag.length + 1));
      continue;
    }

    let matches = arg === longFlag;
    let takesNext = LONG_VALUES.has(arg);
    if (/^-[^-]/.test(arg)) {
      // Flags can be grouped, and the first one that takes a value uses the
      // rest of the argument: -vfa.txt is -v -f a.txt.
      const index = [...arg].findIndex(
        (char, j) => j > 0 && SHORT_VALUES.has(char),
      );
      matches = index > 0 && arg[index] === short;
      const attached = arg.slice(index + 1);
      if (matches && attached) {
        values.push(attached.replace(/^=/, ""));
        continue;
      }
      takesNext = index > 0 && !attached;
    }
    if (!takesNext) continue;
    // Like citty, take the next argument even if it looks like a flag.
    const next = rawArgs[++i];
    if (matches && next !== undefined) values.push(next);
  }
  return values.length > 0 ? values : undefined;
}

/**
 * Find flags in raw argv that the CLI does not define.
 *
 * citty accepts unknown flags and turns their values into prompt words, so
 * `--max-tokens 100 "hi"` would send "100 hi" to the model.
 */
export function findUnknownFlags(
  rawArgs: readonly string[],
  argsDef: ArgsDef,
): string[] {
  const long = new Map<string, boolean>();
  const short = new Map<string, boolean>();
  for (const [name, def] of Object.entries(argsDef)) {
    const takesValue = def.type === "string" || def.type === "enum";
    long.set(name, takesValue);
    long.set(toKebabCase(name), takesValue);
    const aliases = "alias" in def ? def.alias : undefined;
    for (const alias of [aliases ?? []].flat()) short.set(alias, takesValue);
  }
  for (const flag of BUILTIN_CLI_FLAGS) {
    long.set(flag.name, false);
    short.set(flag.alias, false);
  }

  const unknown: string[] = [];
  for (let i = 0; i < rawArgs.length; i++) {
    const arg = rawArgs[i] ?? "";
    if (arg === "--") break;
    if (arg === "-" || !arg.startsWith("-")) continue;

    if (arg.startsWith("--")) {
      const flag = arg.split("=", 1)[0] ?? arg;
      const name = flag.slice(2);
      const negated = name.startsWith("no-") ? name.slice(3) : undefined;
      // citty has no negated form for flags that take a value.
      if (negated !== undefined && long.get(negated) === false) {
        // citty ignores a negated flag that has a value.
        if (arg.includes("=")) unknown.push(arg);
        continue;
      }
      const takesValue = long.get(name);
      if (takesValue === undefined) unknown.push(flag);
      else if (takesValue && !arg.includes("=")) i++;
      continue;
    }

    for (let j = 1; j < arg.length; j++) {
      const takesValue = short.get(arg.charAt(j));
      if (takesValue === undefined) {
        unknown.push(arg);
        break;
      }
      if (takesValue) {
        // The value is the rest of this argument, or else the next one.
        if (j === arg.length - 1) i++;
        break;
      }
    }
  }
  return unknown;
}

const FLAG_LABELS = {
  file: "--file (-f)",
  image: "--image (-i)",
  template: "--template (-T)",
  session: "--session (-C)",
  system: "--system (-s)",
  role: "--role (-r)",
  tools: "--tools",
  plugins: "--plugins (-P)",
  json: "--json (-j)",
  raw: "--raw",
  format: "--format (-F)",
  markdown: "--markdown",
  cost: "--cost",
  budget: "--budget (-B)",
  chat: "--chat",
  chain: "--chain",
  diff: "--diff (-D)",
  ...SLICING_FLAGS,
} as const satisfies Partial<Record<keyof CLIOptions, string>>;

type LabelledFlag = keyof typeof FLAG_LABELS;

const SLICING_FLAG_NAMES = [
  "pageRange",
  "sheet",
  "cells",
  "timeRange",
  "fps",
  "resolution",
  "layers",
] as const satisfies readonly (keyof typeof SLICING_FLAGS)[];

/**
 * Find slicing flags given more than once in raw argv.
 *
 * citty keeps only the last value, so `-f a.pdf --page-range 1 -f b.pdf
 * --page-range 3` would send page 3 of both files.
 */
export function findRepeatedSlicingFlags(rawArgs: readonly string[]): string[] {
  const end = rawArgs.indexOf("--");
  const given = (end === -1 ? rawArgs : rawArgs.slice(0, end)).map(
    (arg) => arg.split("=", 1)[0],
  );
  return SLICING_FLAG_NAMES.filter(
    (name) =>
      given.filter((arg) => arg === `--${name}` || arg === SLICING_FLAGS[name])
        .length > 1,
  ).map((name) => SLICING_FLAGS[name]);
}

/** Flags that each mode would otherwise ignore. */
const UNSUPPORTED_FLAGS = {
  chat: [
    "file",
    "image",
    ...SLICING_FLAG_NAMES,
    "template",
    "session",
    "tools",
    "plugins",
    "json",
    "raw",
    "format",
    "chain",
    "diff",
  ],
  diff: [
    "image",
    ...SLICING_FLAG_NAMES,
    "session",
    "tools",
    "plugins",
    "raw",
    "format",
    "markdown",
    "budget",
    "chain",
  ],
  chain: [
    "image",
    ...SLICING_FLAG_NAMES,
    "session",
    "system",
    "role",
    "tools",
    "plugins",
    "raw",
    "cost",
    "budget",
  ],
} as const satisfies Record<string, readonly LabelledFlag[]>;

/**
 * Describe flags that the selected mode does not support.
 *
 * @returns An error message, or undefined when the combination is valid.
 */
export function findFlagConflict(
  opts: CLIOptions,
  hasPromptArgs = false,
): string | undefined {
  for (const mode of ["chat", "diff", "chain"] as const) {
    if (!opts[mode]) continue;
    const conflicts: string[] = UNSUPPORTED_FLAGS[mode]
      .filter((flag) => {
        const value = opts[flag];
        // Empty strings still count: the flag was given.
        return value !== undefined && value !== false;
      })
      .map((flag) => FLAG_LABELS[flag]);
    if (mode === "chat" && hasPromptArgs) conflicts.push("prompt arguments");
    if (conflicts.length > 0) {
      return `--${mode} does not support ${conflicts.join(", ")}.`;
    }
  }
  return undefined;
}
