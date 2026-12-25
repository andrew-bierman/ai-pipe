import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateText } from "ai";
import { loadConfig } from "../config.ts";
import { injectApiKeys } from "../index.ts";
import {
  acceptsConfigApiKey,
  getMissingProviderEnvVars,
  getModelCacheScope,
  getModelEndpoint,
  getProviderConfigEnvVar,
  getProviderCredentialSets,
  getProviderEndpoint,
  MissingProviderEnvError,
  ModelStringSchema,
  PROVIDER_ENV_VARS,
  PROVIDER_OPTIONAL_ENV_VARS,
  type ProviderId,
  ProviderIdSchema,
  ProviderResolutionError,
  parseModel,
  registry,
  resolveModel,
  SUPPORTED_PROVIDERS,
  UnknownProviderError,
} from "../provider.ts";

// ── ModelStringSchema ──────────────────────────────────────────────────

describe("ModelStringSchema", () => {
  test("transforms provider/model string", () => {
    const result = ModelStringSchema.parse("anthropic/claude-sonnet-4-5");
    expect(result.provider).toBe("anthropic");
    expect(result.modelId).toBe("claude-sonnet-4-5");
    expect(result.fullId).toBe("anthropic/claude-sonnet-4-5");
  });

  test("defaults to openai when no slash", () => {
    const result = ModelStringSchema.parse("gpt-4o-mini");
    expect(result.provider).toBe("openai");
    expect(result.modelId).toBe("gpt-4o-mini");
    expect(result.fullId).toBe("openai/gpt-4o-mini");
  });

  test("rejects empty string", () => {
    const result = ModelStringSchema.safeParse("");
    expect(result.success).toBe(false);
  });

  test("handles model with multiple slashes", () => {
    const result = ModelStringSchema.parse("openai/o1/variant");
    expect(result.provider).toBe("openai");
    expect(result.modelId).toBe("o1/variant");
  });

  test("rejects a provider with an empty model ID", () => {
    expect(ModelStringSchema.safeParse("openai/").success).toBe(false);
  });
});

// ── ProviderIdSchema ───────────────────────────────────────────────────

describe("ProviderIdSchema", () => {
  for (const p of SUPPORTED_PROVIDERS) {
    test(`accepts "${p}"`, () => {
      expect(ProviderIdSchema.parse(p)).toBe(p);
    });
  }

  test("rejects unknown provider", () => {
    expect(ProviderIdSchema.safeParse("llama").success).toBe(false);
  });

  test("rejects empty string", () => {
    expect(ProviderIdSchema.safeParse("").success).toBe(false);
  });

  test("is case-sensitive", () => {
    expect(ProviderIdSchema.safeParse("OpenAI").success).toBe(false);
  });
});

// ── parseModel ─────────────────────────────────────────────────────────

describe("parseModel", () => {
  const cases: Array<[string, string, string, string]> = [
    ["openai/gpt-4o", "openai", "gpt-4o", "openai/gpt-4o"],
    [
      "anthropic/claude-sonnet-4-5",
      "anthropic",
      "claude-sonnet-4-5",
      "anthropic/claude-sonnet-4-5",
    ],
    [
      "google/gemini-2.5-flash",
      "google",
      "gemini-2.5-flash",
      "google/gemini-2.5-flash",
    ],
    ["perplexity/sonar", "perplexity", "sonar", "perplexity/sonar"],
    ["xai/grok-3", "xai", "grok-3", "xai/grok-3"],
    [
      "mistral/mistral-large-latest",
      "mistral",
      "mistral-large-latest",
      "mistral/mistral-large-latest",
    ],
    [
      "groq/llama-3.3-70b-versatile",
      "groq",
      "llama-3.3-70b-versatile",
      "groq/llama-3.3-70b-versatile",
    ],
    [
      "deepseek/deepseek-chat",
      "deepseek",
      "deepseek-chat",
      "deepseek/deepseek-chat",
    ],
    [
      "cohere/command-r-plus",
      "cohere",
      "command-r-plus",
      "cohere/command-r-plus",
    ],
    [
      "openrouter/openrouter",
      "openrouter",
      "openrouter",
      "openrouter/openrouter",
    ],
    ["azure/azure-model-id", "azure", "azure-model-id", "azure/azure-model-id"],
    [
      "togetherai/meta-llama/Llama-3.3-70b-Instruct",
      "togetherai",
      "meta-llama/Llama-3.3-70b-Instruct",
      "togetherai/meta-llama/Llama-3.3-70b-Instruct",
    ],
    [
      "bedrock/anthropic.claude-sonnet-4-2025-02-19",
      "bedrock",
      "anthropic.claude-sonnet-4-2025-02-19",
      "bedrock/anthropic.claude-sonnet-4-2025-02-19",
    ],
    [
      "vertex/google/cloud/llama-3.1",
      "vertex",
      "google/cloud/llama-3.1",
      "vertex/google/cloud/llama-3.1",
    ],
    ["ollama/llama3", "ollama", "llama3", "ollama/llama3"],
    [
      "huggingface/meta-llama/Llama-3.3-70b-Instruct",
      "huggingface",
      "meta-llama/Llama-3.3-70b-Instruct",
      "huggingface/meta-llama/Llama-3.3-70b-Instruct",
    ],
    ["cerebras/llama3.1-8b", "cerebras", "llama3.1-8b", "cerebras/llama3.1-8b"],
    [
      "gateway/openai/gpt-4o",
      "gateway",
      "openai/gpt-4o",
      "gateway/openai/gpt-4o",
    ],
  ];

  for (const [input, provider, modelId, fullId] of cases) {
    test(`parses "${input}"`, () => {
      const result = parseModel(input);
      expect(result.provider).toBe(provider);
      expect(result.modelId).toBe(modelId);
      expect(result.fullId).toBe(fullId);
    });
  }

  test("defaults to openai when no provider prefix", () => {
    const result = parseModel("gpt-4o-mini");
    expect(result.provider).toBe("openai");
    expect(result.modelId).toBe("gpt-4o-mini");
    expect(result.fullId).toBe("openai/gpt-4o-mini");
  });

  test("handles model with multiple slashes", () => {
    const result = parseModel("openai/gpt-4o/some-variant");
    expect(result.provider).toBe("openai");
    expect(result.modelId).toBe("gpt-4o/some-variant");
  });

  test("throws on empty string (zod min length)", () => {
    expect(() => parseModel("")).toThrow();
  });
});

// ── SUPPORTED_PROVIDERS ────────────────────────────────────────────────

describe("SUPPORTED_PROVIDERS", () => {
  test("includes all expected providers", () => {
    const expected: ProviderId[] = [
      "openai",
      "anthropic",
      "google",
      "perplexity",
      "xai",
      "mistral",
      "groq",
      "deepseek",
      "cohere",
      "deepinfra",
      "fireworks",
      "openrouter",
      "azure",
      "togetherai",
      "bedrock",
      "vertex",
      "ollama",
      "lmstudio",
      "apple",
      "local",
      "huggingface",
      "cerebras",
      "gateway",
    ];
    for (const p of expected) {
      expect(SUPPORTED_PROVIDERS).toContain(p);
    }
  });

  test("keeps the supported provider list frozen", () => {
    expect(Object.isFrozen(SUPPORTED_PROVIDERS)).toBe(true);
  });
});

// ── PROVIDER_ENV_VARS ──────────────────────────────────────────────────

describe("PROVIDER_ENV_VARS", () => {
  test("maps every provider to its required env vars", () => {
    for (const provider of SUPPORTED_PROVIDERS) {
      expect(Array.isArray(PROVIDER_ENV_VARS[provider])).toBe(true);
    }
  });

  const expected: Record<ProviderId, string[]> = {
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
    apple: [],
    local: ["AI_PIPE_LOCAL_BASE_URL"],
    huggingface: ["HF_TOKEN"],
    deepinfra: ["DEEPINFRA_API_KEY"],
    cerebras: ["CEREBRAS_API_KEY"],
    gateway: ["AI_GATEWAY_API_KEY"],
  };

  for (const [provider, envVars] of Object.entries(expected)) {
    test(`${provider} → ${envVars.join(", ")}`, () => {
      expect(PROVIDER_ENV_VARS[provider as ProviderId]).toEqual(envVars);
    });
  }

  test("maps OpenAI-compatible config entries to tokens and preserves legacy Ollama host settings", () => {
    expect(PROVIDER_OPTIONAL_ENV_VARS.ollama).toEqual(["OLLAMA_HOST"]);
    expect(getProviderConfigEnvVar("ollama")).toBe("OLLAMA_HOST");
    expect(PROVIDER_OPTIONAL_ENV_VARS.lmstudio).toEqual([
      "LM_STUDIO_BASE_URL",
      "LM_STUDIO_API_KEY",
    ]);
    expect(getProviderConfigEnvVar("lmstudio")).toBe("LM_STUDIO_API_KEY");
    expect(getProviderConfigEnvVar("local")).toBe("AI_PIPE_LOCAL_API_KEY");
  });
});

// ── ModelStringSchema edge cases ──────────────────────────────────────

describe("ModelStringSchema edge cases", () => {
  test("rejects null", () => {
    const result = ModelStringSchema.safeParse(null);
    expect(result.success).toBe(false);
  });

  test("rejects undefined", () => {
    const result = ModelStringSchema.safeParse(undefined);
    expect(result.success).toBe(false);
  });

  test("rejects number", () => {
    const result = ModelStringSchema.safeParse(123);
    expect(result.success).toBe(false);
  });

  test("rejects boolean", () => {
    const result = ModelStringSchema.safeParse(true);
    expect(result.success).toBe(false);
  });

  test("accepts single character model name", () => {
    const result = ModelStringSchema.parse("x");
    expect(result.provider).toBe("openai");
    expect(result.modelId).toBe("x");
  });

  test("handles whitespace in model string", () => {
    const result = ModelStringSchema.parse(" openai / gpt-4o ");
    expect(result.provider).toBe(" openai ");
    expect(result.modelId).toBe(" gpt-4o ");
  });

  test("handles very long model string", () => {
    const longModel = `provider/${"a".repeat(1000)}`;
    const result = ModelStringSchema.parse(longModel);
    expect(result.provider).toBe("provider");
    expect(result.modelId.length).toBe(1000);
  });
});

// ── ProviderIdSchema edge cases ──────────────────────────────────────────

describe("ProviderIdSchema edge cases", () => {
  test("rejects null", () => {
    expect(ProviderIdSchema.safeParse(null).success).toBe(false);
  });

  test("rejects number", () => {
    expect(ProviderIdSchema.safeParse(42).success).toBe(false);
  });

  test("rejects provider with trailing space", () => {
    expect(ProviderIdSchema.safeParse("openai ").success).toBe(false);
  });

  test("rejects provider with leading space", () => {
    expect(ProviderIdSchema.safeParse(" openai").success).toBe(false);
  });
});

// ── parseModel edge cases ────────────────────────────────────────────────

describe("parseModel edge cases", () => {
  test("handles slash at start", () => {
    const result = parseModel("/model");
    expect(result.provider).toBe("");
    expect(result.modelId).toBe("model");
  });

  test.each(["openai/", "edge/ ", "/"])(
    "rejects %p, which has no model ID, with a readable message",
    (model) => {
      expect(() => parseModel(model)).toThrow(
        new ProviderResolutionError(
          `Model "${model}" has no model ID. Use the provider/model-id format, such as openai/gpt-4o.`,
        ),
      );
    },
  );
});

// ── registry ───────────────────────────────────────────────────────────

describe("registry", () => {
  test("is defined", () => {
    expect(registry).toBeDefined();
  });

  test("has languageModel method", () => {
    expect(typeof registry.languageModel).toBe("function");
  });
});

// ── resolveModel ───────────────────────────────────────────────────────

describe("resolveModel", () => {
  const originalEnv = { ...process.env };

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  const providerCases: Array<{
    provider: ProviderId;
    model: string;
    envVars: string[];
    expectedModelId: string;
  }> = [
    {
      provider: "openai",
      model: "openai/gpt-4o",
      envVars: ["OPENAI_API_KEY"],
      expectedModelId: "gpt-4o",
    },
    {
      provider: "anthropic",
      model: "anthropic/claude-sonnet-4-5",
      envVars: ["ANTHROPIC_API_KEY"],
      expectedModelId: "claude-sonnet-4-5",
    },
    {
      provider: "google",
      model: "google/gemini-2.5-flash",
      envVars: ["GOOGLE_GENERATIVE_AI_API_KEY"],
      expectedModelId: "gemini-2.5-flash",
    },
    {
      provider: "perplexity",
      model: "perplexity/sonar",
      envVars: ["PERPLEXITY_API_KEY"],
      expectedModelId: "sonar",
    },
    {
      provider: "xai",
      model: "xai/grok-3",
      envVars: ["XAI_API_KEY"],
      expectedModelId: "grok-3",
    },
    {
      provider: "mistral",
      model: "mistral/mistral-large-latest",
      envVars: ["MISTRAL_API_KEY"],
      expectedModelId: "mistral-large-latest",
    },
    {
      provider: "groq",
      model: "groq/llama-3.3-70b-versatile",
      envVars: ["GROQ_API_KEY"],
      expectedModelId: "llama-3.3-70b-versatile",
    },
    {
      provider: "deepseek",
      model: "deepseek/deepseek-chat",
      envVars: ["DEEPSEEK_API_KEY"],
      expectedModelId: "deepseek-chat",
    },
    {
      provider: "cohere",
      model: "cohere/command-r-plus",
      envVars: ["COHERE_API_KEY"],
      expectedModelId: "command-r-plus",
    },
    {
      provider: "fireworks",
      model: "fireworks/accounts/fireworks/models/deepseek-v3",
      envVars: ["FIREWORKS_API_KEY"],
      expectedModelId: "accounts/fireworks/models/deepseek-v3",
    },
    {
      provider: "openrouter",
      model: "openrouter/openrouter",
      envVars: ["OPENROUTER_API_KEY"],
      expectedModelId: "openrouter",
    },
    {
      provider: "azure",
      model: "azure/azure-model-id",
      envVars: ["AZURE_AI_API_KEY"],
      expectedModelId: "azure-model-id",
    },
    {
      provider: "togetherai",
      model: "togetherai/meta-llama/Llama-3.3-70b-Instruct",
      envVars: ["TOGETHERAI_API_KEY"],
      expectedModelId: "meta-llama/Llama-3.3-70b-Instruct",
    },
    {
      provider: "bedrock",
      model: "bedrock/anthropic.claude-sonnet-4-2025-02-19",
      envVars: ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_REGION"],
      expectedModelId: "anthropic.claude-sonnet-4-2025-02-19",
    },
    {
      provider: "vertex",
      model: "vertex/google/cloud/llama-3.1",
      envVars: ["GOOGLE_VERTEX_PROJECT", "GOOGLE_VERTEX_LOCATION"],
      expectedModelId: "google/cloud/llama-3.1",
    },
    {
      provider: "ollama",
      model: "ollama/llama3",
      envVars: [],
      expectedModelId: "llama3",
    },
    {
      provider: "huggingface",
      model: "huggingface/meta-llama/Llama-3.3-70b-Instruct",
      envVars: ["HF_TOKEN"],
      expectedModelId: "meta-llama/Llama-3.3-70b-Instruct",
    },
  ];

  for (const { provider, model, envVars, expectedModelId } of providerCases) {
    test(`resolves ${provider} model when required env vars are set`, () => {
      for (const envVar of envVars) {
        process.env[envVar] = "test-value";
      }
      const m = resolveModel(model);
      expect(m).toBeDefined();
      expect(m.modelId).toBe(expectedModelId);
    });
  }

  test("resolves model without prefix using openai as default", () => {
    process.env.OPENAI_API_KEY = "test-key";
    const m = resolveModel("gpt-4o-mini");
    expect(m).toBeDefined();
    expect(m.modelId).toBe("gpt-4o-mini");
  });

  test("throws UnknownProviderError for unsupported provider", () => {
    let caught: unknown;
    expect(() => {
      try {
        resolveModel("nonexistent/some-model", {
          mycustom: { baseURL: "http://127.0.0.1:8080/v1" },
        });
      } catch (err) {
        caught = err;
        throw err;
      }
    }).toThrow(UnknownProviderError);

    expect(caught).toBeInstanceOf(Error);
    expect(caught).toBeInstanceOf(ProviderResolutionError);
    expect(caught).toBeInstanceOf(UnknownProviderError);
    const err = caught as UnknownProviderError;
    expect(err.name).toBe("UnknownProviderError");
    expect(err.provider).toBe("nonexistent");
    expect(err.supportedProviders).toContain("openai");
    expect(err.supportedProviders).toContain("mycustom");
    expect(err.message).toContain('Unknown provider "nonexistent".');
    expect(err.message).toContain("Supported providers:");
    expect(err.message).toContain("mycustom");
    expect(err.message).toContain('Run "ai-pipe --providers"');
  });

  test("throws MissingProviderEnvError when required API key env var is missing", () => {
    delete process.env.OPENAI_API_KEY;
    let caught: unknown;
    expect(() => {
      try {
        resolveModel("openai/gpt-4o");
      } catch (err) {
        caught = err;
        throw err;
      }
    }).toThrow(MissingProviderEnvError);

    expect(caught).toBeInstanceOf(Error);
    expect(caught).toBeInstanceOf(ProviderResolutionError);
    expect(caught).toBeInstanceOf(MissingProviderEnvError);
    const err = caught as MissingProviderEnvError;
    expect(err.name).toBe("MissingProviderEnvError");
    expect(err.missingVars).toEqual(["OPENAI_API_KEY"]);
    expect(err.message).toContain(
      "Missing required environment variable(s): OPENAI_API_KEY.",
    );
    expect(err.message).toContain("export OPENAI_API_KEY=<your-key>");
    expect(err.message).toContain("~/.ai-pipe/apiKeys.json");
  });

  test("throws MissingProviderEnvError with all missing vars for multi-var provider", () => {
    delete process.env.AWS_ACCESS_KEY_ID;
    delete process.env.AWS_SECRET_ACCESS_KEY;
    delete process.env.AWS_REGION;
    delete process.env.AWS_BEARER_TOKEN_BEDROCK;
    let caught: unknown;
    expect(() => {
      try {
        resolveModel("bedrock/anthropic.claude-sonnet-4-2025-02-19");
      } catch (err) {
        caught = err;
        throw err;
      }
    }).toThrow(MissingProviderEnvError);

    expect(caught).toBeInstanceOf(MissingProviderEnvError);
    const err = caught as MissingProviderEnvError;
    expect(err.missingVars).toEqual([
      "AWS_ACCESS_KEY_ID",
      "AWS_SECRET_ACCESS_KEY",
      "AWS_REGION",
    ]);
    expect(err.message).toContain("export AWS_ACCESS_KEY_ID=<your-key>");
    expect(err.message).toContain("export AWS_SECRET_ACCESS_KEY=<your-key>");
    expect(err.message).toContain("AWS_BEARER_TOKEN_BEDROCK + AWS_REGION");
    expect(err.message).toContain("SSO");
    expect(err.message).not.toContain("~/.ai-pipe/apiKeys.json");
  });

  test("throws MissingProviderEnvError with local base URL hint when AI_PIPE_LOCAL_BASE_URL is missing", () => {
    delete process.env.AI_PIPE_LOCAL_BASE_URL;
    let caught: unknown;
    expect(() => {
      try {
        resolveModel("local/private-model");
      } catch (err) {
        caught = err;
        throw err;
      }
    }).toThrow(MissingProviderEnvError);

    expect(caught).toBeInstanceOf(MissingProviderEnvError);
    const err = caught as MissingProviderEnvError;
    expect(err.missingVars).toEqual(["AI_PIPE_LOCAL_BASE_URL"]);
    expect(err.message).toContain(
      "export AI_PIPE_LOCAL_BASE_URL=http://127.0.0.1:8080/v1",
    );
  });
});

// ── Credential env aliases and apiKeys.json resolution ────────────────

const CREDENTIAL_PROVIDERS = [
  {
    id: "azure",
    model: "azure/test-deployment",
    aiPipeEnv: "AZURE_AI_API_KEY",
    sdkEnv: "AZURE_API_KEY",
  },
  {
    id: "togetherai",
    model: "togetherai/meta-llama/Llama-3.3-70b-Instruct",
    aiPipeEnv: "TOGETHERAI_API_KEY",
    sdkEnv: "TOGETHER_API_KEY",
  },
  {
    id: "huggingface",
    model: "huggingface/meta-llama/Llama-3.3-70b-Instruct",
    aiPipeEnv: "HF_TOKEN",
    sdkEnv: "HUGGINGFACE_API_KEY",
  },
] as const;

const CREDENTIAL_ENV_VARS = [
  ...CREDENTIAL_PROVIDERS.flatMap(({ aiPipeEnv, sdkEnv }) => [
    aiPipeEnv,
    sdkEnv,
  ]),
  "TOGETHER_AI_API_KEY",
  "AZURE_RESOURCE_NAME",
  "AZURE_BASE_URL",
] as const;

function clearCredentialEnv(): void {
  for (const envVar of CREDENTIAL_ENV_VARS) delete process.env[envVar];
}

interface CapturedRequest {
  url: string;
  headers: Headers;
}

async function captureModelRequest(
  model: ReturnType<typeof resolveModel>,
): Promise<CapturedRequest[]> {
  const requests: CapturedRequest[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (
    input: string | URL | Request,
    init?: RequestInit,
  ) => {
    const request = input instanceof Request ? input : undefined;
    requests.push({
      url: request?.url ?? String(input),
      headers: new Headers(init?.headers ?? request?.headers),
    });
    return Response.json(
      { error: { message: "captured request" } },
      { status: 401 },
    );
  }) as typeof fetch;
  let error: unknown;
  try {
    await model.doGenerate({
      prompt: [{ role: "user", content: [{ type: "text", text: "test" }] }],
    });
  } catch (caught) {
    error = caught;
  } finally {
    globalThis.fetch = originalFetch;
  }
  if (requests.length === 0 && error) throw error;
  return requests;
}

function requireRequest(requests: CapturedRequest[]): CapturedRequest {
  const request = requests[0];
  if (!request) throw new Error("expected provider to issue one request");
  return request;
}

function expectExplicitApiKey(
  request: CapturedRequest,
  provider: (typeof CREDENTIAL_PROVIDERS)[number]["id"],
  expectedKey: string,
): void {
  if (provider === "azure") {
    expect(request.headers.get("api-key")).toBe(expectedKey);
    expect(request.headers.get("authorization")).toBeNull();
  } else {
    expect(request.headers.get("authorization")).toBe(`Bearer ${expectedKey}`);
  }
}

describe("provider credential resolution", () => {
  const originalEnv = { ...process.env };

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  for (const provider of CREDENTIAL_PROVIDERS) {
    for (const envVar of [provider.aiPipeEnv, provider.sdkEnv]) {
      test(`${provider.id} sends explicit apiKey resolved from ${envVar}`, async () => {
        clearCredentialEnv();
        const key = `resolved-from-${envVar.toLowerCase()}`;
        process.env[envVar] = key;
        if (provider.id === "azure") {
          process.env.AZURE_BASE_URL = "https://azure.example.test/openai/v1";
        }

        const requests = await captureModelRequest(
          resolveModel(provider.model),
        );
        expect(requests).toHaveLength(1);
        expectExplicitApiKey(requireRequest(requests), provider.id, key);
      });
    }

    test(`${provider.id} accepts either env var without false missing-key errors`, () => {
      clearCredentialEnv();
      process.env[provider.aiPipeEnv] = "ai-pipe-name-key";
      expect(() => resolveModel(provider.model)).not.toThrow();

      clearCredentialEnv();
      process.env[provider.sdkEnv] = "sdk-name-key";
      expect(() => resolveModel(provider.model)).not.toThrow();
    });

    test(`${provider.id} reports missing key only when both env names are absent`, () => {
      clearCredentialEnv();
      let caught: unknown;
      try {
        resolveModel(provider.model);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(MissingProviderEnvError);
      expect(
        (caught as MissingProviderEnvError).missingVars.length,
      ).toBeGreaterThan(0);
    });

    test(`${provider.id} prefers the ai-pipe env key over the SDK env key`, async () => {
      clearCredentialEnv();
      process.env[provider.aiPipeEnv] = "ai-pipe-precedence-key";
      process.env[provider.sdkEnv] = "sdk-precedence-key";
      if (provider.id === "azure") {
        process.env.AZURE_BASE_URL = "https://azure.example.test/openai/v1";
      }

      const requests = await captureModelRequest(resolveModel(provider.model));
      expect(requests).toHaveLength(1);
      expectExplicitApiKey(
        requireRequest(requests),
        provider.id,
        "ai-pipe-precedence-key",
      );
    });
  }

  for (const { id, aiPipeEnv, sdkEnv } of CREDENTIAL_PROVIDERS) {
    test(`${id} reports ${sdkEnv} as the key in use when only it is set`, () => {
      clearCredentialEnv();
      expect(getProviderConfigEnvVar(id)).toBe(aiPipeEnv);
      process.env[sdkEnv] = "k";
      expect(getProviderConfigEnvVar(id)).toBe(sdkEnv);
      process.env[aiPipeEnv] = "k";
      expect(getProviderConfigEnvVar(id)).toBe(aiPipeEnv);
    });

    test(`${id} keeps a key from ${sdkEnv} over apiKeys.json`, () => {
      clearCredentialEnv();
      process.env[sdkEnv] = "from-env";
      expect(injectApiKeys({ apiKeys: { [id]: "from-config" } }).size).toBe(0);
      expect(process.env[sdkEnv]).toBe("from-env");
      expect(process.env[aiPipeEnv]).toBeUndefined();
    });
  }

  test("azure honors AZURE_RESOURCE_NAME when constructing the provider", async () => {
    clearCredentialEnv();
    process.env.AZURE_AI_API_KEY = "azure-resource-key";
    process.env.AZURE_RESOURCE_NAME = "team-resource";

    const requests = await captureModelRequest(
      resolveModel("azure/test-deployment"),
    );
    expect(requests).toHaveLength(1);
    expect(
      requireRequest(requests).url.startsWith(
        "https://team-resource.openai.azure.com/openai/v1/responses",
      ),
    ).toBe(true);
    expectExplicitApiKey(
      requireRequest(requests),
      "azure",
      "azure-resource-key",
    );
  });

  for (const provider of CREDENTIAL_PROVIDERS) {
    test(`${provider.id} uses the apiKeys.json key and passes it explicitly`, async () => {
      clearCredentialEnv();
      const dir = await mkdtemp(join(tmpdir(), "ai-pipe-provider-keys-"));
      try {
        const key = `api-keys-json-${provider.id}`;
        await Bun.write(
          join(dir, "apiKeys.json"),
          JSON.stringify({ [provider.id]: key }),
        );
        const config = await loadConfig(dir);
        expect(config.apiKeys).toEqual({ [provider.id]: key });
        const configuredEnvVar = getProviderConfigEnvVar(provider.id);
        expect(configuredEnvVar).not.toBeUndefined();
        expect(CREDENTIAL_ENV_VARS as readonly string[]).toContain(
          configuredEnvVar ?? "",
        );
        injectApiKeys(config);
        if (provider.id === "azure") {
          process.env.AZURE_BASE_URL = "https://azure.example.test/openai/v1";
        }

        const requests = await captureModelRequest(
          resolveModel(provider.model),
        );
        expect(requests).toHaveLength(1);
        expectExplicitApiKey(requireRequest(requests), provider.id, key);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });
  }

  test("azure apiKeys.json key works with AZURE_RESOURCE_NAME", async () => {
    clearCredentialEnv();
    const dir = await mkdtemp(join(tmpdir(), "ai-pipe-azure-resource-"));
    try {
      await Bun.write(
        join(dir, "apiKeys.json"),
        JSON.stringify({ azure: "azure-config-resource-key" }),
      );
      const config = await loadConfig(dir);
      injectApiKeys(config);
      process.env.AZURE_RESOURCE_NAME = "config-resource";

      const requests = await captureModelRequest(
        resolveModel("azure/test-deployment"),
      );
      expect(requests).toHaveLength(1);
      expect(
        requireRequest(requests).url.startsWith(
          "https://config-resource.openai.azure.com/openai/v1/responses",
        ),
      ).toBe(true);
      expectExplicitApiKey(
        requireRequest(requests),
        "azure",
        "azure-config-resource-key",
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("azure apiKeys.json key works with AZURE_BASE_URL", async () => {
    clearCredentialEnv();
    const dir = await mkdtemp(join(tmpdir(), "ai-pipe-azure-base-url-"));
    try {
      await Bun.write(
        join(dir, "apiKeys.json"),
        JSON.stringify({ azure: "azure-config-base-url-key" }),
      );
      const config = await loadConfig(dir);
      injectApiKeys(config);
      process.env.AZURE_BASE_URL = "https://azure-proxy.example.test/openai/v1";

      const requests = await captureModelRequest(
        resolveModel("azure/test-deployment"),
      );
      expect(requests).toHaveLength(1);
      expect(requireRequest(requests).url).toBe(
        "https://azure-proxy.example.test/openai/v1/responses",
      );
      expectExplicitApiKey(
        requireRequest(requests),
        "azure",
        "azure-config-base-url-key",
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("alternative credential sets", () => {
  const originalEnv = { ...process.env };
  afterEach(() => {
    process.env = { ...originalEnv };
  });

  test("any complete set satisfies the provider", () => {
    const missing = getMissingProviderEnvVars;
    const keys = { AWS_ACCESS_KEY_ID: "id", AWS_SECRET_ACCESS_KEY: "secret" };
    expect(missing("bedrock", { ...keys, AWS_REGION: "r" })).toEqual([]);
    expect(
      missing("bedrock", { AWS_BEARER_TOKEN_BEDROCK: "t", AWS_REGION: "r" }),
    ).toEqual([]);
    expect(missing("bedrock", keys)).toEqual(["AWS_REGION"]);
    expect(missing("bedrock", { AWS_BEARER_TOKEN_BEDROCK: "t" })).toEqual([
      "AWS_REGION",
    ]);
    expect(missing("bedrock", { AWS_REGION: "r" })).toEqual([
      "AWS_ACCESS_KEY_ID",
      "AWS_SECRET_ACCESS_KEY",
    ]);
    expect(missing("vertex", { GOOGLE_VERTEX_API_KEY: "k" })).toEqual([]);
    expect(missing("vertex", { GOOGLE_VERTEX_PROJECT: "p" })).toEqual([
      "GOOGLE_VERTEX_LOCATION",
    ]);
    expect(getProviderCredentialSets("openai")).toEqual([["OPENAI_API_KEY"]]);
  });

  test("bedrock sends the bearer token to the configured region", async () => {
    for (const name of [
      "AWS_ACCESS_KEY_ID",
      "AWS_SECRET_ACCESS_KEY",
      "AWS_ENDPOINT_URL",
      "AWS_ENDPOINT_URL_BEDROCK_RUNTIME",
    ])
      delete process.env[name];
    process.env.AWS_BEARER_TOKEN_BEDROCK = "bedrock-token";
    process.env.AWS_REGION = "eu-west-1";
    const request = requireRequest(
      await captureModelRequest(resolveModel("bedrock/test-model")),
    );
    expect(request.url).toStartWith(
      "https://bedrock-runtime.eu-west-1.amazonaws.com/",
    );
    expect(request.headers.get("authorization")).toBe("Bearer bedrock-token");
  });

  test("vertex sends an express-mode API key without project or location", async () => {
    delete process.env.GOOGLE_VERTEX_PROJECT;
    delete process.env.GOOGLE_VERTEX_LOCATION;
    process.env.GOOGLE_VERTEX_API_KEY = "vertex-key";
    const request = requireRequest(
      await captureModelRequest(resolveModel("vertex/gemini-test")),
    );
    expect(request.url).toStartWith("https://aiplatform.googleapis.com/");
    expect(request.headers.get("x-goog-api-key")).toBe("vertex-key");
  });

  test("vertex uses the project and location when the API key is blank", () => {
    process.env.GOOGLE_VERTEX_API_KEY = " ";
    process.env.GOOGLE_VERTEX_PROJECT = "team ";
    process.env.GOOGLE_VERTEX_LOCATION = "us-central1 ";
    const url =
      "https://us-central1-aiplatform.googleapis.com/v1beta1/projects/team/locations/us-central1/publishers/google";
    for (const model of [
      resolveModel("vertex/gemini-test"),
      resolveModel("vertex/gemini-test", undefined, globalThis.fetch),
    ]) {
      expect(model).toHaveProperty("config.baseURL", url);
    }
    expect(getModelCacheScope("vertex/gemini-test")?.endpoint).toBe(
      "GOOGLE_VERTEX_PROJECT=team\nGOOGLE_VERTEX_LOCATION=us-central1",
    );
  });

  test("providers without a single key take no apiKeys.json entry", () => {
    for (const provider of ["bedrock", "vertex"] as const) {
      expect(acceptsConfigApiKey(provider)).toBe(false);
      expect(getProviderConfigEnvVar(provider)).toBeUndefined();
    }
    expect(acceptsConfigApiKey("openai")).toBe(true);
  });

  test("image-only providers are unknown", () => {
    for (const provider of ["luma", "fal", "replicate"]) {
      expect(() => resolveModel(`${provider}/model`)).toThrow(
        UnknownProviderError,
      );
    }
  });
});

describe("cloud base URLs", () => {
  const originalEnv = { ...process.env };
  afterEach(() => {
    process.env = { ...originalEnv };
  });

  const RUNTIME = "AWS_ENDPOINT_URL_BEDROCK_RUNTIME";
  const PROXY = "https://proxy.test/v1";
  const cases: [string, Record<string, string>, string][] = [
    ["openai", { OPENAI_BASE_URL: "" }, "https://api.openai.com/v1/"],
    ["openai", { OPENAI_BASE_URL: "  " }, "https://api.openai.com/v1/"],
    ["openai", { OPENAI_BASE_URL: ` ${PROXY}// ` }, `${PROXY}/responses`],
    ["anthropic", { ANTHROPIC_BASE_URL: "" }, "https://api.anthropic.com/v1/"],
    ["anthropic", { ANTHROPIC_BASE_URL: `${PROXY}// ` }, `${PROXY}/messages`],
    [
      "azure",
      { AZURE_BASE_URL: "", AZURE_RESOURCE_NAME: "team" },
      "https://team.openai.azure.com/",
    ],
    ["azure", { AZURE_BASE_URL: `${PROXY}// ` }, `${PROXY}/responses`],
    [
      "bedrock",
      { AWS_ENDPOINT_URL: "", [RUNTIME]: "" },
      "https://bedrock-runtime.us-east-1.amazonaws.com/model/",
    ],
    ["bedrock", { AWS_ENDPOINT_URL: `${PROXY}// ` }, `${PROXY}/model/`],
    ["bedrock", { AWS_ENDPOINT_URL: PROXY, [RUNTIME]: "" }, `${PROXY}/model/`],
    [
      "bedrock",
      { AWS_ENDPOINT_URL: "https://other.test", [RUNTIME]: `${PROXY}/` },
      `${PROXY}/model/`,
    ],
  ];
  test.each(cases)("%s with %j requests %s", async (provider, env, url) => {
    for (const name of [
      "OPENAI_BASE_URL",
      "ANTHROPIC_BASE_URL",
      "AZURE_BASE_URL",
      "AZURE_RESOURCE_NAME",
      "AWS_ENDPOINT_URL",
      RUNTIME,
    ])
      delete process.env[name];
    Object.assign(process.env, {
      OPENAI_API_KEY: "k",
      ANTHROPIC_API_KEY: "k",
      AZURE_API_KEY: "k",
      AWS_BEARER_TOKEN_BEDROCK: "k",
      AWS_REGION: "us-east-1",
      ...env,
    });
    const requests = await captureModelRequest(resolveModel(`${provider}/m`));
    expect(requireRequest(requests).url).toStartWith(url);
  });
});

describe("cache scope", () => {
  const originalEnv = { ...process.env };
  afterEach(() => {
    process.env = { ...originalEnv };
  });

  test.each([
    ["openai", "OPENAI_BASE_URL"],
    ["anthropic", "ANTHROPIC_BASE_URL"],
    ["azure", "AZURE_BASE_URL"],
    ["azure", "AZURE_RESOURCE_NAME"],
    ["bedrock", "AWS_REGION"],
    ["bedrock", "AWS_ENDPOINT_URL"],
    ["bedrock", "AWS_ENDPOINT_URL_BEDROCK_RUNTIME"],
    ["vertex", "GOOGLE_VERTEX_PROJECT"],
    ["vertex", "GOOGLE_VERTEX_LOCATION"],
  ])("%s cache scope follows %s", (provider, envVar) => {
    delete process.env.GOOGLE_VERTEX_API_KEY;
    delete process.env[envVar];
    const unset = getModelCacheScope(`${provider}/m`)?.endpoint;
    process.env[envVar] = "one";
    const one = getModelCacheScope(`${provider}/m`)?.endpoint;
    process.env[envVar] = "two";
    const two = getModelCacheScope(`${provider}/m`)?.endpoint;
    expect(new Set([unset, one, two]).size).toBe(3);
    // Diagnostics and model listing must not see the cache-only identity.
    expect(getProviderEndpoint(provider)?.endpoint).toBeUndefined();
  });
});

describe("local model endpoints", () => {
  const originalEnv = { ...process.env };
  afterEach(() => {
    process.env = { ...originalEnv };
  });

  test("uses loopback defaults without API keys or cloud endpoint settings", () => {
    delete process.env.LM_STUDIO_BASE_URL;
    delete process.env.OLLAMA_HOST;
    expect(getModelEndpoint("lmstudio")).toBe("http://127.0.0.1:1234/v1");
    expect(getModelEndpoint("ollama")).toBe("http://127.0.0.1:11434");
    expect(getModelEndpoint("openai")).toBeUndefined();
    expect(resolveModel("lmstudio/owner/model").modelId).toBe("owner/model");
  });

  test("preserves bare Ollama host and port syntax", () => {
    process.env.OLLAMA_HOST = "localhost";
    expect(getModelEndpoint("ollama")).toBe("http://localhost:11434");
    process.env.OLLAMA_HOST = ":8080";
    expect(getModelEndpoint("ollama")).toBe("http://127.0.0.1:8080");
    process.env.OLLAMA_HOST = "localhost/proxy:123/ollama";
    expect(getModelEndpoint("ollama")).toBe(
      "http://localhost:11434/proxy:123/ollama",
    );
  });

  test("rejects invalid or credential-bearing endpoints without exposing the value", () => {
    delete process.env.AI_PIPE_LOCAL_BASE_URL;
    expect(() => registry.languageModel("local/model")).toThrow(
      "Set AI_PIPE_LOCAL_BASE_URL",
    );
    process.env.AI_PIPE_LOCAL_BASE_URL = "http://user:secret@localhost:8080/v1";
    expect(() => resolveModel("local/model")).toThrow(
      "AI_PIPE_LOCAL_BASE_URL must be an HTTP(S) base URL",
    );
  });

  test("routes configured local models to the matching endpoint and sends only its own token", async () => {
    const requests: Array<{
      path: string;
      auth: string | null;
      model: string;
    }> = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const path = new URL(request.url).pathname;
        const { model } = (await request.json()) as { model: string };
        requests.push({
          path,
          auth: request.headers.get("authorization"),
          model,
        });
        if (path === "/api/chat") {
          return Response.json({
            model,
            message: { role: "assistant", content: "works" },
            done: true,
            done_reason: "stop",
          });
        }
        return Response.json({
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: "works" },
              finish_reason: "stop",
            },
          ],
        });
      },
    });
    try {
      process.env.LM_STUDIO_BASE_URL = new URL("lm/v1/", server.url).href;
      process.env.AI_PIPE_LOCAL_BASE_URL = new URL(
        "custom/v1",
        server.url,
      ).href;
      process.env.OLLAMA_HOST = server.url.host;
      process.env.OPENAI_API_KEY = "cloud-only";
      process.env.LM_STUDIO_API_KEY = "lm-studio-only";
      delete process.env.AI_PIPE_LOCAL_API_KEY;
      for (const model of [
        "lmstudio/owner/model",
        "local/private-model",
        "ollama/native-model",
      ]) {
        const result = await generateText({
          model: resolveModel(model),
          prompt: "Smoke test",
          maxRetries: 0,
        });
        expect(result.text).toBe("works");
      }
      expect(requests).toEqual([
        {
          path: "/lm/v1/chat/completions",
          auth: "Bearer lm-studio-only",
          model: "owner/model",
        },
        {
          path: "/custom/v1/chat/completions",
          auth: null,
          model: "private-model",
        },
        { path: "/api/chat", auth: null, model: "native-model" },
      ]);
    } finally {
      await server.stop(true);
    }
  });
});
