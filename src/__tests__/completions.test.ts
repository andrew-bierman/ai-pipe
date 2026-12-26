import { describe, expect, test } from "bun:test";
import { BUILTIN_CLI_FLAGS, CLI_ARGS, CLI_SUBCOMMANDS } from "../cli-meta.ts";
import { generateCompletions, UnsupportedShellError } from "../completions.ts";
import { ShellSchema } from "../constants.ts";
import { OutputFormatSchema } from "../formats.ts";
import { SUPPORTED_PROVIDERS } from "../provider.ts";

describe("generateCompletions", () => {
  // ── bash ─────────────────────────────────────────────────────────

  describe("bash", () => {
    test("generates valid bash completions", () => {
      const result = generateCompletions("bash");
      expect(result).toContain("_ai_pipe_completions");
      expect(result).toContain("complete -F _ai_pipe_completions ai-pipe");
    });

    test("includes all flags", () => {
      const result = generateCompletions("bash");
      expect(result).toContain("--model");
      expect(result).toContain("--system");
      expect(result).toContain("--role");
      expect(result).toContain("--roles");
      expect(result).toContain("--file");
      expect(result).toContain("--image");
      expect(result).toContain("--json");
      expect(result).toContain("--no-stream");
      expect(result).toContain("--temperature");
      expect(result).toContain("--max-output-tokens");
      expect(result).toContain("--config");
      expect(result).toContain("--cost");
      expect(result).toContain("--markdown");
      expect(result).toContain("--session");
      expect(result).toContain("--providers");
      expect(result).toContain("--completions");
      expect(result).toContain("--version");
      expect(result).toContain("--help");
    });

    test("includes short flags", () => {
      const result = generateCompletions("bash");
      for (const flag of [
        "-m",
        "-s",
        "-r",
        "-f",
        "-i",
        "-j",
        "-t",
        "-c",
        "-C",
        "-V",
        "-h",
      ]) {
        expect(result).toContain(flag);
      }
    });

    test("includes all providers", () => {
      const result = generateCompletions("bash");
      for (const p of SUPPORTED_PROVIDERS) {
        expect(result).toContain(p);
      }
    });

    test("includes install instructions", () => {
      const result = generateCompletions("bash");
      expect(result).toContain('eval "$(ai-pipe --completions bash)"');
    });

    test("registers completions for ai alias", () => {
      const result = generateCompletions("bash");
      expect(result).toContain("complete -F _ai_pipe_completions ai");
    });
  });

  // ── zsh ──────────────────────────────────────────────────────────

  describe("zsh", () => {
    test("generates valid zsh completions", () => {
      const result = generateCompletions("zsh");
      expect(result).toContain("compdef _ai_pipe ai-pipe");
      expect(result).toContain("_arguments");
    });

    test("includes provider suggestions with trailing slash", () => {
      const result = generateCompletions("zsh");
      for (const p of SUPPORTED_PROVIDERS) {
        expect(result).toContain(`'${p}/'`);
      }
    });

    test("includes install instructions", () => {
      const result = generateCompletions("zsh");
      expect(result).toContain('eval "$(ai-pipe --completions zsh)"');
    });

    test("does not define phantom -R short flag for --roles", () => {
      const result = generateCompletions("zsh");
      expect(result).not.toContain("-R,--roles");
      expect(result).not.toContain("-R --roles");
    });

    test("includes new option entries", () => {
      const result = generateCompletions("zsh");
      expect(result).toContain("--image");
      expect(result).toContain("--cost");
      expect(result).toContain("--markdown");
      expect(result).toContain("--session");
    });

    test("registers completions for ai alias", () => {
      const result = generateCompletions("zsh");
      expect(result).toContain("compdef _ai_pipe ai");
    });
  });

  // ── fish ─────────────────────────────────────────────────────────

  describe("fish", () => {
    test("generates valid fish completions", () => {
      const result = generateCompletions("fish");
      expect(result).toContain("complete -c ai-pipe");
    });

    test("includes all flags", () => {
      const result = generateCompletions("fish");
      expect(result).toContain("-l model");
      expect(result).toContain("-l system");
      expect(result).toContain("-l role");
      expect(result).toContain("-l roles");
      expect(result).toContain("-l file");
      expect(result).toContain("-l image");
      expect(result).toContain("-l json");
      expect(result).toContain("-l no-stream");
      expect(result).toContain("-l temperature");
      expect(result).toContain("-l max-output-tokens");
      expect(result).toContain("-l config");
      expect(result).toContain("-l cost");
      expect(result).toContain("-l markdown");
      expect(result).toContain("-l session");
      expect(result).toContain("-l providers");
      expect(result).toContain("-l completions");
      expect(result).toContain("-l version");
      expect(result).toContain("-l help");
    });

    test("includes provider suggestions with trailing slash", () => {
      const result = generateCompletions("fish");
      for (const p of SUPPORTED_PROVIDERS) {
        expect(result).toContain(`${p}/`);
      }
    });

    test("includes install instructions", () => {
      const result = generateCompletions("fish");
      expect(result).toContain("~/.config/fish/completions/ai-pipe.fish");
    });

    test("includes short flags", () => {
      const result = generateCompletions("fish");
      expect(result).toContain("-s m");
      expect(result).toContain("-s s");
      expect(result).toContain("-s r");
      expect(result).toContain("-s f");
      expect(result).toContain("-s j");
      expect(result).toContain("-s t");
      expect(result).toContain("-s c");
      expect(result).toContain("-s V");
      expect(result).toContain("-s h");
    });

    test("does not define phantom -R short flag for --roles", () => {
      const result = generateCompletions("fish");
      expect(result).not.toContain("-s R -l roles");
    });

    test("includes completions for ai alias", () => {
      const result = generateCompletions("fish");
      expect(result).toContain("complete -c ai");
    });
  });

  // ── cross-shell consistency ─────────────────────────────────────

  describe("cross-shell consistency", () => {
    test("all shells include the app name", () => {
      for (const shell of ["bash", "zsh", "fish"]) {
        const result = generateCompletions(shell);
        expect(result).toContain("ai-pipe");
      }
    });

    test("all shells are non-empty strings", () => {
      for (const shell of ["bash", "zsh", "fish"]) {
        const result = generateCompletions(shell);
        expect(result.length).toBeGreaterThan(0);
      }
    });

    test("all shells include comment at the start", () => {
      for (const shell of ["bash", "zsh", "fish"]) {
        const result = generateCompletions(shell);
        expect(result.startsWith("#")).toBe(true);
      }
    });

    test("bash includes shell-specific COMPREPLY", () => {
      const result = generateCompletions("bash");
      expect(result).toContain("COMPREPLY");
      expect(result).toContain("compgen");
    });

    test("zsh includes shell-specific _arguments", () => {
      const result = generateCompletions("zsh");
      expect(result).toContain("_arguments");
      expect(result).toContain("_describe");
    });

    test("fish uses complete -c syntax", () => {
      const result = generateCompletions("fish");
      expect(result).toContain("complete -c");
    });
  });

  // ── zsh additional ──────────────────────────────────────────────

  describe("zsh additional", () => {
    test("includes all flags in zsh format", () => {
      const result = generateCompletions("zsh");
      expect(result).toContain("--model");
      expect(result).toContain("--system");
      expect(result).toContain("--role");
      expect(result).toContain("--roles");
      expect(result).toContain("--json");
      expect(result).toContain("--no-stream");
      expect(result).toContain("--temperature");
      expect(result).toContain("--max-output-tokens");
      expect(result).toContain("--config");
      expect(result).toContain("--providers");
      expect(result).toContain("--completions");
      expect(result).toContain("--version");
      expect(result).toContain("--help");
    });

    test("includes temperature range in description", () => {
      const result = generateCompletions("zsh");
      expect(result).toContain("0-2");
    });
  });

  // ── bash additional ──────────────────────────────────────────────

  describe("bash additional", () => {
    test("includes case statement for completions", () => {
      const result = generateCompletions("bash");
      expect(result).toContain("case");
      expect(result).toContain("esac");
    });

    test("includes file completion for --file flag", () => {
      const result = generateCompletions("bash");
      expect(result).toContain("compgen -f");
    });

    test("includes file completion for --env-file flag", () => {
      const fileCase = generateCompletions("bash")
        .split(";;")
        .find((branch) => branch.includes("compgen -f"));
      expect(fileCase).toContain("--env-file");
      expect(generateCompletions("zsh")).toMatch(/'--env-file\[.*:_files'/);
      expect(generateCompletions("fish")).toMatch(/-l env-file .* -r -F/);
    });

    test("includes directory completion for --config flag", () => {
      const result = generateCompletions("bash");
      expect(result).toContain("compgen -d");
    });

    test("includes shell completions for --completions flag", () => {
      const result = generateCompletions("bash");
      expect(result).toContain("bash zsh fish");
    });
  });

  // ── error handling ──────────────────────────────────────────────

  describe("error handling", () => {
    test("throws UnsupportedShellError for unsupported shell", () => {
      let caught: unknown;
      try {
        generateCompletions("powershell");
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(UnsupportedShellError);
      expect(caught).toBeInstanceOf(Error);
      const err = caught as UnsupportedShellError;
      expect(err.name).toBe("UnsupportedShellError");
      expect(err.shell).toBe("powershell");
      expect(err.message).toBe(
        'Unknown shell "powershell". Supported shells: bash zsh fish. Example: ai-pipe --completions bash',
      );
    });
  });

  // ── verbose descriptions ────────────────────────────────────────

  describe("verbose descriptions", () => {
    test("zsh and fish describe config/provider diagnostics and chain outputs", () => {
      for (const shell of ["zsh", "fish"] as const) {
        const result = generateCompletions(shell);
        expect(result).toContain("config/provider diagnostics");
        expect(result).toContain("chain outputs");
      }
    });
  });

  // ── derived metadata ────────────────────────────────────────────

  describe("derived metadata", () => {
    test("includes --detect and models subcommand in bash, zsh, and fish", () => {
      for (const shell of ShellSchema.options) {
        const result = generateCompletions(shell);
        expect(result).toContain("detect");
        expect(result).toContain("models");
      }
      expect(generateCompletions("bash")).toContain("--detect");
      expect(generateCompletions("zsh")).toContain("--detect");
      expect(generateCompletions("fish")).toContain("-l detect");
    });

    test("derives all CLI_ARGS flags, negative booleans, aliases, and BUILTIN_CLI_FLAGS across all shells", () => {
      const expectedFlags: Array<{ long: string; alias?: string }> =
        Object.entries(CLI_ARGS).map(([key, def]) => {
          const kebab = key.replace(/[A-Z]/g, (ch) => `-${ch.toLowerCase()}`);
          const isNegated =
            def.type === "boolean" &&
            "default" in def &&
            def.default === true &&
            "negativeDescription" in def &&
            Boolean(def.negativeDescription);
          return {
            long: isNegated ? `no-${kebab}` : kebab,
            alias: "alias" in def ? def.alias : undefined,
          };
        });
      for (const builtin of BUILTIN_CLI_FLAGS) {
        expectedFlags.push({ long: builtin.name, alias: builtin.alias });
      }

      for (const shell of ShellSchema.options) {
        const result = generateCompletions(shell);
        for (const flag of expectedFlags) {
          if (shell === "fish") {
            expect(result).toContain(`-l ${flag.long}`);
            if (flag.alias) {
              expect(result).toContain(`-s ${flag.alias}`);
            }
          } else {
            expect(result).toContain(`--${flag.long}`);
            if (flag.alias) {
              expect(result).toContain(`-${flag.alias}`);
            }
          }
        }
      }
    });

    test("derives --completions and --format choices from Zod schemas", () => {
      const shellChoices = ShellSchema.options.join(" ");
      const formatChoices = OutputFormatSchema.options.join(" ");

      for (const shell of ShellSchema.options) {
        const result = generateCompletions(shell);
        expect(result).toContain(shellChoices);
        expect(result).toContain(formatChoices);
      }
    });

    test("derives all CLI_SUBCOMMANDS and nested actions across all shells", () => {
      for (const shell of ShellSchema.options) {
        const result = generateCompletions(shell);
        for (const sub of CLI_SUBCOMMANDS) {
          expect(result).toContain(sub.name);
          if ("actions" in sub && Array.isArray(sub.actions)) {
            for (const action of sub.actions) {
              expect(result).toContain(action);
            }
          }
        }
      }
    });

    test("preserves repeatable file, file, and directory completion hints in zsh and fish", () => {
      const zshResult = generateCompletions("zsh");
      expect(zshResult).toContain("'*'{-f,--file}");
      expect(zshResult).toContain("'*'{-i,--image}");
      expect(zshResult).toContain(":_files");
      expect(zshResult).toContain(":_directories");

      const fishResult = generateCompletions("fish");
      expect(fishResult).toContain("-l file");
      expect(fishResult).toContain("-r -F");
      expect(fishResult).toContain("(__fish_complete_directories)");
    });
  });
});
