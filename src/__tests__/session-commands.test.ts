import { describe, expect, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CliError } from "../errors.ts";
import {
  handleSessionCommand,
  resolveSessionExportFormat,
  SESSION_USAGE,
} from "../session-commands.ts";

describe("handleSessionCommand", () => {
  test("--help prints usage and returns without exiting", async () => {
    const log = spyOn(console, "log").mockImplementation(() => {});
    try {
      await handleSessionCommand(["--help"]);
      expect(log).toHaveBeenCalledWith(SESSION_USAGE);
    } finally {
      log.mockRestore();
    }
  });

  test("unknown command throws a usage CliError", async () => {
    const err = await handleSessionCommand(["bogus"]).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CliError);
    expect((err as CliError).code).toBe("usage");
    expect((err as CliError).message).toContain(
      'Unknown session command "bogus"',
    );
  });

  test("export without a name throws a usage CliError", async () => {
    const err = await handleSessionCommand(["export"]).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CliError);
    expect((err as CliError).code).toBe("usage");
  });

  test("export with an unsupported format throws a usage CliError", async () => {
    const err = await handleSessionCommand(["export", "x"], {
      format: "yaml",
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CliError);
    expect((err as CliError).code).toBe("usage");
    expect((err as CliError).message).toContain('Unsupported format "yaml"');
  });

  test("export of a missing session throws a session CliError", async () => {
    const name = `missing-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const err = await handleSessionCommand(["export", name]).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(CliError);
    expect((err as CliError).code).toBe("session");
  });

  test("import from a file, export, and delete round-trip", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ai-pipe-session-cmd-"));
    const name = `roundtrip-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const source = join(dir, "session.json");
    await Bun.write(
      source,
      JSON.stringify([{ role: "user", content: "hello" }]),
    );
    try {
      await handleSessionCommand(["import", name, source]);
      const out = spyOn(process.stdout, "write").mockImplementation(() => true);
      try {
        await handleSessionCommand(["export", name]);
        expect(out).toHaveBeenCalled();
        const written = String(out.mock.calls[0]?.[0] ?? "");
        expect(written).toContain("hello");
      } finally {
        out.mockRestore();
      }
      await handleSessionCommand(["delete", name]);
      const err = await handleSessionCommand(["export", name]).catch(
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(CliError);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("resolveSessionExportFormat", () => {
  test("prefers raw --format, then parsed format, then json", () => {
    expect(
      resolveSessionExportFormat("md", ["export", "x", "--format", "json"]),
    ).toBe("json");
    expect(
      resolveSessionExportFormat("md", ["export", "x", "--format=md"]),
    ).toBe("md");
    expect(resolveSessionExportFormat("md", [])).toBe("md");
    expect(resolveSessionExportFormat(undefined, [])).toBe("json");
    expect(
      resolveSessionExportFormat(undefined, ["export", "x", "--format"]),
    ).toBe("");
  });
});
