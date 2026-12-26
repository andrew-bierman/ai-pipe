import {
  BUILTIN_CLI_FLAGS,
  CLI_ARGS,
  CLI_SUBCOMMANDS,
  type CliSubcommand,
} from "./cli-meta.ts";
import { APP, type Shell, ShellSchema } from "./constants.ts";
import { OutputFormatSchema } from "./formats.ts";
import { MEDIA_RESOLUTIONS } from "./media.ts";
import { SUPPORTED_PROVIDERS } from "./provider.ts";

const providers = SUPPORTED_PROVIDERS.join(" ");
const name = APP.name;
const funcName = APP.name.replace(/-/g, "_");

interface DerivedCliFlag {
  readonly long: string;
  readonly alias?: string;
  readonly description: string;
  readonly takesValue: boolean;
}

type CompletionHint =
  | {
      readonly kind: "provider-prefix";
      readonly valueHint: string;
    }
  | {
      readonly kind: "files";
      readonly valueHint: string;
      readonly repeatable?: boolean;
    }
  | {
      readonly kind: "directories";
      readonly valueHint: string;
    }
  | {
      readonly kind: "choices";
      readonly valueHint: string;
      readonly choices: readonly string[];
    }
  | {
      readonly kind: "value";
      readonly valueHint: string;
    };

/** Per-flag completion hints for dynamic, file, directory, enum, and free-text values. */
const COMPLETION_HINTS: Readonly<Record<string, CompletionHint>> = {
  model: { kind: "provider-prefix", valueHint: "model" },
  system: { kind: "value", valueHint: "prompt" },
  role: { kind: "value", valueHint: "role" },
  template: { kind: "value", valueHint: "template" },
  file: { kind: "files", valueHint: "file", repeatable: true },
  image: { kind: "files", valueHint: "file", repeatable: true },
  "page-range": { kind: "value", valueHint: "pages" },
  sheet: { kind: "value", valueHint: "number" },
  cells: { kind: "value", valueHint: "range" },
  "time-range": { kind: "value", valueHint: "range" },
  fps: { kind: "value", valueHint: "fps" },
  resolution: {
    kind: "choices",
    valueHint: "level",
    choices: MEDIA_RESOLUTIONS,
  },
  layers: { kind: "value", valueHint: "layers" },
  schema: { kind: "files", valueHint: "schema" },
  format: {
    kind: "choices",
    valueHint: "format",
    choices: OutputFormatSchema.options,
  },
  temperature: { kind: "value", valueHint: "temp" },
  "max-output-tokens": { kind: "value", valueHint: "tokens" },
  config: { kind: "directories", valueHint: "dir" },
  "env-file": { kind: "files", valueHint: "file" },
  session: { kind: "value", valueHint: "session" },
  completions: {
    kind: "choices",
    valueHint: "shell",
    choices: ShellSchema.options,
  },
  retries: { kind: "value", valueHint: "retries" },
  tools: { kind: "files", valueHint: "file" },
  "agent-tools": { kind: "value", valueHint: "names" },
  "agent-steps": { kind: "value", valueHint: "count" },
  mcp: { kind: "files", valueHint: "file" },
  chain: { kind: "files", valueHint: "file" },
  plugins: { kind: "files", valueHint: "file" },
  budget: { kind: "value", valueHint: "budget" },
  diff: { kind: "value", valueHint: "models" },
};

function toKebabCase(key: string): string {
  return key.replace(/[A-Z]/g, (ch) => `-${ch.toLowerCase()}`);
}

function escapePosixSingleQuotes(value: string): string {
  return value.replace(/'/g, "'\\''");
}

function escapeFishSingleQuotes(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
}

function escapeZshBracketText(value: string): string {
  return escapePosixSingleQuotes(value)
    .replace(/\[/g, "\\[")
    .replace(/\]/g, "\\]");
}

function resolveAlias(
  alias: string | readonly string[] | undefined,
): string | undefined {
  if (typeof alias === "string" && alias.length > 0) {
    return alias;
  }
  if (
    Array.isArray(alias) &&
    typeof alias[0] === "string" &&
    alias[0].length > 0
  ) {
    return alias[0];
  }
  return undefined;
}

function deriveCliFlags(): readonly DerivedCliFlag[] {
  const derived: DerivedCliFlag[] = [];

  for (const [key, def] of Object.entries(CLI_ARGS)) {
    const kebab = toKebabCase(key);
    const isNegatedBoolean =
      def.type === "boolean" &&
      "default" in def &&
      def.default === true &&
      "negativeDescription" in def &&
      typeof def.negativeDescription === "string" &&
      def.negativeDescription.length > 0;

    const long = isNegatedBoolean ? `no-${kebab}` : kebab;
    const description = isNegatedBoolean
      ? (def.negativeDescription as string)
      : (def.description ?? "");
    const alias = "alias" in def ? resolveAlias(def.alias) : undefined;

    derived.push({
      long,
      alias,
      description,
      takesValue: def.type !== "boolean",
    });
  }

  for (const builtin of BUILTIN_CLI_FLAGS) {
    derived.push({
      long: builtin.name,
      alias: builtin.alias,
      description: builtin.description,
      takesValue: false,
    });
  }

  return derived;
}

function getFlagHint(flag: DerivedCliFlag): CompletionHint | undefined {
  const explicit = COMPLETION_HINTS[flag.long];
  if (explicit) {
    return explicit;
  }
  if (flag.takesValue) {
    return { kind: "value", valueHint: "value" };
  }
  return undefined;
}

function flagPatterns(flag: DerivedCliFlag): string {
  return flag.alias ? `-${flag.alias}|--${flag.long}` : `--${flag.long}`;
}

function getNestedSubcommands(): readonly (CliSubcommand & {
  readonly actions: readonly string[];
})[] {
  const subcommands: readonly CliSubcommand[] = CLI_SUBCOMMANDS;
  return subcommands.filter(
    (sub): sub is CliSubcommand & { readonly actions: readonly string[] } =>
      Array.isArray(sub.actions) && sub.actions.length > 0,
  );
}

/**
 * Error thrown when shell completions are requested for an unsupported shell.
 */
export class UnsupportedShellError extends Error {
  readonly shell: string;

  constructor(
    shell: string,
    supportedShells: readonly string[] = APP.supportedShells,
  ) {
    super(
      `Unknown shell "${shell}". Supported shells: ${supportedShells.join(" ")}. Example: ai-pipe --completions bash`,
    );
    this.name = "UnsupportedShellError";
    this.shell = shell;
  }
}

/**
 * Generate shell completion scripts for the specified shell.
 *
 * Outputs a script that can be eval'd in the user's shell profile to enable
 * tab completion for all ai-pipe flags, providers, and options.
 *
 * Supported shells: bash, zsh, fish.
 *
 * @param shell - The shell name to generate completions for.
 * @returns The completion script as a string.
 *
 * @example
 * ```bash
 * # Add to ~/.bashrc:
 * eval "$(ai-pipe --completions bash)"
 * ```
 */
export function generateCompletions(shell: string): string {
  const result = ShellSchema.safeParse(shell);
  if (!result.success) {
    throw new UnsupportedShellError(shell, APP.supportedShells);
  }

  const generators: Record<Shell, () => string> = {
    bash,
    zsh,
    fish,
  };

  return generators[result.data]();
}

function bash(): string {
  const flags = deriveCliFlags();
  const nestedSubs = getNestedSubcommands();

  const opts = flags
    .flatMap((f) =>
      f.alias ? [`--${f.long}`, `-${f.alias}`] : [`--${f.long}`],
    )
    .join(" ");

  const subcommandList = CLI_SUBCOMMANDS.map((s) => s.name).join(" ");
  const subcommandVars = nestedSubs
    .map((s) => `${s.name}_subcommands="${s.actions.join(" ")}"`)
    .join("\n  ");
  const subcommandVarNames = nestedSubs
    .map((s) => `${s.name}_subcommands`)
    .join(" ");

  const nestedHandlers = nestedSubs
    .map(
      (s) => `  # Handle ${s.name} subcommands
  if [[ "\${COMP_WORDS[1]}" == "${s.name}" ]]; then
    if [[ \${COMP_CWORD} -eq 2 ]]; then
      COMPREPLY=( $(compgen -W "\${${s.name}_subcommands}" -- "\${cur}") )
      return 0
    fi
    return 0
  fi`,
    )
    .join("\n\n");

  const providerFlags: string[] = [];
  const fileFlags: string[] = [];
  const dirFlags: string[] = [];
  const valueFlags: string[] = [];
  const choiceCases: string[] = [];

  for (const flag of flags) {
    const hint = getFlagHint(flag);
    if (!hint) continue;
    const pattern = flagPatterns(flag);

    switch (hint.kind) {
      case "provider-prefix":
        providerFlags.push(pattern);
        break;
      case "files":
        fileFlags.push(pattern);
        break;
      case "directories":
        dirFlags.push(pattern);
        break;
      case "choices":
        choiceCases.push(
          `    ${pattern})
      COMPREPLY=( $(compgen -W "${hint.choices.join(" ")}" -- "\${cur}") )
      return 0
      ;;`,
        );
        break;
      case "value":
        valueFlags.push(pattern);
        break;
    }
  }

  const caseBranches: string[] = [];
  if (providerFlags.length > 0) {
    caseBranches.push(
      `    ${providerFlags.join("|")})
      local models=""
      for p in \${providers}; do
        models="\${models} \${p}/"
      done
      COMPREPLY=( $(compgen -W "\${models}" -- "\${cur}") )
      compopt -o nospace
      return 0
      ;;`,
    );
  }
  if (fileFlags.length > 0) {
    caseBranches.push(
      `    ${fileFlags.join("|")})
      local IFS=$'\\n'
      compopt -o filenames 2>/dev/null
      COMPREPLY=( $(compgen -f -- "\${cur}") )
      return 0
      ;;`,
    );
  }
  if (dirFlags.length > 0) {
    caseBranches.push(
      `    ${dirFlags.join("|")})
      local IFS=$'\\n'
      compopt -o filenames 2>/dev/null
      COMPREPLY=( $(compgen -d -- "\${cur}") )
      return 0
      ;;`,
    );
  }
  caseBranches.push(...choiceCases);
  if (valueFlags.length > 0) {
    caseBranches.push(
      `    ${valueFlags.join("|")})
      return 0
      ;;`,
    );
  }

  return `# ${name} bash completions
# Add to ~/.bashrc: eval "$(${name} --completions bash)"
_${funcName}_completions() {
  local cur prev opts providers subcommands${subcommandVarNames ? ` ${subcommandVarNames}` : ""}
  COMPREPLY=()
  cur="\${COMP_WORDS[COMP_CWORD]}"
  prev="\${COMP_WORDS[COMP_CWORD-1]}"
  opts="${opts}"
  providers="${providers}"
  subcommands="${subcommandList}"
  ${subcommandVars}

${nestedHandlers}

  case "\${prev}" in
${caseBranches.join("\n")}
  esac

  if [[ \${cur} == -* ]]; then
    COMPREPLY=( $(compgen -W "\${opts}" -- "\${cur}") )
    return 0
  fi

  # Complete subcommands as first argument
  if [[ \${COMP_CWORD} -eq 1 ]]; then
    COMPREPLY=( $(compgen -W "\${subcommands}" -- "\${cur}") )
    return 0
  fi
}
complete -F _${funcName}_completions ${name}
complete -F _${funcName}_completions ai`;
}

function formatZshArgSpec(flag: DerivedCliFlag): string {
  const hint = getFlagHint(flag);
  const desc = escapeZshBracketText(flag.description);

  let suffix = "";
  if (hint) {
    switch (hint.kind) {
      case "provider-prefix":
        suffix = `:${hint.valueHint}:->models`;
        break;
      case "files":
        suffix = `:${hint.valueHint}:_files`;
        break;
      case "directories":
        suffix = `:${hint.valueHint}:_directories`;
        break;
      case "choices":
        suffix = `:${hint.valueHint}:(${hint.choices.join(" ")})`;
        break;
      case "value":
        suffix = `:${hint.valueHint}:`;
        break;
    }
  }

  if (flag.alias) {
    const prefix =
      hint?.kind === "files" && hint.repeatable
        ? "'*'"
        : `'(-${flag.alias} --${flag.long})'`;
    return `${prefix}{-${flag.alias},--${flag.long}}'[${desc}]${suffix}'`;
  }

  return `'--${flag.long}[${desc}]${suffix}'`;
}

function zsh(): string {
  const flags = deriveCliFlags();
  const nestedSubs = getNestedSubcommands();

  const subcommandsEntries = CLI_SUBCOMMANDS.map(
    (s) =>
      `'${escapePosixSingleQuotes(s.name)}:${escapePosixSingleQuotes(s.description)}'`,
  ).join(" ");

  const nestedArrayDecls = nestedSubs
    .map(
      (s) =>
        `${s.name}_subcommands=(${s.actions.map((a) => `'${escapePosixSingleQuotes(a)}'`).join(" ")})`,
    )
    .join("\n  ");
  const nestedLocalVars = nestedSubs
    .map((s) => `${s.name}_subcommands`)
    .join(" ");

  const nestedHandlers = nestedSubs
    .map(
      (s) => `  # Handle ${s.name} subcommands
  if [[ "\${words[2]}" == "${s.name}" ]]; then
    if [[ \${CURRENT} -eq 3 ]]; then
      _describe -t commands '${s.name} command' ${s.name}_subcommands
      return 0
    fi
    return 0
  fi`,
    )
    .join("\n\n");

  const argSpecs = flags.map((f) => `    ${formatZshArgSpec(f)} \\`).join("\n");

  return `# ${name} zsh completions
# Add to ~/.zshrc: eval "$(${name} --completions zsh)"
_${funcName}() {
  local -a providers subcommands${nestedLocalVars ? ` ${nestedLocalVars}` : ""}
  providers=(${SUPPORTED_PROVIDERS.map((p) => `'${p}/'`).join(" ")})
  subcommands=(${subcommandsEntries})
  ${nestedArrayDecls}

${nestedHandlers}

  _arguments -s \\
${argSpecs}
    '1:command:->subcmd' \\
    '*:prompt:' \\
    && return 0

  case "$state" in
    models)
      _describe -t providers 'provider' providers -S ''
      ;;
    subcmd)
      _describe -t commands 'command' subcommands
      ;;
  esac
}
compdef _${funcName} ${name}
compdef _${funcName} ai`;
}

function formatFishFlag(flag: DerivedCliFlag): string {
  const parts = [`complete -c ${name}`];
  if (flag.alias) {
    parts.push(`-s ${flag.alias}`);
  }
  parts.push(`-l ${flag.long}`);
  parts.push(`-d '${escapeFishSingleQuotes(flag.description)}'`);

  const hint = getFlagHint(flag);
  if (hint) {
    switch (hint.kind) {
      case "provider-prefix":
        parts.push(
          `-x -a '${SUPPORTED_PROVIDERS.map((p) => `${p}/`).join(" ")}'`,
        );
        break;
      case "files":
        parts.push("-r -F");
        break;
      case "directories":
        parts.push("-x -a '(__fish_complete_directories)'");
        break;
      case "choices":
        parts.push(`-x -a '${hint.choices.join(" ")}'`);
        break;
      case "value":
        parts.push("-x");
        break;
    }
  }

  return parts.join(" ");
}

function fish(): string {
  const flags = deriveCliFlags();
  const nestedSubs = getNestedSubcommands();

  const subcommandLines = CLI_SUBCOMMANDS.map(
    (s) =>
      `complete -c ${name} -n '__fish_use_subcommand' -a '${escapeFishSingleQuotes(s.name)}' -d '${escapeFishSingleQuotes(s.description)}'`,
  ).join("\n");

  const nestedSections = nestedSubs
    .map((s) => {
      const lines = s.actions
        .map(
          (a) =>
            `complete -c ${name} -n '__fish_seen_subcommand_from ${s.name}' -a '${escapeFishSingleQuotes(a)}'`,
        )
        .join("\n");
      return `# ${s.name} subcommands\n${lines}`;
    })
    .join("\n\n");

  const flagLines = flags.map(formatFishFlag).join("\n");

  return `# ${name} fish completions
# Add to ~/.config/fish/completions/${name}.fish

# Subcommands
${subcommandLines}

${nestedSections}

# Global options
${flagLines}

# Reuse the same completions for the short command.
complete -c ai -w ${name}`;
}
