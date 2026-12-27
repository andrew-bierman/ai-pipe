import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pkg from "../../package.json";

// Starting a process can take longer than the default 5 seconds on a busy machine.
setDefaultTimeout(30_000);

const CLI = join(import.meta.dir, "..", "index.ts");
const tmpDir = tmpdir();
const uid = () => `${Date.now()}-${Math.random().toString(36).slice(2)}`;

function makeTmpDir(): string {
  const dir = join(tmpDir, `ai-cfg-${uid()}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

const testHome = makeTmpDir();

// Stands in for the provider APIs so no test sends a request off this machine.
const apiRequests: Headers[] = [];
const fakeApi = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(request) {
    apiRequests.push(new Headers(request.headers));
    return Response.json({ error: { message: "bad key" } }, { status: 401 });
  },
});

afterAll(async () => {
  await fakeApi.stop(true);
  rmSync(testHome, { recursive: true, force: true });
});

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
  opts?: { stdin?: string; env?: Record<string, string> },
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const proc = Bun.spawn(["bun", CLI, ...args], {
    stdin: opts?.stdin ? new Blob([opts.stdin]) : undefined,
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
      HOME: testHome,
      USERPROFILE: testHome,
      OPENAI_BASE_URL: `${fakeApi.url}openai`,
      ANTHROPIC_BASE_URL: `${fakeApi.url}anthropic`,
      ...opts?.env,
    },
  });

  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);

  const exitCode = await proc.exited;
  return { stdout, stderr, exitCode };
}

// ── Help & Version ─────────────────────────────────────────────────────

describe("CLI: help and version", () => {
  test("prints help with --help", async () => {
    const { stdout, exitCode } = await runCLI(["--help"]);
    // citty renders help as "USAGE ai-pipe [OPTIONS]"
    expect(stdout).toContain("USAGE");
    expect(stdout).toContain("ai-pipe");
    expect(exitCode).toBe(0);
  });

  test("prints help with -h", async () => {
    const { stdout, exitCode } = await runCLI(["-h"]);
    expect(stdout).toContain("USAGE");
    expect(stdout).toContain("ai-pipe");
    expect(exitCode).toBe(0);
  });

  test("help contains all flags", async () => {
    const { stdout } = await runCLI(["--help"]);
    // citty uses camelCase for multi-word flags (e.g. --maxOutputTokens)
    for (const flag of [
      "--model",
      "--system",
      "--file",
      "--json",
      "--no-stream",
      "--temperature",
      "--maxOutputTokens",
      "--config",
      "--providers",
      "--completions",
    ]) {
      expect(stdout).toContain(flag);
    }
  });

  test("prints version with --version", async () => {
    const { stdout, exitCode } = await runCLI(["--version"]);
    expect(stdout.trim()).toBe(pkg.version);
    expect(exitCode).toBe(0);
  });
});

// ── Provider Validation ────────────────────────────────────────────────

describe("CLI: provider validation", () => {
  test("errors on unknown provider", async () => {
    const { stderr, exitCode } = await runCLI(
      ["-m", "fakeprovider/model", "hello"],
      { env: CLEAN_ENV },
    );
    expect(stderr).toContain('Unknown provider "fakeprovider"');
    expect(stderr).toContain("Supported providers:");
    expect(exitCode).toBe(1);
  });

  test("lists all providers in error message", async () => {
    const { stderr } = await runCLI(["-m", "bad/model", "hello"], {
      env: CLEAN_ENV,
    });
    for (const p of [
      "openai",
      "anthropic",
      "google",
      "perplexity",
      "xai",
      "mistral",
      "groq",
      "deepseek",
      "cohere",
    ]) {
      expect(stderr).toContain(p);
    }
  });
});

// ── API Key Validation (all 9 providers) ───────────────────────────────

describe("CLI: API key validation", () => {
  const cases = [
    { provider: "openai", model: "openai/gpt-4o", envVar: "OPENAI_API_KEY" },
    {
      provider: "anthropic",
      model: "anthropic/claude-sonnet-4-5",
      envVar: "ANTHROPIC_API_KEY",
    },
    {
      provider: "google",
      model: "google/gemini-2.5-flash",
      envVar: "GOOGLE_GENERATIVE_AI_API_KEY",
    },
    {
      provider: "perplexity",
      model: "perplexity/sonar",
      envVar: "PERPLEXITY_API_KEY",
    },
    { provider: "xai", model: "xai/grok-3", envVar: "XAI_API_KEY" },
    {
      provider: "mistral",
      model: "mistral/mistral-large-latest",
      envVar: "MISTRAL_API_KEY",
    },
    {
      provider: "groq",
      model: "groq/llama-3.3-70b-versatile",
      envVar: "GROQ_API_KEY",
    },
    {
      provider: "deepseek",
      model: "deepseek/deepseek-chat",
      envVar: "DEEPSEEK_API_KEY",
    },
    {
      provider: "cohere",
      model: "cohere/command-r-plus",
      envVar: "COHERE_API_KEY",
    },
  ];

  for (const { provider, model, envVar } of cases) {
    test(`errors on missing ${provider} API key`, async () => {
      const { stderr, exitCode } = await runCLI(["-m", model, "hello"], {
        env: CLEAN_ENV,
      });
      expect(stderr).toContain("Missing required environment variable");
      expect(stderr).toContain(envVar);
      expect(exitCode).toBe(1);
    });
  }
});

// ── Model Defaulting ───────────────────────────────────────────────────

describe("CLI: model defaulting", () => {
  test("model defaults to openai when no prefix", async () => {
    const { stderr, exitCode } = await runCLI(["-m", "gpt-4o-mini", "hello"], {
      env: CLEAN_ENV,
    });
    expect(stderr).toContain("OPENAI_API_KEY");
    expect(exitCode).toBe(1);
  });

  test("defaults to openai/gpt-4o when no -m flag at all", async () => {
    const { stderr, exitCode } = await runCLI(["hello"], { env: CLEAN_ENV });
    expect(stderr).toContain("OPENAI_API_KEY");
    expect(exitCode).toBe(1);
  });
});

// ── Short Flags ────────────────────────────────────────────────────────

describe("CLI: short flags", () => {
  test("-m sets model", async () => {
    const { stderr, exitCode } = await runCLI(
      ["-m", "anthropic/claude-sonnet-4-5", "hello"],
      { env: CLEAN_ENV },
    );
    expect(stderr).toContain("ANTHROPIC_API_KEY");
    expect(exitCode).toBe(1);
  });

  test("-s sets system prompt (reaches API key check)", async () => {
    const { stderr, exitCode } = await runCLI(
      ["-s", "you are a poet", "hello"],
      { env: CLEAN_ENV },
    );
    expect(stderr).toContain("Missing required environment variable");
    expect(exitCode).toBe(1);
  });
});

// ── Config Directory ───────────────────────────────────────────────────

describe("CLI: config directory", () => {
  test("uses config directory when specified with -c", async () => {
    const dir = makeTmpDir();
    await Bun.write(
      join(dir, "config.json"),
      JSON.stringify({ model: "fakeprovider/model" }),
    );

    const { stderr, exitCode } = await runCLI(["-c", dir, "hello"], {
      env: CLEAN_ENV,
    });
    expect(stderr).toContain('Unknown provider "fakeprovider"');
    expect(exitCode).toBe(1);
  });

  test("CLI flag overrides config directory model", async () => {
    const dir = makeTmpDir();
    await Bun.write(
      join(dir, "config.json"),
      JSON.stringify({ model: "openai/gpt-4o" }),
    );

    const { stderr, exitCode } = await runCLI(
      ["-c", dir, "-m", "badprovider/model", "hello"],
      { env: { ...CLEAN_ENV, OPENAI_API_KEY: "fake" } },
    );
    expect(stderr).toContain('Unknown provider "badprovider"');
    expect(exitCode).toBe(1);
  });

  test("ignores missing config directory gracefully", async () => {
    const { stderr, exitCode } = await runCLI(
      ["-c", "/nonexistent/config-dir", "hello"],
      { env: CLEAN_ENV },
    );
    // Should get to API key error, not config directory error
    expect(stderr).toContain("Missing required environment variable");
    expect(exitCode).toBe(1);
  });

  test("fails loudly on malformed config.json naming the file path", async () => {
    const dir = makeTmpDir();
    const configPath = join(dir, "config.json");
    await Bun.write(configPath, '{"model": "openai/gpt-4o",}');

    const { stderr, exitCode } = await runCLI(["-c", dir, "hello"], {
      env: CLEAN_ENV,
    });
    expect(exitCode).toBe(1);
    expect(stderr).toContain(configPath);
    expect(stderr).not.toContain("Missing required environment variable");
  });

  test("fails loudly on schema-invalid config.json naming path and field", async () => {
    const dir = makeTmpDir();
    const configPath = join(dir, "config.json");
    await Bun.write(configPath, JSON.stringify({ temperature: 5 }));

    const { stderr, exitCode } = await runCLI(["-c", dir, "hello"], {
      env: CLEAN_ENV,
    });
    expect(exitCode).toBe(1);
    expect(stderr).toContain(configPath);
    expect(stderr).toContain("temperature");
    expect(stderr).not.toContain("Missing required environment variable");
  });

  test("apiKeys.json provides API key (bypasses missing key error)", async () => {
    const dir = makeTmpDir();
    await Promise.all([
      Bun.write(
        join(dir, "config.json"),
        JSON.stringify({ model: "openai/gpt-4o" }),
      ),
      Bun.write(
        join(dir, "apiKeys.json"),
        JSON.stringify({ openai: "sk-fake-config-key" }),
      ),
    ]);

    const { stderr, exitCode } = await runCLI(["-c", dir, "hello"], {
      env: CLEAN_ENV,
    });
    expect(apiRequests.at(-1)?.get("authorization")).toBe(
      "Bearer sk-fake-config-key",
    );
    expect(stderr).toContain("Invalid API key");
    expect(exitCode).toBe(1);
  });

  test("env var takes precedence over apiKeys.json", async () => {
    const dir = makeTmpDir();
    await Promise.all([
      Bun.write(
        join(dir, "config.json"),
        JSON.stringify({ model: "anthropic/claude-sonnet-4-5" }),
      ),
      Bun.write(
        join(dir, "apiKeys.json"),
        JSON.stringify({ anthropic: "sk-config-key" }),
      ),
    ]);

    const { stderr } = await runCLI(["-c", dir, "hello"], {
      env: { ...CLEAN_ENV, ANTHROPIC_API_KEY: "sk-env-key" },
    });
    expect(apiRequests.at(-1)?.get("x-api-key")).toBe("sk-env-key");
    expect(stderr).toContain("Invalid API key");
  });
});

// ── --providers ────────────────────────────────────────────────────────

describe("CLI: --providers flag", () => {
  test("lists all providers", async () => {
    const { stdout, exitCode } = await runCLI(["--providers"]);
    expect(stdout).toContain("Provider");
    expect(stdout).toContain("Env Variable");
    expect(stdout).toContain("Status");
    for (const p of [
      "openai",
      "anthropic",
      "google",
      "perplexity",
      "xai",
      "mistral",
      "groq",
      "deepseek",
      "cohere",
    ]) {
      expect(stdout).toContain(p);
    }
    expect(exitCode).toBe(0);
  });

  test("shows ✓ set when API key is present", async () => {
    const { stdout } = await runCLI(["--providers"], {
      env: { OPENAI_API_KEY: "sk-test" },
    });
    expect(stdout).toContain("✓ set");
  });

  test("shows ✗ missing when API key is absent", async () => {
    const { stdout } = await runCLI(["--providers"], {
      env: CLEAN_ENV,
    });
    expect(stdout).toContain("✗ missing");
  });
});

// ── --markdown ─────────────────────────────────────────────────────────

describe("CLI: --markdown flag", () => {
  test("--markdown appears in help", async () => {
    const { stdout } = await runCLI(["--help"]);
    expect(stdout).toContain("--markdown");
  });

  test("--markdown without API key reaches API key check", async () => {
    const { stderr, exitCode } = await runCLI(["--markdown", "hello"], {
      env: CLEAN_ENV,
    });
    expect(stderr).toContain("Missing required environment variable");
    expect(exitCode).toBe(1);
  });
});

// ── --completions ──────────────────────────────────────────────────────

describe("CLI: --completions flag", () => {
  test("generates bash completions", async () => {
    const { stdout, exitCode } = await runCLI(["--completions", "bash"]);
    expect(stdout).toContain("_ai_pipe_completions");
    expect(stdout).toContain("complete -F");
    expect(exitCode).toBe(0);
  });

  test("generates zsh completions", async () => {
    const { stdout, exitCode } = await runCLI(["--completions", "zsh"]);
    expect(stdout).toContain("compdef _ai_pipe ai-pipe");
    expect(exitCode).toBe(0);
  });

  test("generates fish completions", async () => {
    const { stdout, exitCode } = await runCLI(["--completions", "fish"]);
    expect(stdout).toContain("complete -c ai-pipe");
    expect(exitCode).toBe(0);
  });

  test("errors on unknown shell", async () => {
    const { stderr, exitCode } = await runCLI(["--completions", "powershell"]);
    expect(stderr).toContain('Unknown shell "powershell"');
    expect(exitCode).toBe(1);
  });
});

// ── Stdin Handling ─────────────────────────────────────────────────────

describe("CLI: stdin handling", () => {
  test("reads stdin when piped", async () => {
    const { stderr, exitCode } = await runCLI([], {
      stdin: "hello from stdin",
      env: CLEAN_ENV,
    });
    expect(stderr).toContain("Missing required environment variable");
    expect(exitCode).toBe(1);
  });

  test("blank piped stdin without a prompt is an error, not help text", async () => {
    const { stdout, stderr, exitCode } = await runCLI([], {
      stdin: "  \n\n",
      env: CLEAN_ENV,
    });
    expect(stderr).toContain("No prompt");
    expect(stdout).not.toContain("USAGE");
    expect(exitCode).toBe(1);
  });

  test("combines stdin with arg prompt", async () => {
    const { stderr, exitCode } = await runCLI(["review this"], {
      stdin: "const x = 1;",
      env: CLEAN_ENV,
    });
    expect(stderr).toContain("Missing required environment variable");
    expect(exitCode).toBe(1);
  });
});

// ── File Attachments ──────────────────────────────────────────────────

describe("CLI: file attachments", () => {
  test("--file appears in help", async () => {
    const { stdout } = await runCLI(["--help"]);
    expect(stdout).toContain("--file");
    expect(stdout).toContain("-f");
  });

  test("-f with nonexistent file errors to stderr", async () => {
    const { stderr, exitCode } = await runCLI(
      ["-f", "/nonexistent/file.txt", "hello"],
      { env: CLEAN_ENV },
    );
    expect(stderr).toContain("File not found");
    expect(exitCode).toBe(1);
  });

  test("-f with valid file reaches API key check", async () => {
    const path = join(tmpDir, `cli-test-${uid()}.txt`);
    await Bun.write(path, "file content");
    const { stderr, exitCode } = await runCLI(["-f", path, "review this"], {
      env: CLEAN_ENV,
    });
    expect(stderr).toContain("Missing required environment variable");
    expect(exitCode).toBe(1);
  });

  test("multiple -f flags accepted", async () => {
    const path1 = join(tmpDir, `cli-test-${uid()}-a.txt`);
    const path2 = join(tmpDir, `cli-test-${uid()}-b.txt`);
    await Bun.write(path1, "file one");
    await Bun.write(path2, "file two");
    const { stderr, exitCode } = await runCLI(
      ["-f", path1, "-f", path2, "review"],
      { env: CLEAN_ENV },
    );
    expect(stderr).toContain("Missing required environment variable");
    expect(exitCode).toBe(1);
  });

  test("-f combined with stdin", async () => {
    const path = join(tmpDir, `cli-test-${uid()}.txt`);
    await Bun.write(path, "file content");
    const { stderr, exitCode } = await runCLI(["-f", path, "review"], {
      stdin: "stdin content",
      env: CLEAN_ENV,
    });
    expect(stderr).toContain("Missing required environment variable");
    expect(exitCode).toBe(1);
  });

  test("-f alone (no prompt, no stdin) reaches API key check", async () => {
    const path = join(tmpDir, `cli-test-${uid()}.txt`);
    await Bun.write(path, "file content");
    const { stderr, exitCode } = await runCLI(["-f", path], { env: CLEAN_ENV });
    expect(stderr).toContain("Missing required environment variable");
    expect(exitCode).toBe(1);
  });
});

// ── Multi-Word Prompts ─────────────────────────────────────────────────

describe("CLI: prompt joining", () => {
  test("joins multiple words into prompt", async () => {
    const { stderr, exitCode } = await runCLI(
      ["explain", "monads", "in", "one", "sentence"],
      { env: CLEAN_ENV },
    );
    // Reaches API key check, meaning prompt was successfully constructed
    expect(stderr).toContain("Missing required environment variable");
    expect(exitCode).toBe(1);
  });
});

// ── Errors to stderr ───────────────────────────────────────────────────

describe("CLI: errors go to stderr", () => {
  test("API key error goes to stderr, not stdout", async () => {
    const { stdout, stderr, exitCode } = await runCLI(["hello"], {
      env: CLEAN_ENV,
    });
    expect(stdout).toBe("");
    expect(stderr).toContain("Error:");
    expect(exitCode).toBe(1);
  });

  test("unknown provider error goes to stderr", async () => {
    const { stdout, stderr, exitCode } = await runCLI(
      ["-m", "bad/model", "hello"],
      { env: CLEAN_ENV },
    );
    expect(stdout).toBe("");
    expect(stderr).toContain("Error:");
    expect(stderr).toContain('Unknown provider "bad"');
    expect(exitCode).toBe(1);
  });

  test("unsupported shell error goes to stderr with clean stdout", async () => {
    const { stdout, stderr, exitCode } = await runCLI([
      "--completions",
      "powershell",
    ]);
    expect(stdout).toBe("");
    expect(stderr).toContain("Error:");
    expect(stderr).toContain('Unknown shell "powershell"');
    expect(exitCode).toBe(1);
  });

  test("missing provider env error goes to stderr with clean stdout", async () => {
    const { stdout, stderr, exitCode } = await runCLI(
      ["-m", "openai/gpt-4o", "hello"],
      { env: CLEAN_ENV },
    );
    expect(stdout).toBe("");
    expect(stderr).toContain("Error:");
    expect(stderr).toContain("Missing required environment variable");
    expect(exitCode).toBe(1);
  });
});

// ── Verbose Diagnostics ────────────────────────────────────────────────

describe("CLI: --verbose diagnostics", () => {
  test("emits redacted config and provider diagnostics to stderr only when --verbose is passed", async () => {
    const cfgDir = makeTmpDir();
    const secretKey = "sk-test-secret-value-must-not-leak";
    await Bun.write(
      join(cfgDir, "config.json"),
      JSON.stringify({
        aliases: { fast: "openai/gpt-4o-mini" },
      }),
    );
    await Bun.write(
      join(cfgDir, "apiKeys.json"),
      JSON.stringify({ openai: secretKey }),
    );

    try {
      const verboseResult = await runCLI(
        [
          "--verbose",
          "-c",
          cfgDir,
          "-m",
          "fast",
          "--no-stream",
          "--retries",
          "0",
          "hello",
        ],
        { env: CLEAN_ENV },
      );

      expect(verboseResult.stdout).toBe("");
      expect(verboseResult.stderr).toContain(
        `[verbose] Config directory: ${cfgDir}`,
      );
      expect(verboseResult.stderr).toContain("[verbose] config.json: loaded");
      expect(verboseResult.stderr).toContain("[verbose] apiKeys.json: loaded");
      expect(verboseResult.stderr).toContain(
        "[verbose] Model input: fast (source: cli, alias expanded: yes)",
      );
      expect(verboseResult.stderr).toContain(
        "[verbose] Resolved model: openai/gpt-4o-mini",
      );
      expect(verboseResult.stderr).toContain(
        "[verbose] Provider: openai (built-in)",
      );
      expect(verboseResult.stderr).toContain(
        "[verbose] Credentials: OPENAI_API_KEY: set via apiKeys.json",
      );
      expect(verboseResult.stderr).not.toContain(secretKey);

      const nonVerboseResult = await runCLI(
        ["-c", cfgDir, "-m", "fast", "--no-stream", "--retries", "0", "hello"],
        { env: CLEAN_ENV },
      );

      expect(nonVerboseResult.stdout).toBe("");
      expect(nonVerboseResult.stderr).not.toContain("[verbose]");
      expect(nonVerboseResult.stderr).not.toContain(secretKey);
    } finally {
      rmSync(cfgDir, { recursive: true, force: true });
    }
  });
});
