import { describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  CliError,
  formatCliError,
  isCliError,
  reportCliError,
  toCliError,
} from "../errors.ts";
import { loadCliConfig } from "../options.ts";

describe("CliError", () => {
  test("defaults to code unknown and exit code 1", () => {
    const err = new CliError("boom");
    expect(err).toBeInstanceOf(Error);
    expect(err.name).toBe("CliError");
    expect(err.message).toBe("boom");
    expect(err.code).toBe("unknown");
    expect(err.exitCode).toBe(1);
    expect(err.hint).toBeUndefined();
  });

  test("carries code, exit code, hint and cause", () => {
    const cause = new Error("root cause");
    const err = new CliError("bad config", {
      code: "config",
      exitCode: 2,
      hint: "Fix the file and retry.",
      cause,
    });
    expect(err.code).toBe("config");
    expect(err.exitCode).toBe(2);
    expect(err.hint).toBe("Fix the file and retry.");
    expect(err.cause).toBe(cause);
  });
});

describe("isCliError / toCliError", () => {
  test("isCliError only matches CliError", () => {
    expect(isCliError(new CliError("x"))).toBe(true);
    expect(isCliError(new Error("x"))).toBe(false);
    expect(isCliError("x")).toBe(false);
    expect(isCliError(undefined)).toBe(false);
  });

  test("toCliError returns a CliError unchanged", () => {
    const err = new CliError("keep me", { code: "usage" });
    expect(toCliError(err)).toBe(err);
  });

  test("toCliError wraps Errors and preserves the cause", () => {
    const original = new Error("wrapped");
    const wrapped = toCliError(original, "io");
    expect(wrapped).toBeInstanceOf(CliError);
    expect(wrapped.message).toBe("wrapped");
    expect(wrapped.code).toBe("io");
    expect(wrapped.cause).toBe(original);
  });

  test("toCliError stringifies non-Error values", () => {
    expect(toCliError("plain").message).toBe("plain");
    expect(toCliError(42).message).toBe("42");
  });
});

describe("formatCliError", () => {
  test("formats a plain error", () => {
    expect(formatCliError(new Error("nope"))).toBe("Error: nope");
  });

  test("appends a hint line when present", () => {
    const err = new CliError("bad key", {
      code: "config",
      hint: "Run ai-pipe config --help.",
    });
    expect(formatCliError(err)).toBe(
      "Error: bad key\nHint: Run ai-pipe config --help.",
    );
  });

  test("does not add a hint line when absent", () => {
    expect(formatCliError(new CliError("bad key"))).toBe("Error: bad key");
  });
});

describe("loadCliConfig", () => {
  test("throws a config CliError for a corrupt config file", async () => {
    const dir = join(
      tmpdir(),
      `ai-pipe-errors-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    );
    mkdirSync(dir, { recursive: true });
    try {
      await Bun.write(join(dir, "config.json"), "{not json");
      const err = await loadCliConfig(dir).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(CliError);
      expect((err as CliError).code).toBe("config");
      expect((err as CliError).message).toContain("config.json");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("loads a valid config directory", async () => {
    const dir = join(
      tmpdir(),
      `ai-pipe-errors-ok-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    );
    mkdirSync(dir, { recursive: true });
    try {
      await Bun.write(join(dir, "config.json"), '{"model":"openai/gpt-4o"}');
      expect((await loadCliConfig(dir)).model).toBe("openai/gpt-4o");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("reportCliError", () => {
  test("prints the formatted error and exits with its exit code", () => {
    const log = spyOn(console, "error").mockImplementation(() => {});
    const exit = spyOn(process, "exit").mockImplementation(
      (() => undefined) as typeof process.exit,
    );
    try {
      reportCliError(
        new CliError("missing", {
          code: "usage",
          exitCode: 3,
          hint: "try --help",
        }),
      );
    } finally {
      expect(log).toHaveBeenCalledWith("Error: missing\nHint: try --help");
      expect(exit).toHaveBeenCalledWith(3);
      log.mockRestore();
      exit.mockRestore();
    }
  });
});
