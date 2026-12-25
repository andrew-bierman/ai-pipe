import { describe, expect, test } from "bun:test";
import { buildPrompt, loadAsDataUrl, readFiles, readImages } from "../input.ts";
import {
  CLIOptionsSchema,
  parseRepeatableFlag,
  resolveOptions,
} from "../options.ts";

describe("parseRepeatableFlag", () => {
  test("returns undefined when flag is absent", () => {
    expect(
      parseRepeatableFlag(["hello", "--model", "gpt-4o"], "-f", "--file"),
    ).toBeUndefined();
  });

  test("collects short and long flag occurrences", () => {
    const args = ["-f", "a.ts", "--file", "b.ts", "-f", "c.ts"];
    expect(parseRepeatableFlag(args, "-f", "--file")).toEqual([
      "a.ts",
      "b.ts",
      "c.ts",
    ]);
  });

  test("supports --flag=value syntax", () => {
    const args = ["--image=one.png", "-i", "two.jpg"];
    expect(parseRepeatableFlag(args, "-i", "--image")).toEqual([
      "one.png",
      "two.jpg",
    ]);
  });

  test("takes a value that starts with a hyphen, and skips a missing one", () => {
    const args = ["-f", "--json", "--file"];
    expect(parseRepeatableFlag(args, "-f", "--file")).toEqual(["--json"]);
  });
});

describe("direct module exports", () => {
  test("options.ts exports CLIOptionsSchema and resolveOptions", () => {
    expect(CLIOptionsSchema).toBeDefined();
    expect(typeof resolveOptions).toBe("function");
  });

  test("input.ts exports loadAsDataUrl, readFiles, readImages, and buildPrompt", () => {
    expect(typeof loadAsDataUrl).toBe("function");
    expect(typeof readFiles).toBe("function");
    expect(typeof readImages).toBe("function");
    expect(typeof buildPrompt).toBe("function");
  });
});
