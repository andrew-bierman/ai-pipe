# Architecture

`ai-pipe` is a single Bun CLI. `src/index.ts` is the entry point and
command definition; it parses flags, dispatches subcommands, and runs
one-shot prompts. Everything else is a focused module with a single
responsibility, so handlers can be unit-tested without spawning the CLI.

## Module boundaries

| Module | Responsibility |
| --- | --- |
| `src/index.ts` | Citty command definition, flag validation, subcommand dispatch, `runAction` orchestration (prompt, chat, diff, chain, agent, tools, MCP, plugins). |
| `src/errors.ts` | Typed `CliError` (`code`, `exitCode`, optional `hint`), `toCliError`, `formatCliError`, and the single `reportCliError` boundary. |
| `src/diagnostics.ts` | `--verbose` config/model diagnostics and copying `apiKeys.json` entries into `process.env` (`injectApiKeys`). |
| `src/lifecycle.ts` | `fail` / `readOrFail`, stdout/stderr error handling, and `runInterruptible` (SIGINT/SIGTERM/EPIPE handling, `process.exitCode` for interrupted runs). |
| `src/session-commands.ts` | `session list|export|import|delete` handling; throws `CliError` instead of exiting. |
| `src/subcommands.ts` | `models` and `cache clear` handling and their `--help` usage text. |
| `src/config-commands.ts` | `config set|show|reset|path` handling. |
| `src/init.ts` | Interactive setup wizard (`init`). |
| `src/options.ts` | Flag schema, config loading (`loadCliConfig`), option resolution. |
| `src/config.ts` | Config file schemas and loading. |
| `src/provider.ts` | Provider registry, model resolution, credential/endpoint lookup. |
| `src/execute.ts` | Single-prompt execution, streaming, JSON output. |
| `src/chat.ts`, `src/chain.ts`, `src/diff.ts` | Chat, chain, and diff modes. |
| `src/session.ts` | Session history storage (sanitization, save/load, export/import). |
| `src/cache.ts` | Response cache. |
| `src/input.ts`, `src/media.ts`, `src/formats.ts` | Prompt/stdin/file/image input and output formatting. |

## Error handling

Handlers throw `CliError` (or let underlying errors propagate) instead
of calling `process.exit`. The single top-level boundary in
`src/index.ts` catches dispatch and `runAction` errors and calls
`reportCliError`, which prints `Error: <message>` plus an optional
`Hint:` line and exits with the error's `exitCode`. The only other
`process.exit` calls are the success paths in the `import.meta.main`
help/version intercept and the EPIPE case in `handleOutputErrors`.

## Execution lifecycle

1. `import.meta.main` installs output-error handling and intercepts
   `<subcommand> --help` / `-h` before citty sees it, so each
   subcommand prints its own usage.
2. Citty parses flags; `mainCommand.run` validates unknown/repeated/
   missing flags, loads `--env-file`, then dispatches `init`,
   `config`, `session`, `cache`, or `models`.
3. Otherwise `runAction` resolves options against config, handles
   info flags (`--providers`, `--roles`, `--templates`,
   `--completions`), reads stdin/files/images, and runs the selected
   mode (single prompt, `--chat`, `--diff`, `--chain`, or `--agent`)
   inside `runInterruptible`, which aborts on signals or a closed
   pipe so `finally` blocks can close MCP servers and plugins.

## Security invariants

- Session names are sanitized (`sanitizeSessionName`) before any path
  is built, so `../` cannot escape the history directory.
- `config.json` and `apiKeys.json` are written atomically under a
  directory lock; the default config directory is owner-only (`0700`)
  and `apiKeys.json` is `0600`.
- API keys are never printed in full: `config show` masks them, and
  `--verbose` reports only whether a credential is set, not its value.
- `--agent` requires an explicit `--agent-tools` allowlist; MCP tools
  outside it are never exposed to `execute()`.
- The published CLI disables Bun's `.env` / `bunfig.toml` autoloading
  (see the shebang in `src/index.ts`); environment files load only
  via `--env-file`.
