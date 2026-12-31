import type { Config } from "./config.ts";
import { parseModelString } from "./cost.ts";
import {
  getProviderApiKeyEnvVars,
  getProviderConfigEnvVar,
  getProviderCredentialSets,
  getProviderEndpoint,
  PROVIDER_ENV_VAR_ALTERNATIVES,
  PROVIDER_OPTIONAL_ENV_VARS,
  ProviderIdSchema,
} from "./provider.ts";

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
