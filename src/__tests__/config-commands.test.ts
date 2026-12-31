import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { loadConfig } from "../config.ts";
import {
  CONFIG_USAGE,
  configReset,
  configSet,
  getApiKeysPath,
  getConfigDir,
  getConfigPath,
  handleConfigCommand,
  maskApiKey,
} from "../config-commands.ts";
import { withDirectoryLock } from "../directory-lock.ts";
import { CliError } from "../errors.ts";

const tmpDir = tmpdir();
const uid = () => `${Date.now()}-${Math.random().toString(36).slice(2)}`;

function makeTmpDir(): string {
  const dir = join(tmpDir, `ai-cfg-cmd-${uid()}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

// ── maskApiKey ──────────────────────────────────────────────────────────

describe("maskApiKey", () => {
  test("masks long API keys showing first 3 and last 4 chars", () => {
    expect(maskApiKey("sk-ant-abc123xyz789")).toBe("sk-...z789");
  });

  test("masks keys showing prefix and suffix", () => {
    expect(maskApiKey("sk-1234567890abcdef")).toBe("sk-...cdef");
  });

  test("returns **** for short keys", () => {
    expect(maskApiKey("short")).toBe("****");
  });

  test("returns **** for exactly 8-char keys", () => {
    expect(maskApiKey("12345678")).toBe("****");
  });

  test("masks 9-char keys", () => {
    expect(maskApiKey("123456789")).toBe("123...6789");
  });

  test("masks empty string as ****", () => {
    expect(maskApiKey("")).toBe("****");
  });
});

// ── configSet ───────────────────────────────────────────────────────────

describe("configSet", () => {
  let dir: string;
  let log: ReturnType<typeof spyOn>;
  const readConfig = () => Bun.file(join(dir, "config.json")).json();

  beforeEach(() => {
    dir = makeTmpDir();
    log = spyOn(console, "log").mockImplementation(() => {});
  });
  afterEach(() => {
    log.mockRestore();
    rmSync(dir, { recursive: true, force: true });
  });

  test.each([
    ["model", "123", { model: "123" }],
    ["temperature", "0.7", { temperature: 0.7 }],
    ["temperature", ".5", { temperature: 0.5 }],
    ["maxOutputTokens", "100", { maxOutputTokens: 100 }],
    ["generation.topP", "0.9", { generation: { topP: 0.9 } }],
    ["generation.topK", "40", { generation: { topK: 40 } }],
    ["generation.seed", "7", { generation: { seed: 7 } }],
    ["generation.maxRetries", "0", { generation: { maxRetries: 0 } }],
    ["generation.timeout", "5000", { generation: { timeout: 5000 } }],
    [
      "generation.timeout.totalMs",
      "5000",
      { generation: { timeout: { totalMs: 5000 } } },
    ],
    [
      "generation.stopSequences",
      '["END"]',
      { generation: { stopSequences: ["END"] } },
    ],
    [
      "generation.providerOptions.openai.reasoning.effort",
      "low",
      {
        generation: {
          providerOptions: { openai: { reasoning: { effort: "low" } } },
        },
      },
    ],
    [
      "providers.anthropic.temperature",
      "0.5",
      { providers: { anthropic: { temperature: 0.5 } } },
    ],
    [
      "aliases.gpt-4\\.1",
      "openai/gpt-4.1",
      { aliases: { "gpt-4.1": "openai/gpt-4.1" } },
    ],
  ])("stores %s = %s with the schema's type", async (key, value, expected) => {
    await configSet(key, value, dir);
    expect(await readConfig()).toEqual(expected);
    expect(await loadConfig(dir)).toEqual(expected);
  });

  test.each([
    ["temperature", "5"],
    ["temperature", "hot"],
    ["maxOutputTokens", "1.5"],
    ["generation.topP", "2"],
    ["generation.stopSequences", "END"],
    ["temprature", "0.5"],
    ["generation.topp", "0.5"],
    ["model.name", "x"],
    ["providers..model", "x"],
    ["aliases.__proto__", "x"],
    ["providers.__proto__.model", "x"],
    ["aliases.a", "loop"],
  ])("rejects %s = %s and leaves the file unchanged", async (key, value) => {
    const original = '{"model":"openai/gpt-4o","aliases":{"loop":"a"}}';
    await Bun.write(join(dir, "config.json"), original);
    await expect(configSet(key, value, dir)).rejects.toThrow();
    expect(await Bun.file(join(dir, "config.json")).text()).toBe(original);
    expect(({} as Record<string, unknown>).model).toBeUndefined();
  });

  test("preserves other settings", async () => {
    await configSet("model", "openai/gpt-4o", dir);
    await configSet("temperature", "0.5", dir);
    expect(await readConfig()).toEqual({
      model: "openai/gpt-4o",
      temperature: 0.5,
    });
  });

  test("API keys go to an owner-only separate file", async () => {
    await configSet("openai", "sk-test-key", dir);
    const path = getApiKeysPath(dir);
    expect(await Bun.file(path).json()).toEqual({ openai: "sk-test-key" });
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(existsSync(join(dir, "config.json"))).toBe(false);
  });

  test.each(["bedrock", "vertex"])(
    "rejects a single API key for %s",
    async (provider) => {
      await expect(configSet(provider, "key", dir)).rejects.toThrow(
        "environment variables",
      );
      expect(existsSync(getApiKeysPath(dir))).toBe(false);
    },
  );
});

// ── handleConfigCommand with a config directory ─────────────────────────

describe("handleConfigCommand with a config directory", () => {
  test("set, show, path and configReset all use it", async () => {
    const dir = makeTmpDir();
    const log = spyOn(console, "log").mockImplementation(() => {});
    try {
      await handleConfigCommand(["set", "model", "openai/custom-dir"], dir);
      expect(await Bun.file(getConfigPath(dir)).json()).toEqual({
        model: "openai/custom-dir",
      });

      log.mockClear();
      await handleConfigCommand(["show"], dir);
      expect(log.mock.calls.flat().join("\n")).toContain("openai/custom-dir");

      log.mockClear();
      await handleConfigCommand(["path"], dir);
      expect(log.mock.calls).toEqual([[dir]]);

      await Bun.write(getApiKeysPath(dir), '{"openai":"sk-test"}');
      await configReset(true, dir);
      expect(await Bun.file(getConfigPath(dir)).json()).toEqual({});
      expect(await Bun.file(getApiKeysPath(dir)).json()).toEqual({
        openai: "sk-test",
      });
    } finally {
      log.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ── configPath ──────────────────────────────────────────────────────────

describe("configReset", () => {
  test("waits for another command that is changing the config", async () => {
    const dir = makeTmpDir();
    const path = getConfigPath(dir);
    const log = spyOn(console, "log").mockImplementation(() => {});
    try {
      await Bun.write(path, '{"model":"openai/old"}');
      let reset: Promise<void> | undefined;
      // Like `config set`: read the file, then write it back with a change.
      await withDirectoryLock(dir, "config directory", async () => {
        const config = await Bun.file(path).json();
        reset = configReset(true, dir);
        await Bun.sleep(100);
        await Bun.write(path, JSON.stringify({ ...config, temperature: 1 }));
      });
      await reset;
      expect(await Bun.file(path).json()).toEqual({});
    } finally {
      log.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("configPath", () => {
  test("returns a path containing .ai-pipe", () => {
    const dir = getConfigDir();
    expect(dir).toContain(".ai-pipe");
  });

  test("returns an absolute path", () => {
    const dir = getConfigDir();
    expect(dir.startsWith("/")).toBe(true);
  });
});

// ── getConfigPath / getApiKeysPath ──────────────────────────────────────

describe("path helpers", () => {
  test("getConfigPath returns path ending with config.json", () => {
    expect(getConfigPath().endsWith("config.json")).toBe(true);
  });

  test("getApiKeysPath returns path ending with apiKeys.json", () => {
    expect(getApiKeysPath().endsWith("apiKeys.json")).toBe(true);
  });

  test("both paths share the same parent directory", () => {
    const configDir = getConfigPath().replace("/config.json", "");
    const apiKeysDir = getApiKeysPath().replace("/apiKeys.json", "");
    expect(configDir).toBe(apiKeysDir);
  });
});

// ── handleConfigCommand errors ──────────────────────────────────────────

describe("handleConfigCommand errors", () => {
  test("throws a usage CliError for a missing command", async () => {
    const err = await handleConfigCommand([]).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CliError);
    expect((err as CliError).code).toBe("usage");
    expect((err as CliError).message).toBe(CONFIG_USAGE);
  });

  test("throws a usage CliError for an unknown command", async () => {
    const err = await handleConfigCommand(["bogus"]).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CliError);
    expect((err as CliError).code).toBe("usage");
  });

  test("throws a usage CliError when config set lacks a key or value", async () => {
    for (const args of [["set"], ["set", "model"]]) {
      const err = await handleConfigCommand(args).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(CliError);
      expect((err as CliError).code).toBe("usage");
      expect((err as CliError).message).toContain(
        "Usage: ai-pipe config set <key> <value>",
      );
    }
  });

  test("throws a usage CliError for extra config set values", async () => {
    const err = await handleConfigCommand(["set", "model", "a", "b"]).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(CliError);
    expect((err as CliError).message).toContain("takes one value");
  });

  test("--help prints the config usage and does not throw", async () => {
    const log = spyOn(console, "log").mockImplementation(() => {});
    try {
      await handleConfigCommand(["--help"]);
      expect(log).toHaveBeenCalledWith(CONFIG_USAGE);
    } finally {
      log.mockRestore();
    }
  });

  test("propagates config errors as CliError from a corrupt file", async () => {
    const dir = makeTmpDir();
    try {
      await Bun.write(getConfigPath(dir), "{not json");
      const err = await handleConfigCommand(["show"], dir).catch(
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(CliError);
      expect((err as CliError).code).toBe("config");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
