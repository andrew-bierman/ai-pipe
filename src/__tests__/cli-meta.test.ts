import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { BUILTIN_CLI_FLAGS, CLI_ARGS, CLI_SUBCOMMANDS } from "../cli-meta.ts";
import { mainCommand } from "../index.ts";

describe("cli-meta", () => {
  test("exports CLI_ARGS and wires mainCommand.args to it", () => {
    expect(mainCommand.args).toBe(CLI_ARGS);
    expect(CLI_ARGS.model.alias).toBe("m");
    expect(CLI_ARGS.detect.type).toBe("boolean");
  });

  test("exports BUILTIN_CLI_FLAGS with version/-V and help/-h", () => {
    expect(BUILTIN_CLI_FLAGS.map((flag) => [flag.name, flag.alias])).toEqual([
      ["version", "V"],
      ["help", "h"],
    ]);
  });

  test("exports CLI_SUBCOMMANDS with expected usage names and actions", () => {
    expect(CLI_SUBCOMMANDS).toEqual([
      {
        name: "init",
        usageName: "init",
        description: "Run interactive setup wizard",
      },
      {
        name: "models",
        usageName: "models [provider]",
        description: "List advertised model IDs",
      },
      {
        name: "config",
        usageName: "config",
        description: "Manage configuration (set, show, reset, path)",
        actions: ["set", "show", "reset", "path"],
      },
      {
        name: "session",
        usageName: "session",
        description:
          "Manage conversation sessions (list, export, import, delete)",
        actions: ["list", "export", "import", "delete"],
      },
      {
        name: "cache",
        usageName: "cache clear",
        description: "Delete cached responses",
        actions: ["clear"],
      },
    ]);
  });

  test("has no runtime dependency on src/index.ts or src/completions.ts", () => {
    const source = readFileSync(
      join(import.meta.dir, "..", "cli-meta.ts"),
      "utf8",
    );
    expect(source).not.toMatch(/from\s+["']\.\/index\.ts["']/);
    expect(source).not.toMatch(/from\s+["']\.\/completions\.ts["']/);
  });
});
