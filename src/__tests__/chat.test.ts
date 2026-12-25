import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CLEAR_COMMAND, EXIT_COMMANDS, startChat } from "../chat.ts";

// ── Module exports ──────────────────────────────────────────────────────

describe("chat module exports", () => {
  test("exports startChat function", () => {
    expect(typeof startChat).toBe("function");
  });

  test("exports EXIT_COMMANDS set", () => {
    expect([...EXIT_COMMANDS]).toEqual(["exit", "quit", "/bye"]);
  });

  test("exports CLEAR_COMMAND constant", () => {
    expect(CLEAR_COMMAND).toBe("/clear");
  });
});

// ── CLI integration (--chat flag) ───────────────────────────────────────

describe("CLI: --chat flag", () => {
  const CLI = join(import.meta.dir, "..", "index.ts");
  const TIMEOUT = 20_000;
  const testHome = mkdtempSync(join(tmpdir(), "ai-pipe-chat-"));
  afterAll(() => rmSync(testHome, { recursive: true, force: true }));

  test(
    "--chat appears in help output",
    async () => {
      const proc = Bun.spawn(["bun", CLI, "--help"], {
        stdout: "pipe",
        stderr: "pipe",
      });
      const stdout = await new Response(proc.stdout).text();
      await proc.exited;
      expect(stdout).toContain("--chat");
      expect(stdout).toContain("interactive chat mode");
    },
    TIMEOUT,
  );

  test(
    "--chat without API key errors with missing env var",
    async () => {
      const proc = Bun.spawn(["bun", CLI, "--chat"], {
        stdin: new Blob(["exit\n"]),
        stdout: "pipe",
        stderr: "pipe",
        env: {
          ...process.env,
          HOME: testHome,
          USERPROFILE: testHome,
          OPENAI_API_KEY: "",
          ANTHROPIC_API_KEY: "",
        },
      });
      const stderr = await new Response(proc.stderr).text();
      const exitCode = await proc.exited;
      expect(stderr).toContain("Missing required environment variable");
      expect(exitCode).toBe(1);
    },
    TIMEOUT,
  );
});

// ── ChatOptions interface ───────────────────────────────────────────────

describe("ChatOptions validation", () => {
  test("startChat rejects when called with invalid model", async () => {
    await expect(
      startChat({
        // @ts-expect-error testing invalid model input
        model: null,
        modelString: "test/model",
        markdown: false,
        showCost: false,
      }),
    ).rejects.toThrow("Chat requires a model.");
  });
});
