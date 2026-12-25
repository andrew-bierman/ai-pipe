import { describe, expect, test } from "bun:test";
import { CLI_ARGS } from "../cli-meta.ts";
import {
  type CLIOptions,
  findFlagConflict,
  findRepeatedSlicingFlags,
  findUnknownFlags,
  parseRepeatableFlag,
  resolveRequestOptions,
} from "../options.ts";

const unknown = (...args: string[]) => findUnknownFlags(args, CLI_ARGS);

describe("findUnknownFlags", () => {
  test("reports flags the CLI does not define", () => {
    expect(unknown("--max-tokens", "100", "hi")).toEqual(["--max-tokens"]);
    expect(unknown("--max-tokens=100")).toEqual(["--max-tokens"]);
    expect(unknown("-jz", "hi")).toEqual(["-jz"]);
    // Flags that take a value have no negated form.
    expect(unknown("--no-model", "hi")).toEqual(["--no-model"]);
  });

  test("accepts every declared flag in camelCase, kebab-case and negated form", () => {
    expect(
      unknown(
        "--maxOutputTokens",
        "5",
        "--max-output-tokens=5",
        "--no-update-check",
        "--no-stream",
        "-jv",
        "-mopenai/gpt-4o",
        "-h",
        "-V",
        "--version",
      ),
    ).toEqual([]);
  });

  test("ignores option values, lone dashes and everything after --", () => {
    expect(unknown("-s", "--be brief", "-", "--", "--anything")).toEqual([]);
  });
});

test("findRepeatedSlicingFlags counts both spellings and stops at --", () => {
  expect(
    findRepeatedSlicingFlags(
      "--page-range 1 --pageRange=3 --fps 1 --sheet 1 --sheet 2".split(" "),
    ),
  ).toEqual(["--page-range", "--sheet"]);
  expect(
    findRepeatedSlicingFlags("-f a -f b --fps 1 -- --fps 2".split(" ")),
  ).toEqual([]);
});

describe("findFlagConflict", () => {
  const base: CLIOptions = { json: false, stream: true };

  test("names each flag the mode would ignore", () => {
    expect(
      findFlagConflict({ ...base, chat: true, file: ["a"], json: true }, true),
    ).toBe(
      "--chat does not support --file (-f), --json (-j), prompt arguments.",
    );
    expect(findFlagConflict({ ...base, diff: "a,b", budget: 1 })).toContain(
      "--budget",
    );
    expect(
      findFlagConflict({ ...base, chain: "c.json", system: "" }),
    ).toContain("--system");
    expect(findFlagConflict({ ...base, chat: true, diff: "a,b" })).toContain(
      "--diff",
    );
  });

  test("allows supported combinations", () => {
    expect(
      findFlagConflict({ ...base, chat: true, budget: 1, cost: true }),
    ).toBeUndefined();
    expect(
      findFlagConflict({ ...base, chain: "c.json", json: true }, true),
    ).toBeUndefined();
    expect(
      findFlagConflict({ ...base, diff: "a,b", system: "x", cost: true }, true),
    ).toBeUndefined();
    expect(
      findFlagConflict({ ...base, file: ["a"], session: "s" }, true),
    ).toBeUndefined();
  });
});

test("resolveRequestOptions follows the model, and flags override config", () => {
  const config = {
    system: "global",
    temperature: 0.1,
    maxOutputTokens: 10,
    providers: {
      anthropic: { system: "claude", temperature: 0.9, maxOutputTokens: 99 },
    },
  };
  expect(resolveRequestOptions("openai/gpt-4o", {}, config)).toMatchObject({
    system: "global",
    temperature: 0.1,
    maxOutputTokens: 10,
  });
  expect(resolveRequestOptions("anthropic/x", {}, config)).toMatchObject({
    system: "claude",
    temperature: 0.9,
    maxOutputTokens: 99,
  });
  expect(
    resolveRequestOptions(
      "anthropic/x",
      { system: "flag", temperature: 0, retries: 0 },
      config,
    ),
  ).toMatchObject({
    system: "flag",
    temperature: 0,
    maxOutputTokens: 99,
    maxRetries: 0,
  });
});

test("parseRepeatableFlag reads attached and grouped values, and stops at --", () => {
  const files = (...args: string[]) =>
    parseRepeatableFlag(args, "-f", "--file");
  expect(
    files("-fa", "-f=b", "-vfc", "-f", "d", "--file=e", "--file", "f"),
  ).toEqual(["a", "b", "c", "d", "e", "f"]);
  // The value of another flag is not a file.
  expect(files("-mfoo", "hi")).toBeUndefined();
  expect(files("hi", "--", "-f", "x")).toBeUndefined();
});
