import { describe, expect, test } from "bun:test";

import { CliError } from "../errors.ts";
import { fail, readOrFail, runInterruptible } from "../lifecycle.ts";

describe("fail", () => {
  test("throws a CliError with the given code", () => {
    expect(() => fail("nope", "usage")).toThrow(CliError);
    try {
      fail("nope", "usage");
    } catch (err) {
      expect((err as CliError).code).toBe("usage");
      expect((err as CliError).message).toBe("nope");
    }
  });
});

describe("readOrFail", () => {
  test("returns the resolved value", async () => {
    await expect(readOrFail(Promise.resolve(42))).resolves.toBe(42);
  });

  test("throws a CliError when the input rejects", async () => {
    const err = await readOrFail(Promise.reject(new Error("boom"))).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(CliError);
    expect((err as CliError).message).toContain("boom");
  });
});

describe("runInterruptible", () => {
  test("returns true when the run completes", async () => {
    await expect(runInterruptible(async () => {})).resolves.toBe(true);
  });

  test("propagates errors thrown before any interrupt", async () => {
    await expect(
      runInterruptible(async () => {
        throw new Error("kaboom");
      }),
    ).rejects.toThrow("kaboom");
  });
});
