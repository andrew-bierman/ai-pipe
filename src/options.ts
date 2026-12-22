import { z } from "zod";
import {
  type Config,
  getProviderDefaults,
  loadConfig,
  resolveAlias,
} from "./config.ts";
import { APP } from "./constants.ts";
import { parseModelString } from "./cost.ts";
import { formatError } from "./execute.ts";
import { type OutputFormat, OutputFormatSchema } from "./formats.ts";

/** CLI option values as parsed by citty and validated by CLIOptionsSchema. */
export interface CLIOptions {
  model?: string;
  system?: string;
  role?: string;
  file?: string[];
  image?: string[];
  json: boolean;
  raw?: boolean;
  schema?: string;
  stream: boolean;
  markdown?: boolean;
  cost: boolean;
  stats?: boolean;
  chat: boolean;
  temperature?: number;
  maxOutputTokens?: number;
  config?: string;
  providers?: boolean;
  completions?: string;
  session?: string;
  roles?: boolean;
  template?: string;
  templates?: boolean;
  cache: boolean;
  updateCheck?: boolean;
  retries?: number;
  format?: OutputFormat;
  tools?: string;
  mcp?: string;
  agent?: boolean;
  agentTools?: string;
  agentSteps?: number;
  budget?: number;
  chain?: string;
  verbose?: boolean;
  plugins?: string;
  diff?: string;
}

/** Zod schema for validating and coercing CLI options from citty. */
export const CLIOptionsSchema = z.object({
  model: z.string().optional(),
  system: z.string().optional(),
  role: z.string().optional(),
  file: z.array(z.string()).optional(),
  image: z.array(z.string()).optional(),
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
  const { provider } = parseModelString(modelString);

  // Look up provider-specific overrides
  const providerDefaults = getProviderDefaults(config, provider);

  return {
    modelString,
    system:
      opts.system ?? providerDefaults.system ?? config.system ?? undefined,
    ...resolveSamplingOptions(opts, config, providerDefaults),
    markdown: opts.markdown ?? false,
  };
}

export function resolveSamplingOptions(
  opts: CLIOptions,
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
 * Load the CLI configuration from disk, exiting with status 1 on error.
 *
 * @param configDir - Optional config directory override.
 * @returns The loaded configuration object.
 */
export async function loadCliConfig(configDir?: string): Promise<Config> {
  try {
    return await loadConfig(configDir);
  } catch (err: unknown) {
    console.error(`Error: ${formatError(err)}`);
    process.exit(1);
  }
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
  for (let i = 0; i < rawArgs.length; i++) {
    const arg = rawArgs[i] as string | undefined;
    if (arg === undefined) continue;
    if (arg === shortFlag || arg === longFlag) {
      const next = rawArgs[i + 1];
      if (next !== undefined && !next.startsWith("-")) {
        values.push(next);
        i++; // skip the value
      }
    } else if (arg.startsWith(`${longFlag}=`)) {
      values.push(arg.slice(longFlag.length + 1));
    }
  }
  return values.length > 0 ? values : undefined;
}
