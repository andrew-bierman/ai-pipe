import {
  afterAll,
  describe,
  expect,
  setDefaultTimeout,
  spyOn,
  test,
} from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { join } from "node:path";
import {
  ConfigSchema,
  getProviderDefaults,
  listRoles,
  loadConfig,
  loadRole,
  ProviderConfigSchema,
  resolveAlias,
} from "../config.ts";

// Starting a CLI process can take longer than the default 5 seconds on a busy machine.
setDefaultTimeout(30_000);

const uid = () => `${Date.now()}-${Math.random().toString(36).slice(2)}`;
const cacheDir = join(userInfo().homedir || homedir(), ".cache");
const tmpDir = join(cacheDir, `ai-pipe-config-tests-${uid()}`);
mkdirSync(tmpDir, { recursive: true });

afterAll(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});

function makeTmpDir(): string {
  const dir = join(tmpDir, `ai-cfg-${uid()}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

const CLI = join(import.meta.dir, "..", "index.ts");

const CLEAN_ENV = {
  OPENAI_API_KEY: "",
  ANTHROPIC_API_KEY: "",
  GOOGLE_GENERATIVE_AI_API_KEY: "",
  PERPLEXITY_API_KEY: "",
  XAI_API_KEY: "",
  MISTRAL_API_KEY: "",
  GROQ_API_KEY: "",
  DEEPSEEK_API_KEY: "",
  COHERE_API_KEY: "",
  OPENROUTER_API_KEY: "",
  AZURE_AI_API_KEY: "",
  TOGETHERAI_API_KEY: "",
  AWS_ACCESS_KEY_ID: "",
  AWS_SECRET_ACCESS_KEY: "",
  GOOGLE_VERTEX_PROJECT: "",
  GOOGLE_VERTEX_LOCATION: "",
  OLLAMA_HOST: "",
  HF_TOKEN: "",
};

async function runCLI(
  args: string[],
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const proc = Bun.spawn(["bun", CLI, ...args], {
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
      HOME: tmpDir,
      USERPROFILE: tmpDir,
      ...CLEAN_ENV,
    },
  });

  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);

  return { stdout, stderr, exitCode: await proc.exited };
}

async function captureConfigError(dir: string): Promise<Error> {
  try {
    await loadConfig(dir);
  } catch (err) {
    expect(err).toBeInstanceOf(Error);
    return err as Error;
  }
  throw new Error("Expected loadConfig to throw");
}

describe("ConfigSchema", () => {
  test("accepts empty object", () => {
    expect(ConfigSchema.parse({})).toEqual({});
  });

  test("keeps a custom provider's includeUsage and rejects a non-boolean", () => {
    const withUsage = <T>(includeUsage: T) => ({
      customProviders: { edge: { baseURL: "http://x/v1", includeUsage } },
    });
    expect(ConfigSchema.parse(withUsage(false))).toEqual(withUsage(false));
    expect(ConfigSchema.safeParse(withUsage("no")).success).toBe(false);
  });

  test("accepts full valid config", () => {
    const result = ConfigSchema.parse({
      model: "anthropic/claude-sonnet-4-5",
      system: "Be concise.",
      temperature: 0.7,
      maxOutputTokens: 500,
    });
    expect(result.model).toBe("anthropic/claude-sonnet-4-5");
    expect(result.system).toBe("Be concise.");
    expect(result.temperature).toBe(0.7);
    expect(result.maxOutputTokens).toBe(500);
  });

  test("accepts temperature at lower bound (0)", () => {
    expect(ConfigSchema.parse({ temperature: 0 }).temperature).toBe(0);
  });

  test("accepts temperature at upper bound (2)", () => {
    expect(ConfigSchema.parse({ temperature: 2 }).temperature).toBe(2);
  });

  test("accepts temperature at midpoint (1)", () => {
    expect(ConfigSchema.parse({ temperature: 1 }).temperature).toBe(1);
  });

  test("rejects temperature below 0", () => {
    expect(() => ConfigSchema.parse({ temperature: -0.1 })).toThrow();
  });

  test("rejects temperature above 2", () => {
    expect(() => ConfigSchema.parse({ temperature: 2.1 })).toThrow();
  });

  test("rejects non-number temperature", () => {
    expect(() => ConfigSchema.parse({ temperature: "hot" })).toThrow();
  });

  test("accepts maxOutputTokens = 1", () => {
    expect(ConfigSchema.parse({ maxOutputTokens: 1 }).maxOutputTokens).toBe(1);
  });

  test("rejects maxOutputTokens = 0", () => {
    expect(() => ConfigSchema.parse({ maxOutputTokens: 0 })).toThrow();
  });

  test("rejects negative maxOutputTokens", () => {
    expect(() => ConfigSchema.parse({ maxOutputTokens: -100 })).toThrow();
  });

  test("rejects float maxOutputTokens", () => {
    expect(() => ConfigSchema.parse({ maxOutputTokens: 99.5 })).toThrow();
  });

  test("rejects non-number maxOutputTokens", () => {
    expect(() => ConfigSchema.parse({ maxOutputTokens: "many" })).toThrow();
  });

  test("rejects non-string model", () => {
    expect(() => ConfigSchema.parse({ model: 123 })).toThrow();
  });

  test("rejects non-string system", () => {
    expect(() => ConfigSchema.parse({ system: true })).toThrow();
  });

  test("strips unknown properties", () => {
    const result = ConfigSchema.parse({
      model: "openai/gpt-4o",
      unknown: true,
    });
    expect((result as Record<string, unknown>).unknown).toBeUndefined();
  });

  test("does not accept apiKeys (moved to separate file)", () => {
    const result = ConfigSchema.parse({
      model: "openai/gpt-4o",
      apiKeys: { openai: "sk-test" },
    });
    expect((result as Record<string, unknown>).apiKeys).toBeUndefined();
  });
});

describe("loadConfig", () => {
  test("returns empty object when directory does not exist", async () => {
    const config = await loadConfig("/nonexistent/path/config-dir");
    expect(config).toEqual({});
  });

  test("returns empty object for empty directory", async () => {
    const dir = makeTmpDir();
    const config = await loadConfig(dir);
    expect(config).toEqual({});
  });

  test("loads config.json only", async () => {
    const dir = makeTmpDir();
    await Bun.write(
      join(dir, "config.json"),
      JSON.stringify({
        model: "anthropic/claude-sonnet-4-5",
        system: "Be concise.",
        temperature: 0.7,
        maxOutputTokens: 500,
      }),
    );

    const config = await loadConfig(dir);
    expect(config.model).toBe("anthropic/claude-sonnet-4-5");
    expect(config.system).toBe("Be concise.");
    expect(config.temperature).toBe(0.7);
    expect(config.maxOutputTokens).toBe(500);
    expect(config.apiKeys).toBeUndefined();
  });

  test("loads apiKeys.json only", async () => {
    const dir = makeTmpDir();
    await Bun.write(
      join(dir, "apiKeys.json"),
      JSON.stringify({ anthropic: "sk-ant-test", openai: "sk-test" }),
    );

    const config = await loadConfig(dir);
    expect(config.model).toBeUndefined();
    expect(config.apiKeys).toEqual({
      anthropic: "sk-ant-test",
      openai: "sk-test",
    });
  });

  test("loads both config.json and apiKeys.json", async () => {
    const dir = makeTmpDir();
    await Promise.all([
      Bun.write(
        join(dir, "config.json"),
        JSON.stringify({ model: "anthropic/claude-sonnet-4-5" }),
      ),
      Bun.write(
        join(dir, "apiKeys.json"),
        JSON.stringify({ anthropic: "sk-ant-test" }),
      ),
    ]);

    const config = await loadConfig(dir);
    expect(config.model).toBe("anthropic/claude-sonnet-4-5");
    expect(config.apiKeys).toEqual({ anthropic: "sk-ant-test" });
  });

  test("loads partial config.json (only model)", async () => {
    const dir = makeTmpDir();
    await Bun.write(
      join(dir, "config.json"),
      JSON.stringify({ model: "google/gemini-2.5-flash" }),
    );

    const config = await loadConfig(dir);
    expect(config.model).toBe("google/gemini-2.5-flash");
    expect(config.system).toBeUndefined();
    expect(config.temperature).toBeUndefined();
    expect(config.maxOutputTokens).toBeUndefined();
  });

  test("loads empty JSON object config.json", async () => {
    const dir = makeTmpDir();
    await Bun.write(join(dir, "config.json"), "{}");

    const config = await loadConfig(dir);
    expect(config).toEqual({});
  });

  test("throws on malformed JSON in config.json naming the file path", async () => {
    const dir = makeTmpDir();
    const configPath = join(dir, "config.json");
    // Trailing comma is a common malformed-JSON mistake
    await Bun.write(configPath, '{\n  "model": "openai/gpt-4o",\n}');

    const err = await captureConfigError(dir);
    expect(err.message).toContain(configPath);
    expect(err.message).toContain("JSON syntax error");
    expect(err.message).toMatch(/line \d+, column \d+/);
    expect(err.message).toContain("Property name must be a string literal");
  });

  test("throws on malformed JSON in apiKeys.json naming the file path", async () => {
    const dir = makeTmpDir();
    const apiKeysPath = join(dir, "apiKeys.json");
    await Bun.write(apiKeysPath, "not valid json");

    const err = await captureConfigError(dir);
    expect(err.message).toContain(apiKeysPath);
    expect(err.message).toContain("JSON syntax error");
  });

  test("throws on schema-invalid apiKeys.json naming the file path", async () => {
    const dir = makeTmpDir();
    const apiKeysPath = join(dir, "apiKeys.json");
    await Bun.write(apiKeysPath, JSON.stringify({ openai: 123 }));

    const err = await captureConfigError(dir);
    expect(err.message).toContain(apiKeysPath);
    expect(err.message).toContain("openai");
  });

  test("throws on zod-invalid config.json naming path and field (temperature out of range)", async () => {
    const dir = makeTmpDir();
    const configPath = join(dir, "config.json");
    await Bun.write(configPath, JSON.stringify({ temperature: 5 }));

    const err = await captureConfigError(dir);
    expect(err.message).toContain(configPath);
    expect(err.message).toContain("temperature");
  });

  test("throws on zod-invalid config.json naming path and field (bad type)", async () => {
    const dir = makeTmpDir();
    const configPath = join(dir, "config.json");
    await Bun.write(configPath, JSON.stringify({ model: 42 }));

    const err = await captureConfigError(dir);
    expect(err.message).toContain(configPath);
    expect(err.message).toContain("model");
  });

  test("throws on array JSON in config.json naming the file path", async () => {
    const dir = makeTmpDir();
    const configPath = join(dir, "config.json");
    await Bun.write(configPath, "[1, 2, 3]");

    const err = await captureConfigError(dir);
    expect(err.message).toContain(configPath);
  });

  test("skips unknown provider keys in apiKeys.json with a warning", async () => {
    const dir = makeTmpDir();
    const apiKeysPath = join(dir, "apiKeys.json");
    await Bun.write(apiKeysPath, JSON.stringify({ fakeprovider: "sk-test" }));
    const warn = spyOn(console, "warn").mockImplementation(() => {});

    try {
      const config = await loadConfig(dir);
      expect(config).toEqual({});
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0]?.[0])).toContain("fakeprovider");
      expect(String(warn.mock.calls[0]?.[0])).toContain(apiKeysPath);
    } finally {
      warn.mockRestore();
    }
  });

  test("keeps known provider keys while skipping unknown ones", async () => {
    const dir = makeTmpDir();
    const apiKeysPath = join(dir, "apiKeys.json");
    await Bun.write(
      apiKeysPath,
      JSON.stringify({ openai: "sk-good", fakeprovider: "sk-bad" }),
    );
    const warn = spyOn(console, "warn").mockImplementation(() => {});

    try {
      const config = await loadConfig(dir);
      expect(config.apiKeys).toEqual({ openai: "sk-good" });
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0]?.[0])).toContain("fakeprovider");
    } finally {
      warn.mockRestore();
    }
  });

  test("skips apiKeys.json entries that cannot be a single key", async () => {
    const dir = makeTmpDir();
    await Bun.write(
      join(dir, "apiKeys.json"),
      JSON.stringify({ openai: "sk-good", bedrock: "x", vertex: "y" }),
    );
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect((await loadConfig(dir)).apiKeys).toEqual({ openai: "sk-good" });
      expect(String(warn.mock.calls[0]?.[0])).toContain("bedrock, vertex");
    } finally {
      warn.mockRestore();
    }
  });

  test("valid apiKeys.json with all providers", async () => {
    const dir = makeTmpDir();
    const keys = {
      openai: "sk-1",
      anthropic: "sk-2",
      google: "sk-3",
      perplexity: "sk-4",
      xai: "sk-5",
      mistral: "sk-6",
      groq: "sk-7",
      deepseek: "sk-8",
      cohere: "sk-9",
      openrouter: "sk-10",
    };
    await Bun.write(join(dir, "apiKeys.json"), JSON.stringify(keys));

    const config = await loadConfig(dir);
    expect(config.apiKeys).toEqual(keys);
  });

  test("throws on invalid config.json even when apiKeys.json is valid", async () => {
    const dir = makeTmpDir();
    const configPath = join(dir, "config.json");
    await Promise.all([
      Bun.write(configPath, "bad json"),
      Bun.write(
        join(dir, "apiKeys.json"),
        JSON.stringify({ openai: "sk-test" }),
      ),
    ]);

    const err = await captureConfigError(dir);
    expect(err.message).toContain(configPath);
  });

  test("throws on malformed apiKeys.json even when config.json is valid", async () => {
    const dir = makeTmpDir();
    const apiKeysPath = join(dir, "apiKeys.json");
    await Promise.all([
      Bun.write(
        join(dir, "config.json"),
        JSON.stringify({ model: "openai/gpt-4o" }),
      ),
      Bun.write(apiKeysPath, "bad json"),
    ]);

    const err = await captureConfigError(dir);
    expect(err.message).toContain(apiKeysPath);
  });

  test("uses default directory when none specified", async () => {
    const config = await loadConfig(undefined);
    expect(config).toBeDefined();
  });
});

describe("CLI config errors", () => {
  test("fails on malformed config.json without falling back to defaults", async () => {
    const dir = makeTmpDir();
    const configPath = join(dir, "config.json");
    await Bun.write(
      configPath,
      '{\n  "model": "anthropic/claude-sonnet-4-5",\n}',
    );

    const { stdout, stderr, exitCode } = await runCLI(["-c", dir, "hello"]);

    expect(exitCode).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toContain(configPath);
    expect(stderr).toContain("JSON syntax error");
    expect(stderr).toMatch(/line \d+, column \d+/);
    expect(stderr).not.toContain("Missing required environment variable");
    expect(stderr).not.toContain("openai/gpt-4o");
  });

  test("fails on schema-invalid config.json without falling back to defaults", async () => {
    const dir = makeTmpDir();
    const configPath = join(dir, "config.json");
    await Bun.write(configPath, JSON.stringify({ temperature: 5 }));

    const { stdout, stderr, exitCode } = await runCLI(["-c", dir, "hello"]);

    expect(exitCode).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toContain(configPath);
    expect(stderr).toContain("temperature");
    expect(stderr).not.toContain("Missing required environment variable");
    expect(stderr).not.toContain("openai/gpt-4o");
  });

  test("config show reports malformed config.json path and syntax position", async () => {
    const dir = makeTmpDir();
    const configPath = join(dir, "config.json");
    await Bun.write(configPath, '{"model": "openai/gpt-4o",}');

    const { stdout, stderr, exitCode } = await runCLI([
      "-c",
      dir,
      "config",
      "show",
    ]);

    expect(exitCode).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toContain(configPath);
    expect(stderr).toContain("JSON syntax error");
    expect(stderr).toMatch(/line \d+, column \d+/);
  });

  test("config show rejects schema-invalid config.json naming path and field", async () => {
    const dir = makeTmpDir();
    const configPath = join(dir, "config.json");
    await Bun.write(configPath, JSON.stringify({ temperature: 5 }));

    const { stdout, stderr, exitCode } = await runCLI([
      "-c",
      dir,
      "config",
      "show",
    ]);

    expect(exitCode).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toContain(configPath);
    expect(stderr).toContain("temperature");
  });
});

// ── Roles ───────────────────────────────────────────────────────────────

describe("loadRole", () => {
  test("loads role with .md extension", async () => {
    const rolesTmpDir = join(tmpDir, `ai-roles-${uid()}`);
    const roleName = `test-role-${uid()}`;
    const roleContent = "You are a helpful assistant.";
    mkdirSync(join(rolesTmpDir, "roles"), { recursive: true });
    await Bun.write(join(rolesTmpDir, "roles", `${roleName}.md`), roleContent);

    const result = await loadRole(roleName, rolesTmpDir);
    expect(result).toBe(roleContent);

    rmSync(rolesTmpDir, { recursive: true });
  });

  test("strips .md extension from role name", async () => {
    const rolesTmpDir = join(tmpDir, `ai-roles-ext-${uid()}`);
    const roleName = `reviewer`;
    mkdirSync(join(rolesTmpDir, "roles"), { recursive: true });
    await Bun.write(
      join(rolesTmpDir, "roles", `${roleName}.md`),
      "Review code carefully.",
    );

    // Pass roleName with .md extension - should still work
    const result = await loadRole(`${roleName}.md`, rolesTmpDir);
    expect(result).toBe("Review code carefully.");

    rmSync(rolesTmpDir, { recursive: true });
  });

  test("returns null for non-existent role", async () => {
    const rolesTmpDir = makeTmpDir();
    const result = await loadRole("non-existent-role-xyz", rolesTmpDir);
    expect(result).toBeNull();

    rmSync(rolesTmpDir, { recursive: true });
  });

  test("prevents path traversal with ../", async () => {
    const rolesTmpDir = makeTmpDir();
    const result = await loadRole("../etc/passwd", rolesTmpDir);
    expect(result).toBeNull();

    rmSync(rolesTmpDir, { recursive: true });
  });

  test("prevents path traversal with absolute path", async () => {
    const rolesTmpDir = makeTmpDir();
    const result = await loadRole("/etc/passwd", rolesTmpDir);
    expect(result).toBeNull();

    rmSync(rolesTmpDir, { recursive: true });
  });

  test("returns null for empty role name", async () => {
    const rolesTmpDir = makeTmpDir();
    mkdirSync(join(rolesTmpDir, "roles"), { recursive: true });
    const result = await loadRole("", rolesTmpDir);
    expect(result).toBeNull();

    rmSync(rolesTmpDir, { recursive: true });
  });

  test("prevents path traversal with deeply nested ../", async () => {
    const rolesTmpDir = makeTmpDir();
    const result = await loadRole(
      "../../../../../../../etc/passwd",
      rolesTmpDir,
    );
    expect(result).toBeNull();
    rmSync(rolesTmpDir, { recursive: true });
  });

  test("handles role name with special characters", async () => {
    const rolesTmpDir = makeTmpDir();
    mkdirSync(join(rolesTmpDir, "roles"), { recursive: true });
    // A role name with dots and special chars (sanitized by basename)
    const result = await loadRole("some.role.name", rolesTmpDir);
    expect(result).toBeNull();
    rmSync(rolesTmpDir, { recursive: true });
  });

  test("handles role file with unicode content", async () => {
    const rolesTmpDir = join(tmpDir, `ai-roles-unicode-${uid()}`);
    mkdirSync(join(rolesTmpDir, "roles"), { recursive: true });
    const roleName = `unicode-${uid()}`;
    const roleContent = "You are a helpful assistant. \u2603 \u00e9l\u00e8ve.";
    await Bun.write(join(rolesTmpDir, "roles", `${roleName}.md`), roleContent);
    const result = await loadRole(roleName, rolesTmpDir);
    expect(result).toBe(roleContent);
    rmSync(rolesTmpDir, { recursive: true });
  });

  test("handles role with .MD extension (case insensitive strip)", async () => {
    const rolesTmpDir = join(tmpDir, `ai-roles-case-${uid()}`);
    mkdirSync(join(rolesTmpDir, "roles"), { recursive: true });
    const roleName = "CaseTest";
    await Bun.write(
      join(rolesTmpDir, "roles", `${roleName}.md`),
      "Case test content",
    );
    // Pass with uppercase .MD extension
    const result = await loadRole(`${roleName}.MD`, rolesTmpDir);
    expect(result).toBe("Case test content");
    rmSync(rolesTmpDir, { recursive: true });
  });
});

describe("listRoles", () => {
  test("returns empty array when roles directory does not exist", async () => {
    const rolesTmpDir = join(tmpDir, `ai-empty-roles-${uid()}`);
    mkdirSync(rolesTmpDir, { recursive: true });

    const result = await listRoles(rolesTmpDir);
    expect(Array.isArray(result)).toBe(true);
    expect(result).toEqual([]);

    rmSync(rolesTmpDir, { recursive: true });
  });

  test("lists only .md files and ignores other extensions", async () => {
    const rolesTmpDir = join(tmpDir, `ai-list-roles-${uid()}`);
    const roleName1 = `role1-${uid()}`;
    const roleName2 = `role2-${uid()}`;
    const roleNameTxt = `ignored-${uid()}`;
    mkdirSync(join(rolesTmpDir, "roles"), { recursive: true });

    await Bun.write(
      join(rolesTmpDir, "roles", `${roleName1}.md`),
      "Role 1 content",
    );
    await Bun.write(
      join(rolesTmpDir, "roles", `${roleName2}.md`),
      "Role 2 content",
    );
    // Add a .txt file that should be ignored
    await Bun.write(
      join(rolesTmpDir, "roles", `${roleNameTxt}.txt`),
      "This should be ignored",
    );

    const result = await listRoles(rolesTmpDir);
    expect(result).toContain(roleName1);
    expect(result).toContain(roleName2);
    expect(result).not.toContain(roleNameTxt);

    rmSync(rolesTmpDir, { recursive: true });
  });

  test("returns sorted roles", async () => {
    const rolesTmpDir = join(tmpDir, `ai-sorted-roles-${uid()}`);
    const roleNameA = `aaa-role-${uid()}`;
    const roleNameZ = `zzz-role-${uid()}`;
    mkdirSync(join(rolesTmpDir, "roles"), { recursive: true });

    await Bun.write(join(rolesTmpDir, "roles", `${roleNameZ}.md`), "Z role");
    await Bun.write(join(rolesTmpDir, "roles", `${roleNameA}.md`), "A role");

    const result = await listRoles(rolesTmpDir);
    const aIndex = result.indexOf(roleNameA);
    const zIndex = result.indexOf(roleNameZ);
    expect(aIndex).toBeLessThan(zIndex);

    rmSync(rolesTmpDir, { recursive: true });
  });

  test("returns empty array for nonexistent config directory", async () => {
    const result = await listRoles("/nonexistent/path/to/config");
    expect(result).toEqual([]);
  });

  test("returns unique role names (no duplicates)", async () => {
    const rolesTmpDir = join(tmpDir, `ai-unique-roles-${uid()}`);
    mkdirSync(join(rolesTmpDir, "roles"), { recursive: true });

    const roleName = `unique-role-${uid()}`;
    await Bun.write(join(rolesTmpDir, "roles", `${roleName}.md`), "Content");

    const result = await listRoles(rolesTmpDir);
    const count = result.filter((r) => r === roleName).length;
    expect(count).toBe(1);

    rmSync(rolesTmpDir, { recursive: true });
  });

  test("handles empty roles directory (exists but no files)", async () => {
    const rolesTmpDir = join(tmpDir, `ai-empty-roles-dir-${uid()}`);
    mkdirSync(join(rolesTmpDir, "roles"), { recursive: true });

    const result = await listRoles(rolesTmpDir);
    expect(result).toEqual([]);

    rmSync(rolesTmpDir, { recursive: true });
  });

  test("uses default directory when none specified", async () => {
    const result = await listRoles(undefined);
    expect(Array.isArray(result)).toBe(true);
  });
});

// ── ConfigSchema additional edge cases ───────────────────────────────────

describe("ConfigSchema edge cases", () => {
  test("accepts model as empty string", () => {
    const result = ConfigSchema.parse({ model: "" });
    expect(result.model).toBe("");
  });

  test("accepts system as empty string", () => {
    const result = ConfigSchema.parse({ system: "" });
    expect(result.system).toBe("");
  });

  test("accepts very large maxOutputTokens", () => {
    const result = ConfigSchema.parse({ maxOutputTokens: 1000000 });
    expect(result.maxOutputTokens).toBe(1000000);
  });

  test("rejects null", () => {
    expect(() => ConfigSchema.parse(null)).toThrow();
  });

  test("rejects string", () => {
    expect(() => ConfigSchema.parse("invalid")).toThrow();
  });

  test("rejects number", () => {
    expect(() => ConfigSchema.parse(42)).toThrow();
  });

  test("rejects array", () => {
    expect(() => ConfigSchema.parse([1, 2, 3])).toThrow();
  });
});

// ── Provider-specific config ─────────────────────────────────────────────

describe("ProviderConfigSchema", () => {
  test("accepts empty object", () => {
    expect(ProviderConfigSchema.parse({})).toEqual({});
  });

  test("accepts full valid provider config", () => {
    const result = ProviderConfigSchema.parse({
      model: "claude-sonnet-4-5",
      system: "You are Claude.",
      temperature: 0.5,
      maxOutputTokens: 4096,
    });
    expect(result.model).toBe("claude-sonnet-4-5");
    expect(result.system).toBe("You are Claude.");
    expect(result.temperature).toBe(0.5);
    expect(result.maxOutputTokens).toBe(4096);
  });

  test("accepts partial provider config (only temperature)", () => {
    const result = ProviderConfigSchema.parse({ temperature: 1.0 });
    expect(result.temperature).toBe(1.0);
    expect(result.model).toBeUndefined();
  });

  test("rejects temperature out of range", () => {
    expect(() => ProviderConfigSchema.parse({ temperature: 5.0 })).toThrow();
  });

  test("rejects negative maxOutputTokens", () => {
    expect(() => ProviderConfigSchema.parse({ maxOutputTokens: -1 })).toThrow();
  });
});

describe("ConfigSchema with providers", () => {
  test("accepts config with providers section", () => {
    const result = ConfigSchema.parse({
      model: "openai/gpt-4o",
      temperature: 0.7,
      providers: {
        anthropic: {
          model: "claude-sonnet-4-5",
          temperature: 0.5,
          maxOutputTokens: 4096,
          system: "You are Claude.",
        },
        openai: {
          temperature: 1.0,
        },
      },
    });
    expect(result.providers).toBeDefined();
    expect(result.providers?.anthropic?.temperature).toBe(0.5);
    expect(result.providers?.openai?.temperature).toBe(1.0);
  });

  test("accepts config without providers key (backward compatible)", () => {
    const result = ConfigSchema.parse({
      model: "openai/gpt-4o",
      temperature: 0.7,
    });
    expect(result.providers).toBeUndefined();
  });

  test("accepts empty providers object", () => {
    const result = ConfigSchema.parse({ providers: {} });
    expect(result.providers).toEqual({});
  });

  test("rejects providers with invalid temperature", () => {
    expect(() =>
      ConfigSchema.parse({
        providers: {
          openai: { temperature: 5.0 },
        },
      }),
    ).toThrow();
  });

  test("rejects providers with invalid maxOutputTokens", () => {
    expect(() =>
      ConfigSchema.parse({
        providers: {
          openai: { maxOutputTokens: -1 },
        },
      }),
    ).toThrow();
  });

  test("strips unknown properties from provider entries", () => {
    const result = ConfigSchema.parse({
      providers: {
        openai: { temperature: 0.5, unknownField: true },
      },
    });
    expect(
      (result.providers?.openai as Record<string, unknown>)?.unknownField,
    ).toBeUndefined();
  });
});

describe("getProviderDefaults", () => {
  test("returns provider-specific overrides when they exist", () => {
    const config = {
      model: "openai/gpt-4o",
      temperature: 0.7,
      providers: {
        anthropic: {
          temperature: 0.5,
          system: "You are Claude.",
        },
      },
    };
    const result = getProviderDefaults(config, "anthropic");
    expect(result.temperature).toBe(0.5);
    expect(result.system).toBe("You are Claude.");
  });

  test("returns empty object when provider is not in config", () => {
    const config = {
      model: "openai/gpt-4o",
      providers: {
        anthropic: { temperature: 0.5 },
      },
    };
    const result = getProviderDefaults(config, "openai");
    expect(result).toEqual({});
  });

  test("returns empty object when providers key is missing", () => {
    const config = { model: "openai/gpt-4o" };
    const result = getProviderDefaults(config, "anthropic");
    expect(result).toEqual({});
  });

  test("returns empty object for empty config", () => {
    const result = getProviderDefaults({}, "openai");
    expect(result).toEqual({});
  });

  test("returns correct overrides for multiple providers", () => {
    const config = {
      providers: {
        anthropic: { temperature: 0.5, model: "claude-sonnet-4-5" },
        openai: { temperature: 1.0 },
        ollama: { model: "llama3", temperature: 0.8 },
      },
    };
    expect(getProviderDefaults(config, "anthropic").temperature).toBe(0.5);
    expect(getProviderDefaults(config, "openai").temperature).toBe(1.0);
    expect(getProviderDefaults(config, "ollama").model).toBe("llama3");
  });
});

describe("loadConfig with providers", () => {
  test("loads config.json with providers section", async () => {
    const dir = makeTmpDir();
    await Bun.write(
      join(dir, "config.json"),
      JSON.stringify({
        model: "openai/gpt-4o",
        temperature: 0.7,
        providers: {
          anthropic: {
            model: "claude-sonnet-4-5",
            temperature: 0.5,
            system: "You are Claude.",
          },
          openai: {
            temperature: 1.0,
          },
        },
      }),
    );

    const config = await loadConfig(dir);
    expect(config.model).toBe("openai/gpt-4o");
    expect(config.providers?.anthropic?.temperature).toBe(0.5);
    expect(config.providers?.anthropic?.system).toBe("You are Claude.");
    expect(config.providers?.openai?.temperature).toBe(1.0);
  });

  test("throws on config.json with invalid provider section naming path and field", async () => {
    const dir = makeTmpDir();
    const configPath = join(dir, "config.json");
    await Bun.write(
      configPath,
      JSON.stringify({
        model: "openai/gpt-4o",
        providers: {
          openai: { temperature: 99 }, // out of range
        },
      }),
    );

    const err = await captureConfigError(dir);
    expect(err.message).toContain(configPath);
    expect(err.message).toContain("temperature");
  });

  test("loads config without providers key (backward compatible)", async () => {
    const dir = makeTmpDir();
    await Bun.write(
      join(dir, "config.json"),
      JSON.stringify({
        model: "anthropic/claude-sonnet-4-5",
        temperature: 0.7,
      }),
    );

    const config = await loadConfig(dir);
    expect(config.model).toBe("anthropic/claude-sonnet-4-5");
    expect(config.temperature).toBe(0.7);
    expect(config.providers).toBeUndefined();
  });
});

// ── Model Aliases ─────────────────────────────────────────────────────

describe("ConfigSchema with aliases", () => {
  test("accepts config with aliases field", () => {
    const result = ConfigSchema.parse({
      model: "claude",
      aliases: {
        claude: "anthropic/claude-sonnet-4-5",
        gpt: "openai/gpt-4o",
      },
    });
    expect(result.aliases).toBeDefined();
    expect(result.aliases?.claude).toBe("anthropic/claude-sonnet-4-5");
    expect(result.aliases?.gpt).toBe("openai/gpt-4o");
  });

  test("accepts config without aliases key (backward compatible)", () => {
    const result = ConfigSchema.parse({
      model: "openai/gpt-4o",
      temperature: 0.7,
    });
    expect(result.aliases).toBeUndefined();
  });

  test("accepts empty aliases object", () => {
    const result = ConfigSchema.parse({ aliases: {} });
    expect(result.aliases).toEqual({});
  });

  test("alias values can be any valid model string", () => {
    const result = ConfigSchema.parse({
      aliases: {
        short: "provider/some-long-model-id-v2.5",
        local: "ollama/llama3",
        bedrock: "bedrock/anthropic.claude-sonnet-4-2025-02-19",
      },
    });
    expect(result.aliases?.short).toBe("provider/some-long-model-id-v2.5");
    expect(result.aliases?.local).toBe("ollama/llama3");
    expect(result.aliases?.bedrock).toBe(
      "bedrock/anthropic.claude-sonnet-4-2025-02-19",
    );
  });

  test("rejects non-string alias values", () => {
    expect(() =>
      ConfigSchema.parse({
        aliases: { claude: 123 },
      }),
    ).toThrow();
  });

  test("rejects non-string alias keys with non-string values", () => {
    expect(() =>
      ConfigSchema.parse({
        aliases: { claude: true },
      }),
    ).toThrow();
  });
});

describe("resolveAlias", () => {
  test("returns the target when alias matches", () => {
    const config = {
      aliases: {
        claude: "anthropic/claude-sonnet-4-5",
        gpt: "openai/gpt-4o",
      },
    };
    expect(resolveAlias(config, "claude")).toBe("anthropic/claude-sonnet-4-5");
    expect(resolveAlias(config, "gpt")).toBe("openai/gpt-4o");
  });

  test("returns the input unchanged when no alias matches", () => {
    const config = {
      aliases: {
        claude: "anthropic/claude-sonnet-4-5",
      },
    };
    expect(resolveAlias(config, "openai/gpt-4o")).toBe("openai/gpt-4o");
    expect(resolveAlias(config, "unknown-model")).toBe("unknown-model");
  });

  test("returns input when config has no aliases", () => {
    const config = {};
    expect(resolveAlias(config, "claude")).toBe("claude");
    expect(resolveAlias(config, "openai/gpt-4o")).toBe("openai/gpt-4o");
  });

  test("returns input when aliases is undefined", () => {
    const config = { aliases: undefined };
    expect(resolveAlias(config, "claude")).toBe("claude");
  });

  test("returns input when aliases is empty object", () => {
    const config = { aliases: {} };
    expect(resolveAlias(config, "claude")).toBe("claude");
  });

  test("alias keys are case-sensitive", () => {
    const config = {
      aliases: {
        claude: "anthropic/claude-sonnet-4-5",
      },
    };
    expect(resolveAlias(config, "Claude")).toBe("Claude");
    expect(resolveAlias(config, "CLAUDE")).toBe("CLAUDE");
  });

  test("resolves aliases that point to other aliases", () => {
    const aliases = { a: "b", b: "openai/gpt-4o" };
    expect(resolveAlias({ aliases }, "a")).toBe("openai/gpt-4o");
  });

  test("throws on an alias cycle but tolerates an identity alias", () => {
    const aliases = { a: "b", b: "a", same: "same" };
    expect(() => resolveAlias({ aliases }, "a")).toThrow("a -> b -> a");
    expect(resolveAlias({ aliases }, "same")).toBe("same");
  });

  test("uses providers.<id>.model for a bare provider name", () => {
    const config = {
      aliases: { claude: "anthropic" },
      providers: {
        anthropic: { model: "claude-sonnet-4-5" },
        openai: { model: "openai/gpt-4o-mini" },
        groq: { temperature: 0.5 },
      },
    };
    expect(resolveAlias(config, "claude")).toBe("anthropic/claude-sonnet-4-5");
    expect(resolveAlias(config, "openai")).toBe("openai/gpt-4o-mini");
    expect(resolveAlias(config, "groq")).toBe("groq");
    expect(resolveAlias(config, "openai/o1")).toBe("openai/o1");
  });

  test.each([
    ["gemma4-e2b", "ollama/gemma4:e2b"],
    ["gemma4-e4b", "ollama/gemma4:e4b"],
    ["gemma4-12b", "ollama/gemma4:12b"],
    ["gemma4-26b-moe", "ollama/gemma4:26b"],
    ["gemma4-31b", "ollama/gemma4:31b"],
  ])("resolves the built-in preset %s", (name, expected) => {
    expect(resolveAlias({}, name)).toBe(expected);
    expect(resolveAlias({ aliases: { mine: name } }, "mine")).toBe(expected);
  });

  test("prefers a user alias over a built-in preset", () => {
    const aliases = { "gemma4-e4b": "openai/gpt-4o" };
    expect(resolveAlias({ aliases }, "gemma4-e4b")).toBe("openai/gpt-4o");
    expect(resolveAlias({ aliases }, "gemma4-e2b")).toBe("ollama/gemma4:e2b");
  });

  test("detects a cycle through a user alias that shadows a preset", () => {
    const aliases = { "gemma4-e4b": "mine", mine: "gemma4-e4b" };
    expect(() => resolveAlias({ aliases }, "mine")).toThrow("form a cycle");
  });

  test("does not resolve inherited object properties as presets", () => {
    expect(resolveAlias({}, "toString")).toBe("toString");
  });

  test("handles alias with special characters in value", () => {
    const config = {
      aliases: {
        bedrock: "bedrock/anthropic.claude-sonnet-4-2025-02-19",
      },
    };
    expect(resolveAlias(config, "bedrock")).toBe(
      "bedrock/anthropic.claude-sonnet-4-2025-02-19",
    );
  });
});

describe("loadConfig with aliases", () => {
  test("rejects an alias cycle naming the file", async () => {
    const dir = makeTmpDir();
    await Bun.write(
      join(dir, "config.json"),
      JSON.stringify({ aliases: { a: "b", b: "a" } }),
    );
    const err = await captureConfigError(dir);
    expect(err.message).toContain(join(dir, "config.json"));
    expect(err.message).toContain("cycle");
  });

  test("loads config.json with aliases section", async () => {
    const dir = makeTmpDir();
    await Bun.write(
      join(dir, "config.json"),
      JSON.stringify({
        model: "claude",
        aliases: {
          claude: "anthropic/claude-sonnet-4-5",
          gpt: "openai/gpt-4o",
          gemini: "google/gemini-2.5-flash",
        },
      }),
    );

    const config = await loadConfig(dir);
    expect(config.model).toBe("claude");
    expect(config.aliases?.claude).toBe("anthropic/claude-sonnet-4-5");
    expect(config.aliases?.gpt).toBe("openai/gpt-4o");
    expect(config.aliases?.gemini).toBe("google/gemini-2.5-flash");
  });

  test("loads config without aliases key (backward compatible)", async () => {
    const dir = makeTmpDir();
    await Bun.write(
      join(dir, "config.json"),
      JSON.stringify({
        model: "anthropic/claude-sonnet-4-5",
        temperature: 0.7,
      }),
    );

    const config = await loadConfig(dir);
    expect(config.model).toBe("anthropic/claude-sonnet-4-5");
    expect(config.aliases).toBeUndefined();
  });
});
