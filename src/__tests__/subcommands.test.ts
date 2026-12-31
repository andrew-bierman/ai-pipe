import { describe, expect, spyOn, test } from "bun:test";

import { CliError } from "../errors.ts";
import {
  CACHE_USAGE,
  handleCacheCommand,
  handleModelsCommand,
  MODELS_USAGE,
} from "../subcommands.ts";

describe("handleModelsCommand --help", () => {
  test("prints models usage and returns", async () => {
    const log = spyOn(console, "log").mockImplementation(() => {});
    try {
      await handleModelsCommand(["--help"]);
      expect(log).toHaveBeenCalledWith(MODELS_USAGE);
    } finally {
      log.mockRestore();
    }
  });
});

describe("handleCacheCommand", () => {
  test("--help prints cache usage and returns", async () => {
    const log = spyOn(console, "log").mockImplementation(() => {});
    try {
      await handleCacheCommand(["--help"]);
      expect(log).toHaveBeenCalledWith(CACHE_USAGE);
    } finally {
      log.mockRestore();
    }
  });

  test("rejects a missing or wrong action with a usage CliError", async () => {
    for (const args of [[], ["bogus"], ["clear", "extra"]]) {
      const err = await handleCacheCommand(args).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(CliError);
      expect((err as CliError).code).toBe("usage");
    }
  });

  test("clear reports the number of removed entries", async () => {
    const log = spyOn(console, "log").mockImplementation(() => {});
    try {
      await handleCacheCommand(["clear"]);
      expect(log).toHaveBeenCalledTimes(1);
      expect(String(log.mock.calls[0]?.[0])).toMatch(
        /^Removed \d+ cached response/,
      );
    } finally {
      log.mockRestore();
    }
  });
});

describe("handleModelsCommand usage errors", () => {
  test("rejects extra providers and --detect with a provider", async () => {
    const extra = await handleModelsCommand(["openai", "extra"]).catch(
      (e: unknown) => e,
    );
    expect(extra).toBeInstanceOf(CliError);
    expect((extra as CliError).code).toBe("usage");
    const detect = await handleModelsCommand(["openai"], {
      detect: true,
    }).catch((e: unknown) => e);
    expect(detect).toBeInstanceOf(CliError);
    expect((detect as CliError).message).toContain("without a provider");
  });
});
