# API Reference

Complete reference for every `ai-pipe` CLI flag, output format, and behavior.

## Synopsis

```
ai-pipe [options] [prompt...]
```

Prompt words are joined with spaces. If no prompt is given and no stdin is available, the help text is printed.

## Options

### Prompt & Context

| Flag | Short | Type | Default | Description |
|------|-------|------|---------|-------------|
| `[prompt...]` | | string | | Prompt text. Multiple words are joined with spaces. |
| `--system <prompt>` | `-s` | string | | System prompt sent before the user prompt. |
| `--role <name>` | `-r` | string | | Load a role file from `roles/<name>.md` in the config directory and apply its content as the system prompt. Ignored if `--system` is also provided. |
| `--file <path>` | `-f` | string | | Include file contents in the prompt. Repeatable for multiple files. |
| `--image <path>` | `-i` | string | | Include an image in the prompt for vision models. Repeatable. |
| `--page-range <range>` | | string | | Pages of attached documents, counted from 1: `3-7`, `3`, `3-`, or `-7`. [Google and Vertex only](providers.md#slicing-files). |
| `--sheet <n>` | | string | | Sheet of attached spreadsheets, counted from 1. Google and Vertex only. |
| `--cells <range>` | | string | | Cell or range of attached spreadsheets, such as `B5` or `A1:H50`. Google and Vertex only. |
| `--time-range <range>` | | string | | Part of attached audio or video, in seconds or `[h:]mm:ss`: `90-165`, `1:30-2:45`, `1:30-`, or `-2:45`. Google and Vertex only. |
| `--fps <n>` | | string | | Frames per second to sample from attached video, above 0 and up to 24. Google and Vertex only. |
| `--resolution <level>` | | string | | `low`, `medium`, `high`, or `ultra-high` for attached documents, spreadsheets, video, and images. Google and Vertex only. |
| `--layers <list>` | | string | | Comma-separated content layers to read. Google and Vertex only. |

### Model & Provider

| Flag | Short | Type | Default | Description |
|------|-------|------|---------|-------------|
| `--model <model>` | `-m` | string | `openai/gpt-4o` | Model in `provider/model-id` format. If no provider prefix is given, defaults to `openai`. |

### Output

| Flag | Short | Type | Default | Description |
|------|-------|------|---------|-------------|
| `--json` | `-j` | boolean | `false` | Output the full JSON response object (text, model, usage, finishReason). |
| `--raw` | | boolean | `false` | Include the raw provider response body, headers, id, model id, and reasoning in JSON output. |
| `--schema <path>` | | string | | Validate and output compact JSON matching a JSON Schema file. Single prompts only; cannot be combined with `--json`, `--raw`, `--format`, `--markdown`, `--chat`, `--diff`, or `--chain`. |
| `--format <fmt>` | `-F` | string | `json` with `--json` | Output format: `json`, `yaml`, `csv`, or `text`. Disables streaming. |
| `--no-stream` | | boolean | `false` | Wait for the full response before printing. Streaming is on by default. |
| `--markdown` | | boolean | `false` | Render the response as formatted markdown in the terminal with ANSI colors, headings, code highlighting, and other formatting via `Bun.markdown.ansi()`. |
| `--stats` | | boolean | `false` | Print token counts, timing, and throughput to stderr for prompts, chat, chain, and `--diff`. |
| `--cost` | | boolean | `false` | Show estimated cost of the request on stderr after the response. |
| `--cache` / `--no-cache` | | boolean | `true` | Cache eligible non-streaming responses for one hour, or disable response caching. |

### Generation Parameters

| Flag | Short | Type | Default | Description |
|------|-------|------|---------|-------------|
| `--temperature <n>` | `-t` | float | Provider default | Sampling temperature. Range: `0` to `2`. |
| `--max-output-tokens <n>` | | integer | Provider default | Maximum number of tokens to generate. |
| `--retries <n>` | | integer | Provider default | Number of retries on rate-limit or transient errors (`0` disables retries). |

### Modes & Advanced

| Flag | Short | Type | Default | Description |
|------|-------|------|---------|-------------|
| `--chat` | | boolean | `false` | Start interactive chat mode. Cannot be combined with prompt words, `-f`, `-T`, `-C`, `--json`, or `--format`. |
| `--template <name>` | `-T` | string | | Apply a prompt template from `~/.ai-pipe/templates/<name>.md`. `{{input}}` is replaced with the prompt; without it, the prompt is appended. |
| `--templates` | | boolean | `false` | List available templates from `~/.ai-pipe/templates/`. |
| `--tools <path>` | | string | | Load tool definitions from a JSON config file. |
| `--mcp <path>` | | string | | Path to an MCP server config JSON file, or the `gemini-docs` preset. Requires `--agent`. |
| `--agent` | | boolean | `false` | Run a one-shot bounded tool loop using explicitly authorized MCP tools. Requires `--mcp` and `--agent-tools`. |
| `--agent-tools <names>` | | string | | Comma-separated MCP tool names (`server__tool`) authorized to execute. Requires `--agent`. |
| `--agent-steps <n>` | | integer | `5` | Maximum model calls in agent mode. Range: `2` to `20`. |
| `--budget <amount>` | `-B` | number | | Dollar budget. Stops agent loops and chat when reached; single requests warn after spending. Rejected for models with unknown pricing. |
| `--chain <path>` | | string | | Path to a chain config JSON file for sequential multi-step LLM calls. Chain mode is always non-streaming. |
| `--verbose` | `-v` | boolean | `false` | Show config/provider diagnostics and intermediate chain outputs on stderr. |
| `--plugins <path>` | `-P` | string | `~/.ai-pipe/plugins.json` | Load plugins from a JSON config file. An explicitly supplied file must exist; the default file is optional. |
| `--diff <models>` | `-D` | string | | Compare comma-separated models on the same prompt (at least 2 models). |

### Sessions

| Flag | Short | Type | Default | Description |
|------|-------|------|---------|-------------|
| `--session <name>` | `-C` | string | | Session name for conversation history. Messages are stored in `~/.ai-pipe/history/<name>.json`. |
| `--force` | | boolean | `false` | Overwrite an existing session when using `session import`. |

### Configuration

| Flag | Short | Type | Default | Description |
|------|-------|------|---------|-------------|
| `--config <path>` | `-c` | string | `~/.ai-pipe` | Path to a custom config directory. Applies to settings, API keys, roles, templates, and the `config` subcommands. |
| `--env-file <path>` | | string | | Load environment variables from a file. `.env` in the current directory is never loaded automatically. |

### Info & Utility

| Flag | Short | Type | Default | Description |
|------|-------|------|---------|-------------|
| `--providers` | | boolean | `false` | List all supported providers and whether their API keys are set. |
| `--roles` | | boolean | `false` | List available role files from `~/.ai-pipe/roles/`. |
| `--completions <shell>` | | string | | Generate shell completions. Supported: `bash`, `zsh`, `fish`. |
| `--no-update-check` | | boolean | `false` | Disable the post-run update version check. |
| `--version` | `-V` | boolean | | Print the version number and exit. |
| `--help` | `-h` | boolean | | Print the help text and exit. |

## Subcommands

| Command | Description |
|---------|-------------|
| `init` | Run the interactive setup wizard. |
| `models [provider]` | List advertised model IDs. `--detect` probes configured and local endpoints and skips unreachable ones. |
| `config set <key> <value>` | Set a config value in `config.json`, or save an API key to `apiKeys.json` when `<key>` is a provider name. |
| `config show` | Show the current configuration with API keys masked. |
| `config reset` | Reset `config.json` to defaults (API keys are not affected). |
| `config path` | Print the config directory path. |
| `session list` | List saved sessions. |
| `session export <name> [--format json\|md]` | Export a session (default `json`). |
| `session import <name> [file] [--force]` | Import a session from a file or stdin, optionally overwriting an existing one. |
| `session delete <name>` | Delete a session. |
| `cache clear` | Delete all cached responses. |

## Unsupported Combinations

ai-pipe exits with status 1 and names the conflict instead of ignoring a flag that has no effect in the selected mode. This covers `--chat`, `--diff`, `--chain`, and `--agent`. For example, `--chat` cannot be combined with prompt words, `-f`, `-T`, `-C`, `--json`, or `--format`, and `--image` works only with single prompts. Unknown flags are errors too, so `--max-tokens 100` is rejected and never becomes part of the prompt.

## Flag Examples

```bash
# Specify a model
ai-pipe -m anthropic/claude-sonnet-4-5 "hello"

# System prompt
ai-pipe -s "You are a pirate" "tell me about the sea"

# Use a role file
ai-pipe -r reviewer -f main.go

# Attach multiple files
ai-pipe -f src/app.ts -f src/utils.ts "find bugs in these files"

# Attach an image (vision models)
ai-pipe -i screenshot.png "describe this image"

# JSON output
ai-pipe -j "what is 2+2"

# Disable streaming
ai-pipe --no-stream "list 3 colors"

# Render markdown
ai-pipe --markdown "explain monads with code examples"

# Show cost
ai-pipe --cost "write a poem"

# Set temperature
ai-pipe -t 0.0 "what is the capital of France"

# Max tokens
ai-pipe --max-output-tokens 50 "write a short haiku"

# Use a session
ai-pipe -C mychat "hello, who are you?"
ai-pipe -C mychat "what did I just ask?"

# Custom config directory
ai-pipe -c ./project-config "summarize this"

# List providers
ai-pipe --providers

# List roles
ai-pipe --roles

# Generate shell completions
eval "$(ai-pipe --completions bash)"
```

## JSON Output Schema

When `--json` / `-j` is used, the response is a JSON object written to stdout:

```json
{
  "text": "The response text from the model.",
  "model": "openai/gpt-4o",
  "usage": {
    "inputTokens": 12,
    "outputTokens": 48,
    "totalTokens": 60,
    "inputTokenDetails": {
      "noCacheTokens": 12,
      "cacheReadTokens": 0,
      "cacheWriteTokens": 0
    },
    "outputTokenDetails": {
      "textTokens": 48,
      "reasoningTokens": 0
    }
  },
  "finishReason": "stop"
}
```

### Fields

| Field | Type | Description |
|-------|------|-------------|
| `text` | string | The generated text response. |
| `model` | string | The model string used (in `provider/model-id` format). |
| `usage.inputTokens` | number? | Number of input tokens consumed. Optional; may be absent depending on the provider. |
| `usage.outputTokens` | number? | Number of output tokens generated. Optional; may be absent depending on the provider. |
| `usage.totalTokens` | number? | Total tokens (input + output). Optional; may be absent depending on the provider. |
| `usage.inputTokenDetails` | object | Breakdown of input token types (optional, provider-dependent). |
| `usage.inputTokenDetails.noCacheTokens` | number | Tokens not served from cache. |
| `usage.inputTokenDetails.cacheReadTokens` | number | Tokens served from prompt cache. |
| `usage.inputTokenDetails.cacheWriteTokens` | number | Tokens written to prompt cache. |
| `usage.outputTokenDetails` | object | Breakdown of output token types (optional, provider-dependent). |
| `usage.outputTokenDetails.textTokens` | number | Standard text output tokens. |
| `usage.outputTokenDetails.reasoningTokens` | number | Tokens used for chain-of-thought reasoning. |
| `usage.raw` | object? | Provider-specific raw token usage data, when available. |
| `finishReason` | string | Why generation stopped: `"stop"`, `"length"`, `"content-filter"`, etc. |
| `sources` | array? | URL sources returned by the model: `{ url, title? }`. |
| `reasoning` | string? | Model reasoning text when the provider returns it. |
| `toolCalls` | array? | Tool calls made while generating the response (id, name, input, optional type/providerExecuted). |
| `providerMetadata` | object? | Provider-specific response metadata. |
| `response` | object? | Raw provider response id, modelId, headers, and body when `--raw` is set. |

**Note:** The `inputTokenDetails` and `outputTokenDetails` fields are optional and only present when the provider returns them. Not all providers support token detail breakdowns. Optional fields such as `sources`, `reasoning`, `toolCalls`, `providerMetadata`, and `response` are included only when present. `--format yaml` preserves these fields and token detail breakdowns.

## Exit Codes

| Code | Meaning |
|------|---------|
| `0` | Success. Response was generated and written to stdout. |
| `1` | Error. Validation failure, missing API key, file not found, API error, incomplete response, or invalid options. `--diff` exits with 1 when every model fails. The error message is written to stderr. |

## stdin / stdout / stderr Behavior

`ai-pipe` is designed to be a well-behaved Unix citizen:

| Stream | Content |
|--------|---------|
| **stdin** | Optional piped input. Appended to the prompt after any argument text and file contents. Detected automatically via `isTTY` check. |
| **stdout** | The model's response text. In streaming mode, tokens are written as they arrive. In `--json` mode, the full JSON object is written. Terminal escape sequences from the model are removed when stdout is a terminal. |
| **stderr** | Error messages (prefixed with `Error:`), cost information (`--cost` flag), warnings when a response was cut off (`length`) or filtered (`content-filter`), and diagnostics. Never mixed with response output. |

### Prompt Assembly Order

When multiple input sources are used, the final prompt is assembled in this order:

1. **Argument text** -- the `[prompt...]` positional arguments, joined with spaces
2. **File contents** -- each `--file` path, formatted as `# <path>\n```\n<content>\n````. For `google/` and `vertex/` models, PDF, Office, audio, and video files are attached natively instead
3. **stdin** -- the full piped input, trimmed

All parts are joined with double newlines.

### Streaming vs Non-Streaming

| Mode | Behavior |
|------|----------|
| **Streaming** (default) | Tokens are written to stdout as they arrive from the API. A trailing newline is added when the stream ends. |
| **Non-streaming** (`--no-stream`) | The full response is buffered, then written to stdout at once with a trailing newline. |
| **JSON** (`--json`) | Implies non-streaming. The full response is collected, then the JSON object is printed. |

### Session Mode

When `--session <name>` / `-C <name>` is used:

- Conversation history is loaded from `~/.ai-pipe/history/<name>.json`
- The current user message is appended to the history
- The full message array is sent to the model
- The assistant's response is appended and the history file is saved
- If another process changed the file during the request, ai-pipe reports an error and leaves that file unchanged
- Incomplete and empty responses are not saved
- Characters other than letters, numbers, hyphens, and underscores are replaced in the file name, and a short hash is added to keep different names separate

## Priority / Override Order

Settings resolve in this order (first wins):

1. CLI flags (`--model`, `--system`, `--temperature`, etc.)
2. Config file values (`~/.ai-pipe/config.json`)
3. Built-in defaults (`openai/gpt-4o`, streaming on, etc.)

For API keys:

1. Environment variables (`OPENAI_API_KEY`, etc.)
2. Config file keys (`~/.ai-pipe/apiKeys.json`)

## Shell Completions

Generate and install tab-completions for your shell:

```bash
# bash -- add to ~/.bashrc
eval "$(ai-pipe --completions bash)"

# zsh -- add to ~/.zshrc
eval "$(ai-pipe --completions zsh)"

# fish -- save to completions directory
ai-pipe --completions fish > ~/.config/fish/completions/ai-pipe.fish
```

Completions cover all flags, provider prefixes for `--model`, file paths for `--file`, directories for `--config`, and shell names for `--completions`.
