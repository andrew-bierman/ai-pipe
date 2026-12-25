import { createAmazonBedrock } from "@ai-sdk/amazon-bedrock";
import { createAnthropic } from "@ai-sdk/anthropic";
import { createAzure } from "@ai-sdk/azure";
import { cerebras } from "@ai-sdk/cerebras";
import { cohere } from "@ai-sdk/cohere";
import { deepinfra } from "@ai-sdk/deepinfra";
import { deepseek } from "@ai-sdk/deepseek";
import { fireworks } from "@ai-sdk/fireworks";
import { gateway } from "@ai-sdk/gateway";
import { createGoogleGenerativeAI, google } from "@ai-sdk/google";
import { createVertex } from "@ai-sdk/google-vertex";
import { groq } from "@ai-sdk/groq";
import { createHuggingFace } from "@ai-sdk/huggingface";
import { mistral } from "@ai-sdk/mistral";
import { createOpenAI } from "@ai-sdk/openai";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { perplexity } from "@ai-sdk/perplexity";
import {
  APICallError,
  type LanguageModelV3,
  type LanguageModelV3CallOptions,
  LoadSettingError,
  type ProviderV3,
} from "@ai-sdk/provider";
import { createTogetherAI } from "@ai-sdk/togetherai";
import { xai } from "@ai-sdk/xai";
import { openrouter } from "@openrouter/ai-sdk-provider";
import { createProviderRegistry } from "ai";
import { createOllama } from "ai-sdk-ollama";
import { z } from "zod";

import { apple, hasAppleFm } from "./apple.ts";
import { APP } from "./constants.ts";

const LOCAL_ENDPOINTS = {
  ollama: { envVar: "OLLAMA_HOST", default: "http://127.0.0.1:11434" },
  lmstudio: {
    envVar: "LM_STUDIO_BASE_URL",
    default: "http://127.0.0.1:1234/v1",
  },
  local: { envVar: "AI_PIPE_LOCAL_BASE_URL", default: undefined },
} as const;

const LOCAL_API_KEYS = {
  lmstudio: "LM_STUDIO_API_KEY",
  local: "AI_PIPE_LOCAL_API_KEY",
} as const;

/** The effective endpoint used by a local provider, including its default. */
export function getModelEndpoint(
  provider: ProviderId,
  legacyOllamaHost?: string,
): string | undefined {
  if (
    provider !== "ollama" &&
    provider !== "lmstudio" &&
    provider !== "local"
  ) {
    return undefined;
  }

  const { envVar, default: defaultURL } = LOCAL_ENDPOINTS[provider];
  let endpoint =
    process.env[envVar]?.trim() ||
    (provider === "ollama" ? legacyOllamaHost?.trim() : undefined) ||
    defaultURL;
  if (!endpoint) return undefined;

  const bareOllamaHost = provider === "ollama" && !endpoint.includes("://");
  const hasExplicitPort = /^[^/]*:\d+(?:\/|$)/.test(endpoint);
  if (bareOllamaHost) {
    const host = endpoint.startsWith(":") ? `127.0.0.1${endpoint}` : endpoint;
    endpoint = `http://${host}`;
  }

  const url = parseEndpoint(endpoint, envVar);
  if (bareOllamaHost && !hasExplicitPort) url.port = "11434";
  return url.href.replace(/\/+$/, "");
}

function parseEndpoint(endpoint: string, settingName: string): URL {
  const url = URL.parse(endpoint);
  if (
    !url ||
    (url.protocol !== "http:" && url.protocol !== "https:") ||
    url.username ||
    url.password ||
    url.href.includes("?") ||
    url.href.includes("#")
  ) {
    throw new LoadSettingError({
      message: `${settingName} must be an HTTP(S) base URL without credentials, query, or fragment.`,
    });
  }
  return url;
}

function createLocalProvider(provider: keyof typeof LOCAL_API_KEYS) {
  const baseURL = getModelEndpoint(provider);
  if (!baseURL) {
    throw new LoadSettingError({
      message: `Set ${LOCAL_ENDPOINTS[provider].envVar} to the server's HTTP(S) base URL (including /v1 if required).`,
    });
  }
  return createOpenAICompatible({
    name: provider,
    baseURL,
    apiKey: readEnvValue([LOCAL_API_KEYS[provider]]),
    supportsStructuredOutputs: provider === "lmstudio",
    includeUsage: true,
  });
}

// Read endpoint and key settings when resolving a model. The CLI applies
// credentials from its config after this module has been imported.
function lazyProvider(create: () => ProviderV3): ProviderV3 {
  return {
    specificationVersion: "v3",
    languageModel: (modelId) => create().languageModel(modelId),
    embeddingModel: (modelId) => create().embeddingModel(modelId),
    imageModel: (modelId) => create().imageModel(modelId),
  };
}

function createOllamaProvider(): ReturnType<typeof createOllama> {
  return createOllama({ baseURL: getModelEndpoint("ollama") });
}

/**
 * An Ollama chat model that honors abort signals, retries and provider options.
 * ai-sdk-ollama ignores the call's signal and `providerOptions`, hides the HTTP
 * status of failures, and its client logs to stdout while reading an error.
 */
function createOllamaModel(modelId: string): LanguageModelV3 {
  const baseURL = getModelEndpoint("ollama");
  const { provider, supportedUrls } = createOllama({ baseURL })(modelId);

  async function call<T>(
    { abortSignal, providerOptions }: LanguageModelV3CallOptions,
    run: (model: LanguageModelV3) => PromiseLike<T>,
  ): Promise<T> {
    let failure: APICallError | undefined;
    const ollamaFetch = async (
      input: Parameters<typeof fetch>[0],
      init?: Parameters<typeof fetch>[1],
    ) => {
      // The SDK repeats failed schema requests itself, whatever the retry limit.
      if (failure) throw failure;
      const signals = [init?.signal, abortSignal].filter((signal) => !!signal);
      const response = await fetch(input, {
        ...init,
        signal: AbortSignal.any(signals),
      });
      if (response.ok) return response;
      const responseBody = await response.text();
      failure = new APICallError({
        message: response.statusText,
        url: response.url,
        requestBodyValues: {},
        statusCode: response.status,
        responseHeaders: Object.fromEntries(response.headers),
        responseBody,
      });
      throw failure;
    };
    const ollama = createOllama({
      baseURL,
      fetch: Object.assign(ollamaFetch, { preconnect: fetch.preconnect }),
    });
    try {
      return await run(ollama(modelId, providerOptions?.ollama));
    } catch (error) {
      abortSignal?.throwIfAborted();
      throw failure ?? error;
    }
  }

  return {
    specificationVersion: "v3",
    provider,
    modelId,
    supportedUrls,
    doGenerate: (options) =>
      call(options, (model) => model.doGenerate(options)),
    doStream: (options) => call(options, (model) => model.doStream(options)),
  };
}

const AZURE_API_KEY_ENV_VARS = ["AZURE_AI_API_KEY", "AZURE_API_KEY"] as const;
const TOGETHERAI_API_KEY_ENV_VARS = [
  "TOGETHERAI_API_KEY",
  "TOGETHER_API_KEY",
] as const;
const HUGGINGFACE_API_KEY_ENV_VARS = [
  "HF_TOKEN",
  "HUGGINGFACE_API_KEY",
] as const;

function readEnvValue(names: readonly string[]): string | undefined {
  for (const name of names) {
    const value = process.env[name]?.trim();
    if (value) return value;
  }
  return undefined;
}

/** Base URL variables of the cloud SDKs, highest precedence first. */
const BASE_URL_ENV_VARS = {
  openai: ["OPENAI_BASE_URL"],
  anthropic: ["ANTHROPIC_BASE_URL"],
  azure: ["AZURE_BASE_URL"],
  bedrock: ["AWS_ENDPOINT_URL_BEDROCK_RUNTIME", "AWS_ENDPOINT_URL"],
} as const;

/** The configured base URL of a cloud provider, without trailing slashes. */
export function getCloudBaseURL(
  provider: keyof typeof BASE_URL_ENV_VARS,
): string | undefined {
  for (const name of BASE_URL_ENV_VARS[provider]) {
    const baseURL = process.env[name]?.trim().replace(/\/+$/, "");
    if (baseURL) {
      const protocol = URL.parse(baseURL)?.protocol;
      if (protocol !== "http:" && protocol !== "https:") {
        throw new LoadSettingError({
          message: `${name} must be an HTTP(S) base URL.`,
        });
      }
      return baseURL;
    }
    // The SDKs read the variable themselves when no base URL is passed, and
    // take an empty value as the URL.
    delete process.env[name];
  }
  return undefined;
}

function createAzureProvider(): ReturnType<typeof createAzure> {
  return createAzure({
    apiKey: readEnvValue(AZURE_API_KEY_ENV_VARS),
    resourceName: process.env.AZURE_RESOURCE_NAME?.trim() || undefined,
    baseURL: getCloudBaseURL("azure"),
  });
}

function createTogetherAIProvider(): ReturnType<typeof createTogetherAI> {
  return createTogetherAI({
    apiKey: readEnvValue(TOGETHERAI_API_KEY_ENV_VARS),
  });
}

function createHuggingFaceProvider(): ReturnType<typeof createHuggingFace> {
  return createHuggingFace({
    apiKey: readEnvValue(HUGGINGFACE_API_KEY_ENV_VARS),
  });
}

// The SDK signs requests with these values exactly as they are passed.
function createBedrockProvider(): ReturnType<typeof createAmazonBedrock> {
  return createAmazonBedrock({
    baseURL: getCloudBaseURL("bedrock"),
    region: readEnvValue(["AWS_REGION"]),
    accessKeyId: readEnvValue(["AWS_ACCESS_KEY_ID"]),
    secretAccessKey: readEnvValue(["AWS_SECRET_ACCESS_KEY"]),
    sessionToken: readEnvValue(["AWS_SESSION_TOKEN"]),
  });
}

function createVertexProvider(
  fetch?: typeof globalThis.fetch,
): ReturnType<typeof createVertex> {
  return createVertex({
    // Without an explicit value the SDK reads the variable itself, and a blank
    // one would select express mode over the project and location.
    apiKey: readEnvValue(["GOOGLE_VERTEX_API_KEY"]) ?? "",
    project: readEnvValue(["GOOGLE_VERTEX_PROJECT"]),
    location: readEnvValue(["GOOGLE_VERTEX_LOCATION"]),
    fetch,
  });
}

const providers = {
  // Creating these per request makes base URLs from --env-file apply.
  openai: lazyProvider(() =>
    createOpenAI({ baseURL: getCloudBaseURL("openai") }),
  ),
  anthropic: lazyProvider(() =>
    createAnthropic({ baseURL: getCloudBaseURL("anthropic") }),
  ),
  google,
  perplexity,
  xai,
  mistral,
  groq,
  deepseek,
  cohere,
  fireworks,
  openrouter,
  azure: lazyProvider(createAzureProvider),
  togetherai: lazyProvider(createTogetherAIProvider),
  bedrock: lazyProvider(createBedrockProvider),
  vertex: lazyProvider(() => createVertexProvider()),
  ollama: {
    ...lazyProvider(createOllamaProvider),
    languageModel: createOllamaModel,
    rerankingModel: (modelId: string) =>
      createOllamaProvider().rerankingModel(modelId),
  },
  lmstudio: lazyProvider(() => createLocalProvider("lmstudio")),
  local: lazyProvider(() => createLocalProvider("local")),
  apple,
  huggingface: lazyProvider(createHuggingFaceProvider),
  deepinfra,
  cerebras,
  gateway,
};

export const registry = createProviderRegistry(providers, { separator: "/" });
export const SUPPORTED_PROVIDERS = Object.freeze(
  Object.keys(providers) as (keyof typeof providers)[],
);

/** Zod schema for validating a provider ID against the supported providers list. */
export const ProviderIdSchema = z.enum(SUPPORTED_PROVIDERS);

/** Union type of all valid provider identifiers. */
export type ProviderId = z.infer<typeof ProviderIdSchema>;

/**
 * Accepted API key environment variable names for providers whose SDK uses a
 * different variable name than ai-pipe's documented one. The first entry is
 * the canonical ai-pipe name; any may be set to authenticate.
 */
export const PROVIDER_ENV_VAR_ALTERNATIVES: Partial<
  Record<ProviderId, readonly string[]>
> = {
  azure: AZURE_API_KEY_ENV_VARS,
  togetherai: TOGETHERAI_API_KEY_ENV_VARS,
  huggingface: HUGGINGFACE_API_KEY_ENV_VARS,
};

export const CustomProvidersSchema = z.record(
  z
    .string()
    .regex(/^[a-z][a-z0-9-]*$/)
    .refine(
      (name) => !ProviderIdSchema.safeParse(name).success,
      "Built-in provider names are reserved",
    ),
  z.object({
    baseURL: z.string().trim().min(1),
    apiKeyEnv: z
      .string()
      .regex(/^[A-Za-z_][A-Za-z0-9_]*$/)
      .optional(),
    /** Set to false for servers that reject `stream_options`. */
    includeUsage: z.boolean().optional(),
  }),
);

export type CustomProviders = z.infer<typeof CustomProvidersSchema>;

function getCustomEndpoint(
  provider: string,
  customProviders?: CustomProviders,
) {
  if (!customProviders || !Object.hasOwn(customProviders, provider)) return;
  const settings = customProviders[provider];
  if (!settings) return;
  const { baseURL, apiKeyEnv } = settings;
  const endpoint = parseEndpoint(
    baseURL,
    `customProviders.${provider}.baseURL`,
  ).href.replace(/\/+$/, "");
  const apiKey = apiKeyEnv ? readEnvValue([apiKeyEnv]) : undefined;
  if (apiKeyEnv && !apiKey) {
    throw new LoadSettingError({
      message: `Set ${apiKeyEnv} to use provider "${provider}".`,
    });
  }
  return { endpoint, endpointKey: apiKey };
}

/** Environment settings the cloud SDKs read to choose an endpoint. */
const CLOUD_ENDPOINT_ENV_VARS: Partial<Record<ProviderId, readonly string[]>> =
  {
    ...BASE_URL_ENV_VARS,
    azure: [...BASE_URL_ENV_VARS.azure, "AZURE_RESOURCE_NAME"],
    bedrock: [...BASE_URL_ENV_VARS.bedrock, "AWS_REGION"],
    vertex: ["GOOGLE_VERTEX_PROJECT", "GOOGLE_VERTEX_LOCATION"],
  };

/**
 * Endpoint identity for cache keys. Cloud endpoint settings are included here
 * rather than in getProviderEndpoint, whose endpoint is a URL that callers
 * query and display.
 */
export function getModelCacheScope(
  modelString: string,
  customProviders?: CustomProviders,
) {
  const { provider } = parseModel(modelString);
  const scope = getProviderEndpoint(provider, customProviders);
  if (!scope || scope.endpoint) return scope;

  const builtIn = ProviderIdSchema.safeParse(provider);
  if (!builtIn.success) return scope;
  // A Vertex API key selects the global express endpoint, which ignores the
  // project and location.
  const settings =
    builtIn.data === "vertex" && readEnvValue(["GOOGLE_VERTEX_API_KEY"])
      ? ["vertex-express"]
      : (CLOUD_ENDPOINT_ENV_VARS[builtIn.data] ?? []).flatMap((name) => {
          const value = process.env[name]?.trim();
          return value ? [`${name}=${value}`] : [];
        });
  return settings.length > 0
    ? { ...scope, endpoint: settings.join("\n") }
    : scope;
}

export function getProviderEndpoint(
  provider: string,
  customProviders?: CustomProviders,
  configKey?: string,
) {
  const custom = getCustomEndpoint(provider, customProviders);
  if (custom) return custom;

  const builtIn = ProviderIdSchema.safeParse(provider);
  if (!builtIn.success) return;
  const endpoint = getModelEndpoint(builtIn.data, configKey);
  const keyVar =
    builtIn.data === "lmstudio" || builtIn.data === "local"
      ? LOCAL_API_KEYS[builtIn.data]
      : undefined;
  return {
    endpoint,
    endpointKey: keyVar
      ? readEnvValue([keyVar]) || configKey || undefined
      : undefined,
  };
}

/**
 * Map of provider IDs to their required environment variable names.
 *
 * Most providers require a single API key, but some (e.g., bedrock, vertex)
 * require multiple environment variables. All variables must be set for the
 * provider to be usable, unless the provider defines accepted aliases in
 * PROVIDER_ENV_VAR_ALTERNATIVES (any one alias satisfies that key) or a
 * different credential set in PROVIDER_ALTERNATIVE_CREDENTIAL_SETS.
 */
export const PROVIDER_ENV_VARS: Record<ProviderId, readonly string[]> = {
  openai: ["OPENAI_API_KEY"],
  anthropic: ["ANTHROPIC_API_KEY"],
  google: ["GOOGLE_GENERATIVE_AI_API_KEY"],
  perplexity: ["PERPLEXITY_API_KEY"],
  xai: ["XAI_API_KEY"],
  mistral: ["MISTRAL_API_KEY"],
  groq: ["GROQ_API_KEY"],
  deepseek: ["DEEPSEEK_API_KEY"],
  cohere: ["COHERE_API_KEY"],
  fireworks: ["FIREWORKS_API_KEY"],
  openrouter: ["OPENROUTER_API_KEY"],
  azure: ["AZURE_AI_API_KEY"],
  togetherai: ["TOGETHERAI_API_KEY"],
  bedrock: ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_REGION"],
  vertex: ["GOOGLE_VERTEX_PROJECT", "GOOGLE_VERTEX_LOCATION"],
  ollama: [],
  lmstudio: [],
  local: [LOCAL_ENDPOINTS.local.envVar],
  apple: [],
  huggingface: ["HF_TOKEN"],
  deepinfra: ["DEEPINFRA_API_KEY"],
  cerebras: ["CEREBRAS_API_KEY"],
  gateway: ["AI_GATEWAY_API_KEY"],
} as const satisfies Record<ProviderId, readonly string[]>;

export const PROVIDER_OPTIONAL_ENV_VARS: Partial<
  Record<ProviderId, readonly string[]>
> = {
  azure: ["AZURE_RESOURCE_NAME", "AZURE_BASE_URL"],
  bedrock: ["AWS_BEARER_TOKEN_BEDROCK"],
  vertex: ["GOOGLE_VERTEX_API_KEY"],
  ollama: [LOCAL_ENDPOINTS.ollama.envVar],
  lmstudio: [LOCAL_ENDPOINTS.lmstudio.envVar, LOCAL_API_KEYS.lmstudio],
  local: [LOCAL_API_KEYS.local],
};

/** Complete credential sets accepted instead of the PROVIDER_ENV_VARS entry. */
const PROVIDER_ALTERNATIVE_CREDENTIAL_SETS: Partial<
  Record<ProviderId, readonly (readonly string[])[]>
> = {
  bedrock: [["AWS_BEARER_TOKEN_BEDROCK", "AWS_REGION"]],
  vertex: [["GOOGLE_VERTEX_API_KEY"]],
};

/**
 * Sets of environment variables that authenticate a provider. Setting every
 * variable of any one set is enough. The first set is PROVIDER_ENV_VARS.
 */
export function getProviderCredentialSets(
  provider: ProviderId,
): readonly (readonly string[])[] {
  return [
    PROVIDER_ENV_VARS[provider],
    ...(PROVIDER_ALTERNATIVE_CREDENTIAL_SETS[provider] ?? []),
  ];
}

/**
 * Return the accepted environment variable names for a provider's API key.
 * For providers with aliases, any one of the returned names satisfies the
 * credential requirement.
 */
export function getProviderApiKeyEnvVars(
  provider: ProviderId,
): readonly string[] {
  const alternatives = PROVIDER_ENV_VAR_ALTERNATIVES[provider];
  if (alternatives) return alternatives;
  const keyVar = getProviderConfigEnvVar(provider);
  return keyVar ? [keyVar] : [];
}

/**
 * Return the required environment variables that are missing for a provider.
 * Providers with aliased key names are satisfied when any accepted name is set.
 * A blank value counts as missing.
 * With several credential sets, any complete set is enough; otherwise the
 * result describes the set the user has started to configure.
 */
export function getMissingProviderEnvVars(
  provider: ProviderId,
  env: Record<string, string | undefined> = process.env,
): readonly string[] {
  const alternatives = PROVIDER_ENV_VAR_ALTERNATIVES[provider];
  let missing: readonly string[] = [];
  let mostPresent = -1;
  for (const set of getProviderCredentialSets(provider)) {
    const missingFromSet = set.filter((varName) => {
      const accepted = alternatives?.includes(varName)
        ? alternatives
        : [varName];
      return !accepted.some((name) => env[name]?.trim());
    });
    if (missingFromSet.length === 0) return [];
    const present = set.length - missingFromSet.length;
    if (present > mostPresent) {
      missing = missingFromSet;
      mostPresent = present;
    }
  }
  return missing;
}

/** Providers whose credentials cannot be expressed as one apiKeys.json entry. */
const MULTI_CREDENTIAL_PROVIDERS: ReadonlySet<string> = new Set([
  "bedrock",
  "vertex",
]);

/** Whether an apiKeys.json entry can supply this provider's credentials. */
export function acceptsConfigApiKey(provider: string): boolean {
  return !MULTI_CREDENTIAL_PROVIDERS.has(provider);
}

/**
 * Environment variable populated by an entry in the CLI's apiKeys config. For
 * providers with aliases, this is the one that is in use, if any is set.
 */
export function getProviderConfigEnvVar(
  provider: ProviderId,
): string | undefined {
  if (!acceptsConfigApiKey(provider)) return undefined;
  switch (provider) {
    case "lmstudio":
    case "local":
      return LOCAL_API_KEYS[provider];
    case "ollama":
      // Older configurations stored the host in apiKeys.json.
      return LOCAL_ENDPOINTS.ollama.envVar;
    default:
      return (
        PROVIDER_ENV_VAR_ALTERNATIVES[provider]?.find((name) =>
          process.env[name]?.trim(),
        ) ?? PROVIDER_ENV_VARS[provider][0]
      );
  }
}

/**
 * Zod schema that parses a "provider/model-id" string into structured components.
 *
 * If no "/" is present, the provider defaults to the APP default provider (openai).
 * Only the first "/" is used as a delimiter, so model IDs containing slashes
 * (e.g., "togetherai/meta-llama/Llama-3.3-70b") are handled correctly.
 */
export const ModelStringSchema = z
  .string()
  .min(1, "Model string cannot be empty")
  .refine((val) => val.slice(val.indexOf("/") + 1).trim(), {
    error: ({ input }) =>
      `Model "${input}" has no model ID. Use the provider/model-id format, such as openai/gpt-4o.`,
  })
  .transform((val) => {
    const slashIndex = val.indexOf("/");
    if (slashIndex === -1) {
      return {
        provider: APP.defaultProvider,
        modelId: val,
        fullId: `${APP.defaultProvider}/${val}`,
      };
    }
    return {
      provider: val.slice(0, slashIndex),
      modelId: val.slice(slashIndex + 1),
      fullId: val,
    };
  });

/** Parsed model string with provider, model ID, and full ID components. */
export type ParsedModel = z.infer<typeof ModelStringSchema>;

/**
 * Parse a model string into its provider, model ID, and full ID components.
 *
 * @param modelString - A string in "provider/model-id" format (e.g., "openai/gpt-4o").
 * @returns A parsed model object.
 * @throws {ProviderResolutionError} If the model string or its model ID is empty.
 */
export function parseModel(modelString: string): ParsedModel {
  const result = ModelStringSchema.safeParse(modelString);
  if (result.success) return result.data;
  // A ZodError's own message is a JSON dump of its issues.
  throw new ProviderResolutionError(
    result.error.issues[0]?.message ?? "Invalid model string",
  );
}

/** Base error thrown when resolving a model provider fails. */
export class ProviderResolutionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = new.target.name;
  }
}

/** Error thrown when a model string references an unsupported provider. */
export class UnknownProviderError extends ProviderResolutionError {
  readonly provider: string;
  readonly supportedProviders: readonly string[];

  constructor(provider: string, supportedProviders: readonly string[]) {
    super(
      `Unknown provider "${provider}". Supported providers: ${supportedProviders.join(", ")}. Run "ai-pipe --providers" to see supported providers and their required environment variables.`,
    );
    this.provider = provider;
    this.supportedProviders = supportedProviders;
  }
}

/** Error thrown when required environment variables for a provider are missing. */
export class MissingProviderEnvError extends ProviderResolutionError {
  readonly missingVars: readonly string[];

  constructor(missingVars: readonly string[], message: string) {
    super(message);
    this.missingVars = missingVars;
  }
}

const ENV_VAR_PLACEHOLDERS: Readonly<Record<string, string>> = {
  AWS_REGION: "<your-region>",
  GOOGLE_VERTEX_PROJECT: "<your-project>",
  GOOGLE_VERTEX_LOCATION: "<your-location>",
};

/** Describe credential sets, e.g. "A + B, or C". */
export function formatCredentialSets(
  sets: readonly (readonly string[])[],
): string {
  return sets.map((set) => set.join(" + ")).join(", or ");
}

/**
 * Resolve a model string to an AI SDK LanguageModel instance.
 *
 * Validates the provider ID, checks that all required environment variables
 * are set, and returns a model instance from the provider registry.
 *
 * @param modelString - A string in "provider/model-id" format (e.g., "openai/gpt-4o").
 * @param customProviders - Optional custom provider configurations from user config.
 * @param fetch - Optional fetch for `google` and `vertex` requests.
 * @returns An AI SDK LanguageModel ready for use with `generateText`/`streamText`.
 * @throws {UnknownProviderError} If the provider is not built-in or configured in `customProviders`.
 * @throws {MissingProviderEnvError} If required environment variables for the provider are missing.
 */
export function resolveModel(
  modelString: string,
  customProviders?: CustomProviders,
  fetch?: typeof globalThis.fetch,
) {
  const { provider, modelId, fullId } = parseModel(modelString);
  const custom = getCustomEndpoint(provider, customProviders);
  if (custom) {
    return createOpenAICompatible({
      name: provider,
      baseURL: custom.endpoint,
      apiKey: custom.endpointKey,
      includeUsage: customProviders?.[provider]?.includeUsage ?? true,
    }).languageModel(modelId);
  }

  const result = ProviderIdSchema.safeParse(provider);
  if (!result.success) {
    const supported = [
      ...SUPPORTED_PROVIDERS,
      ...Object.keys(customProviders ?? {}),
    ];
    throw new UnknownProviderError(provider, supported);
  }

  const missingVars = getMissingProviderEnvVars(result.data);

  if (missingVars.length > 0) {
    const exportCmds = missingVars
      .map((v) => {
        if (v === LOCAL_ENDPOINTS.local.envVar) {
          return `export ${v}=http://127.0.0.1:8080/v1`;
        }
        return `export ${v}=${ENV_VAR_PLACEHOLDERS[v] ?? "<your-key>"}`;
      })
      .join("\n  ");
    const usesApiKey =
      acceptsConfigApiKey(provider) &&
      missingVars.some((v) => v.endsWith("_API_KEY") || v.endsWith("_TOKEN"));
    const apiKeysHint = usesApiKey
      ? ` Or add the key(s) to ~/.ai-pipe/apiKeys.json.`
      : "";
    const credentialSets = getProviderCredentialSets(result.data);
    const setsHint =
      credentialSets.length > 1
        ? `\nAccepted credentials for ${provider}: ${formatCredentialSets(credentialSets)}.`
        : "";
    const profileHint =
      result.data === "bedrock"
        ? " AWS profiles, SSO, and instance roles are not supported."
        : "";
    const message = `Missing required environment variable(s): ${missingVars.join(", ")}.\nSet them with:\n  ${exportCmds}${apiKeysHint}${setsHint}${profileHint}`;
    throw new MissingProviderEnvError(missingVars, message);
  }

  if (fetch) {
    if (result.data === "google") {
      return createGoogleGenerativeAI({ fetch }).languageModel(modelId);
    }
    if (result.data === "vertex") {
      return createVertexProvider(fetch).languageModel(modelId);
    }
    throw new ProviderResolutionError(
      `Provider "${provider}" does not support a custom fetch.`,
    );
  }

  return registry.languageModel(fullId as `${ProviderId}/${string}`);
}

/**
 * Print a formatted table of all supported providers, their required
 * environment variables, and whether those variables are currently set.
 *
 * Output is written to stdout and intended for the `--providers` CLI flag.
 */
export function printProviders(customProviders?: CustomProviders): void {
  const entries = Object.entries(customProviders ?? {});
  const maxName = Math.max(
    ...SUPPORTED_PROVIDERS.map((p) => p.length),
    ...entries.map(([name]) => name.length),
  );
  const envVarLabels = SUPPORTED_PROVIDERS.map((provider) => {
    const credentialSets = getProviderCredentialSets(provider);
    if (credentialSets.length > 1) return formatCredentialSets(credentialSets);
    const required = PROVIDER_ENV_VARS[provider];
    const alternatives = PROVIDER_ENV_VAR_ALTERNATIVES[provider];
    const requiredLabels = required.map((envVar) =>
      alternatives?.includes(envVar) ? alternatives.join(" or ") : envVar,
    );
    const optional = PROVIDER_OPTIONAL_ENV_VARS[provider] ?? [];
    return [
      ...requiredLabels,
      ...optional.map((envVar) => `${envVar} (optional)`),
    ].join(", ");
  });
  const maxVar = Math.max(
    ...envVarLabels.map((label) => label.length),
    ...entries.map(([, settings]) => settings.apiKeyEnv?.length ?? 0),
  );

  console.log(
    `${"Provider".padEnd(maxName)}  ${"Env Variable(s)".padEnd(maxVar)}  Status`,
  );
  console.log(
    `${"─".repeat(maxName)}  ${"─".repeat(maxVar)}  ${"─".repeat(6)}`,
  );

  for (const [index, provider] of SUPPORTED_PROVIDERS.entries()) {
    const envVars = PROVIDER_ENV_VARS[provider];
    const envVarStr = envVarLabels[index] ?? "";
    const allSet = getMissingProviderEnvVars(provider).length === 0;
    const status =
      provider === "apple" && !hasAppleFm()
        ? "✗ requires macOS 27"
        : envVars.length === 0
          ? "✓ ready"
          : allSet
            ? "✓ set"
            : "✗ missing";
    console.log(
      `${provider.padEnd(maxName)}  ${envVarStr.padEnd(maxVar)}  ${status}`,
    );
  }
  for (const [name, { apiKeyEnv }] of entries) {
    const status = apiKeyEnv
      ? readEnvValue([apiKeyEnv])
        ? "✓ set"
        : "✗ missing"
      : "✓ ready";
    console.log(
      `${name.padEnd(maxName)}  ${(apiKeyEnv ?? "").padEnd(maxVar)}  ${status}`,
    );
  }
}
