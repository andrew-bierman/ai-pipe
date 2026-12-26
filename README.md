# ai-pipe

<div align="center">

[![License: GPL-3.0](https://img.shields.io/badge/License-GPL--3.0-yellow.svg)](https://www.gnu.org/licenses/gpl-3.0)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.0-blue.svg)](https://www.typescriptlang.org/)
[![Bun](https://img.shields.io/badge/Bun-1.4.4-black.svg)](https://bun.sh/)

</div>

A powerful CLI for calling LLMs from the terminal. Text in, text out. Built on the [Vercel AI SDK](https://sdk.vercel.ai/) with [Bun](https://bun.sh/).

## ✨ Features

- 🤖 **20+ AI Providers** — OpenAI, Anthropic, Google, Perplexity, xAI, Mistral, Groq, DeepSeek, Cohere, Fireworks, OpenRouter, Azure AI, Together AI, Amazon Bedrock, Google Vertex AI, Ollama, Hugging Face, DeepInfra, Cerebras, Vercel AI Gateway
- 🖥️ **Local Models** — Apple Intelligence, LM Studio, Ollama, and OpenAI-compatible model servers
- 📡 **Streaming by Default** — tokens print as they arrive
- 🔄 **Pipe-friendly** — reads from stdin, writes to stdout, errors to stderr
- 📎 **File Attachments** — include file contents in prompts with `-f`
- 📋 **JSON Output** — structured response with usage and finish reason
- ⚙️ **Config Directory** — set defaults in `~/.ai-pipe/`
- 🐚 **Shell Completions** — bash, zsh, fish
- 📦 **Standalone Binary** — compile to a single executable with `bun build --compile`
- 💬 **Conversation History** — continue sessions with `-C`/`--session`
- 🖼️ **Image Input** — attach images for vision models with `--image`
- 🎭 **Roles** — saved system prompts in `~/.ai-pipe/roles/`
- 📊 **Cost Tracking** — show estimated token costs with `--cost`
- 📝 **Markdown Rendering** — formatted terminal output with `--markdown`
- 💾 **Response Caching** — skip duplicate API calls with built-in cache
- 🔔 **Update Notifications** — automatic new version alerts
- 🔧 **Tool Use** — function calling via `--tools`
- 📄 **Prompt Templates** — reusable prompt snippets with `--template`
- 📤 **Session Export/Import** — share conversations as JSON or Markdown
- 📊 **Output Formats** — structured output in JSON, YAML, CSV, or text
- 🔗 **Chain Mode** — chain multiple LLM calls sequentially with `--chain`
- 🔌 **Plugin System** — loadable extensions for custom transforms via `--plugins`
- 🔀 **Response Diffing** — compare outputs from multiple models side-by-side

## 📦 Installation

```sh
bun install -g ai-pipe
```

This installs both `ai-pipe` and `ai` as CLI commands.

Or run without installing:

```sh
bunx ai-pipe "explain monads in one sentence"
```

Also available via npm (requires [Bun](https://bun.sh/) at runtime):

```sh
npm install -g ai-pipe
npx ai-pipe "explain monads in one sentence"
```

### From source

```bash
git clone https://github.com/andrew-bierman/ai-pipe.git
cd ai-pipe
bun install
bun link
```

## 🚀 Quick Start

The fastest way to get started is with the interactive setup wizard:

```bash
ai-pipe init
```

This walks you through:
1. Selecting your AI providers (OpenAI, Anthropic, Google, etc.)
2. Entering API keys (securely masked)
3. Choosing a default model
4. Setting a default temperature

Your config is saved to `~/.ai-pipe/`. Then try:

```bash
ai-pipe "What is TypeScript?"
ai-pipe -m anthropic/claude-sonnet-4-5 "Write a haiku"
cat README.md | ai-pipe "Summarize this"
ai-pipe config show
```

## 🔑 Setup

### Local models

Start your model server and run `ai-pipe models --detect` to find models on reachable LM Studio, Ollama, and configured compatible endpoints. Run `ai-pipe models lmstudio` or `ai-pipe models ollama` to query one server directly.

```bash
# LM Studio, with the server running on its default port
ai-pipe models lmstudio
ai-pipe -m 'lmstudio/<model-id>' "write a haiku"

# Ollama, with the model already downloaded
ai-pipe -m ollama/llama3 "write a haiku"

# Gemma 4 on Ollama, using a built-in alias (pull the model first)
ollama pull gemma4:e4b
ai-pipe -m gemma4-e4b "write a haiku"

# Another OpenAI-compatible server, such as llama.cpp
AI_PIPE_LOCAL_BASE_URL=http://127.0.0.1:8080/v1 \
  ai-pipe -m 'local/<model-id>' "write a haiku"
```

See [local provider configuration](docs/providers.md#local-models) for custom endpoints and authentication.

Apple Intelligence support is built in on Macs with macOS 27. Use `apple/on-device`, with no adapter or API key. See [Apple Intelligence](#apple-intelligence).

### Cloud providers

Set an API key for a cloud provider or use `ai-pipe init` for guided setup.

```bash
# OpenAI
export OPENAI_API_KEY="sk-..."

# Anthropic
export ANTHROPIC_API_KEY="sk-ant-..."

# OpenRouter
export OPENROUTER_API_KEY="sk-or-..."

# Azure AI
export AZURE_AI_API_KEY="..."

# Together AI
export TOGETHERAI_API_KEY="..."

# Amazon Bedrock: a region, plus a bearer token or an access key pair
export AWS_REGION="us-east-1"
export AWS_BEARER_TOKEN_BEDROCK="..."
# or
export AWS_ACCESS_KEY_ID="..."
export AWS_SECRET_ACCESS_KEY="..."

# Google Vertex AI: an API key, or a project and location
export GOOGLE_VERTEX_API_KEY="..."
# or
export GOOGLE_VERTEX_PROJECT="my-project"
export GOOGLE_VERTEX_LOCATION="us-central1"

# Hugging Face
export HF_TOKEN="hf_..."

# Fireworks AI
export FIREWORKS_API_KEY="fw_..."

# Cerebras
export CEREBRAS_API_KEY="..."
```

### Loading an env file

ai-pipe does not read `.env` or `bunfig.toml` from the current directory, because an untrusted repository could use them to redirect your prompts and API keys. Name the file when you want one loaded:

```bash
ai-pipe --env-file .env "hello"
```

> 💡 **Tip:** Run `ai-pipe --providers` to see provider configuration status.

## 🚀 Usage

### Basic Usage

```bash
# Ask a question
ai-pipe "What is TypeScript?"

# Streaming response
ai-pipe "Write a poem about coding"

# Pipe content
cat main.go | ai-pipe "review this code"
echo "hello world" | ai-pipe "translate to French"
```

### Advanced Options

```bash
# Specify provider and model
ai-pipe -m anthropic/claude-sonnet-4-5 "write a haiku"
ai-pipe -m google/gemini-2.5-flash "summarize this" < article.txt

# Include file contents
ai-pipe -f main.go "review this code"
ai-pipe -f src/app.ts -f src/utils.ts "find bugs"

# Set system prompt
ai-pipe -s "you are a senior Go developer" "review this PR" < diff.txt

# JSON output
ai-pipe --json "what is 2+2"

# Disable streaming
ai-pipe --no-stream "list 3 colors"

# Adjust temperature
ai-pipe -t 1.5 "write a creative story"

# Limit output length
ai-pipe --max-output-tokens 100 "explain quantum computing"

# Warn when a request costs more than $0.05
ai-pipe --budget 0.05 "explain quantum computing"

# In chat, the budget covers the whole session, including after /clear
ai-pipe --chat --budget 1.00

# Retry up to 3 times on rate limits or transient errors
ai-pipe --retries 3 "explain recursion"
```

How `--budget` acts depends on the mode:

- **Agent loops** stop before the next model call once estimated spending passes the budget.
- **Single prompts** make one call, so ai-pipe can only warn on stderr after it finishes.
- **Chat** asks whether to continue once the session total passes the budget. With piped input, it stops with status 1 if prompts remain.

ai-pipe rejects `--budget` for models whose price it does not know.

An incomplete response exits with status 1 and is not saved to the session. ai-pipe warns on stderr when a response was cut off by the token limit or a content filter. Terminal escape sequences in model output are removed when writing to a terminal and left unchanged in pipes and files.

### Interactive chat

```sh
ai-pipe --chat --stats
```

Enter sends a message. Shift+Enter or Ctrl+J adds a line, and the up arrow recalls earlier prompts. Use `/model <id-or-alias>` to switch models, `/retry` to regenerate the last answer, and `/clear` to reset context. `/settings` shows the active request settings. Esc or Ctrl+C cancels a running response. When prompts are piped in, Ctrl+C ends the chat with status 130. Tab completes slash commands.

Interactive chat renders Markdown as it arrives. Use `--no-markdown` for plain text. A one-shot prompt with `--markdown` renders the complete response once so terminal redraw codes stay out of redirected output.

Type `/model ` followed by Tab to suggest models from the active provider. Type a provider prefix such as `/model lmstudio/` to query another provider.

### Apple Intelligence

On a Mac with macOS 27 and Apple Intelligence enabled, use the system on-device model:

```sh
ai-pipe -m apple/on-device "Summarize these notes" < notes.txt
```

ai-pipe calls Apple's built-in `fm` executable with the on-device model selected. The adapter supports text prompts and buffers output until the process completes. Apple tool calls, image inputs, and `--schema` are unavailable through this adapter. For tool loops, choose a provider with tool support.

### Agent tool loops

Use `--agent` for a single prompt that can call MCP tools and use their results to answer. Pick a model that supports tool calling and name each tool the model is authorized to run:

```sh
ai-pipe --agent --mcp ./mcp.json --agent-tools docs__search \
  --agent-steps 5 "Find the documented upload limit"
```

Tool names take the form `server__tool`, using the server key from the MCP configuration. The allowlist authorizes those tools to execute without further prompts, so use trusted server configs and grant only the tools needed for the task. Each MCP server has 15 seconds to connect and list its tools. A server that fails is skipped with a warning, and the run stops only if an allowed tool is missing. The generation defaults are five steps and 60 seconds. Change the call limit with `--agent-steps` (2–20) and the timeout with `generation.timeout` in config.

The MCP config lists servers by name. Use `command` for a local server, or `url` for a remote one:

```json
{
  "servers": {
    "docs": { "command": "bun", "args": ["./docs-server.ts"], "cwd": "/srv/docs", "env": { "LOG_LEVEL": "warn" } },
    "search": {
      "type": "http",
      "url": "https://mcp.example.com/mcp",
      "headers": { "Authorization": "Bearer your-token" }
    }
  }
}
```

For a `url`, set `type` to `http` (streamable HTTP) or `sse`, which is the default. `mcpServers` also works as the top-level key. Servers with `"disabled": true` are skipped, and other unknown keys are ignored with a warning. A server with invalid settings is skipped with a warning. A relative `cwd` starts from the directory where you run `ai-pipe`.

`--mcp` also accepts the name of a built-in preset. `gemini-docs` connects to Google's public Gemini API docs server, which needs no credentials:

```sh
ai-pipe --agent --mcp gemini-docs \
  --agent-tools gemini-docs__gemini_search_docs,gemini-docs__gemini_get_doc \
  "How do I set a thinking budget in the Gemini API?"
```

The search queries the model writes are sent to that server. A file named `gemini-docs` in the current directory takes precedence over the preset. To combine the server with others, add it to the `servers` in your own config:

```json
"gemini-docs": { "type": "http", "url": "https://gemini-api-docs-mcp.dev" }
```

Agent mode buffers the final answer for stdout and bypasses the response cache. It supports JSON output and includes token usage, tool calls, and sources across steps. Use `--chain` for fixed sequences of prompts.

### Response stats

Use `--stats` with a prompt, chat, chain, or model comparison to print timing and token counts to stderr. Streaming calls also report time to first text. Throughput is the provider-reported output token count divided by the full request time. Cache hits are reported separately.

```sh
ai-pipe --stats "summarize this" < notes.txt
ai-pipe --chat --stats
```

### Schema-validated JSON

Pass an object-shaped JSON Schema (draft 7, 2019-09, or 2020-12) to get just the validated JSON object on stdout.

```bash
ai-pipe --schema invoice.schema.json "Extract the invoice number and total" < invoice.txt
```

The command exits nonzero and writes an error to stderr if the response is invalid. Use `--json` when you want the response envelope with token usage instead.

### Response Diffing

Compare outputs from multiple models for the same prompt:

```bash
# Compare two models
ai-pipe --diff "openai/gpt-4o,anthropic/claude-sonnet-4-5" "write a haiku about coding"

# Compare with cost tracking
ai-pipe --diff "openai/gpt-4o,google/gemini-2.5-flash,anthropic/claude-sonnet-4-5" --cost "explain monads"

# JSON output for programmatic comparison
ai-pipe --diff "openai/gpt-4o,anthropic/claude-sonnet-4-5" --json "what is rust?"
```

Models are queried in parallel for speed. Each result shows the model name, response time, token usage, and optionally cost.

> 📌 **Note:** If no `provider/` prefix is given, the model defaults to `openai`. If no `-m` flag is given, it defaults to `openai/gpt-4o`.

### Available Providers

| Provider | Env Variable | Example Model |
|---|---|---|
| OpenAI | `OPENAI_API_KEY` | `openai/gpt-4o` |
| Anthropic | `ANTHROPIC_API_KEY` | `anthropic/claude-sonnet-4-5` |
| Google | `GOOGLE_GENERATIVE_AI_API_KEY` | `google/gemini-2.5-flash` |
| Perplexity | `PERPLEXITY_API_KEY` | `perplexity/sonar` |
| xAI | `XAI_API_KEY` | `xai/grok-3` |
| Mistral | `MISTRAL_API_KEY` | `mistral/mistral-large-latest` |
| Groq | `GROQ_API_KEY` | `groq/llama-3.3-70b-versatile` |
| DeepSeek | `DEEPSEEK_API_KEY` | `deepseek/deepseek-chat` |
| Cohere | `COHERE_API_KEY` | `cohere/command-r-plus` |
| Fireworks | `FIREWORKS_API_KEY` | `fireworks/accounts/fireworks/models/deepseek-v3` |
| OpenRouter | `OPENROUTER_API_KEY` | `openrouter/openrouter` |
| Azure | `AZURE_AI_API_KEY` | `azure/azure-model-id` |
| TogetherAI | `TOGETHERAI_API_KEY` | `togetherai/meta-llama/Llama-3.3-70b-Instruct` |
| Bedrock | `AWS_REGION`, and `AWS_BEARER_TOKEN_BEDROCK` or `AWS_ACCESS_KEY_ID` + `AWS_SECRET_ACCESS_KEY` | `bedrock/anthropic.claude-sonnet-4-2025-02-19` |
| Vertex | `GOOGLE_VERTEX_API_KEY`, or `GOOGLE_VERTEX_PROJECT` + `GOOGLE_VERTEX_LOCATION` | `vertex/google/cloud/llama-3.1` |
| Apple Intelligence | macOS 27 with Apple Intelligence enabled | `apple/on-device` |
| Ollama | Optional `OLLAMA_HOST` | `ollama/llama3` |
| LM Studio | Optional `LM_STUDIO_BASE_URL`, `LM_STUDIO_API_KEY` | `lmstudio/<model-id>` |
| OpenAI-compatible local server | `AI_PIPE_LOCAL_BASE_URL`, optional `AI_PIPE_LOCAL_API_KEY` | `local/<model-id>` |
| HuggingFace | `HF_TOKEN` | `huggingface/meta-llama/Llama-3.3-70b-Instruct` |
| DeepInfra | `DEEPINFRA_API_KEY` | `deepinfra/meta-llama/Llama-3.3-70b-Instruct` |
| Cerebras | `CEREBRAS_API_KEY` | `cerebras/llama3.1-8b` |
| Vercel AI Gateway | `AI_GATEWAY_API_KEY` | `gateway/openai/gpt-4o` |

## ⚙️ Configuration

### Config Directory

Create `~/.ai-pipe/` with two optional files:

**`~/.ai-pipe/config.json`** — settings:

```json
{
  "model": "anthropic/claude-sonnet-4-5",
  "system": "Be concise.",
  "temperature": 0.7,
  "maxOutputTokens": 1000
}
```

**`~/.ai-pipe/apiKeys.json`** — API keys:

```json
{
  "anthropic": "sk-ant-...",
  "openai": "sk-..."
}
```

API keys in `apiKeys.json` work as an alternative to environment variables. Environment variables always take precedence.

Use a custom config directory with `-c`:

```bash
ai-pipe -c ./my-config-dir "hello"
```

The directory also supplies roles and templates, and `ai-pipe -c <dir> config ...` reads and writes the files there.

> 🔧 **Note:** CLI flags always override config values.

### Model Aliases

Define short names for long model IDs in your config:

**`~/.ai-pipe/config.json`**:

```json
{
  "model": "claude",
  "aliases": {
    "claude": "anthropic/claude-sonnet-4-5",
    "gpt": "openai/gpt-4o",
    "gemini": "google/gemini-2.5-flash",
    "llama": "groq/llama-3.3-70b-versatile",
    "deepseek": "deepseek/deepseek-chat"
  }
}
```

Then use the short name with `-m`:

```bash
ai-pipe -m claude "write a haiku"    # expands to anthropic/claude-sonnet-4-5
ai-pipe -m gpt "explain monads"       # expands to openai/gpt-4o
ai-pipe -m gemini "summarize this"    # expands to google/gemini-2.5-flash
```

The `model` field in config also resolves aliases, so setting `"model": "claude"` uses `anthropic/claude-sonnet-4-5` as the default. An alias can point to another alias. A cycle is an error.

Set `providers.<id>.model` to choose a default model per provider, then pass just the provider name, as in `ai-pipe -m anthropic "hello"`.

### Custom Providers

Use `customProviders` in `~/.ai-pipe/config.json` to name your own OpenAI-compatible endpoints. Then run a model by its full ID, such as `ai-pipe -m edge/vendor/model "say hello"`, or give it an alias such as `fast`. [Custom provider setup](docs/providers.md#custom-providers)

### Config Commands

Manage your configuration from the command line:

```bash
# Show current config (API keys are masked)
ai-pipe config show

# Set config values
ai-pipe config set model anthropic/claude-sonnet-4-5
ai-pipe config set temperature 0.7
ai-pipe config set providers.anthropic.temperature 0.5

# Set API keys (saved to apiKeys.json, not config.json)
ai-pipe config set openai sk-your-api-key

# Reset config to defaults
ai-pipe config reset

# Print config directory path
ai-pipe config path
```

### Shell Completions

```bash
# bash — add to ~/.bashrc
eval "$(ai-pipe --completions bash)"

# zsh — add to ~/.zshrc
eval "$(ai-pipe --completions zsh)"

# fish — save to completions dir
ai-pipe --completions fish > ~/.config/fish/completions/ai-pipe.fish
```

### Prompt Templates

Save reusable prompt snippets in `~/.ai-pipe/templates/` as `.md` files. Templates can contain `{{input}}` placeholders that get replaced with your prompt text. If a template has no `{{input}}`, your input is added after it.

```bash
# Create a template
mkdir -p ~/.ai-pipe/templates
echo "Review the following code for bugs, security issues, and best practices:

{{input}}

Provide specific, actionable feedback." > ~/.ai-pipe/templates/review.md

# Use a template
ai-pipe -T review -f main.go

# Use a template with piped input
cat src/app.ts | ai-pipe -T review

# List available templates
ai-pipe --templates
```

## 🔌 Plugins

Extend ai-pipe with custom plugins that can transform prompts before sending and responses after receiving. Plugins are loaded from a JSON config file.

### Plugin Config

Create `~/.ai-pipe/plugins.json` (auto-loaded if present, or specify with `--plugins`):

```json
[
  { "path": "./my-plugin.ts", "enabled": true, "options": { "tone": "concise" } },
  { "path": "./another-plugin.js", "enabled": false }
]
```

Relative `path` entries are resolved from the directory containing the plugins config file. Each plugin's `options` object is passed to its hooks. An explicitly supplied `--plugins` file must exist; only the default `~/.ai-pipe/plugins.json` is skipped when absent.

### Writing a Plugin

A plugin is a TypeScript or JavaScript file that exports an object with a `name` and optional hooks:

```typescript
// my-plugin.ts
export default {
  name: "my-plugin",
  version: "1.0.0",

  // Transform the prompt before sending to the model
  beforeRequest: ({ prompt, model, system, options }) => {
    return `[Enhanced] ${prompt}`;
  },

  // Transform the response after receiving from the model
  afterResponse: ({ text, model, usage, options }) => {
    return text.toUpperCase();
  },

  // Called when the plugin is loaded
  init: () => {
    console.error("Plugin initialized");
  },

  // Called when the CLI exits
  cleanup: () => {
    console.error("Plugin cleaned up");
  },
};
```

### Using Plugins

```bash
# Use the default plugins config (~/.ai-pipe/plugins.json)
ai-pipe "hello"

# Use a custom plugins config
ai-pipe --plugins ./my-plugins.json "hello"
ai-pipe -P ./my-plugins.json "hello"
```

Plugins run in the order they appear in the config file. The `beforeRequest` hook chains (each plugin receives the previous plugin's output), and likewise for `afterResponse`. When any plugin defines `afterResponse`, streaming responses are buffered so the hook transforms the complete response before output; cached responses also pass through `afterResponse` before being printed. If a streamed response fails partway, the buffered text is discarded with a notice.

A hook that returns nothing leaves the text unchanged. An error in a `cleanup` hook prints a warning and does not change the exit status.

## 📊 JSON Output

Use `--json` to get structured output:

```json
{
  "text": "2 + 2 = 4",
  "model": "openai/gpt-4o",
  "usage": {
    "inputTokens": 12,
    "outputTokens": 8,
    "totalTokens": 20
  },
  "finishReason": "stop"
}
```

Pipe into `jq` for further processing:

```bash
ai-pipe --json "list 3 colors" | jq -r '.text'
```

### Output Formats

Use `--format` (or `-F`) to get structured output in different formats:

```bash
# JSON output (same as --json)
ai-pipe --format json "what is 2+2"

# YAML output
ai-pipe --format yaml "what is 2+2"

# CSV output (great for spreadsheets)
ai-pipe --format csv "list 3 colors" >> results.csv

# Text only (strips metadata)
ai-pipe --format text "hello"
```

When `--format` is used, streaming is automatically disabled (same behavior as `--json`).

## 💬 Session Management

Export, import, and manage conversation sessions:

```bash
# List all saved sessions
ai-pipe session list

# Export a session as JSON (prints to stdout)
ai-pipe session export my-chat > my-chat.json

# Export as Markdown
ai-pipe session export my-chat --format md > my-chat.md

# Import a session from a file
ai-pipe session import my-chat backup.json

# Import a session from stdin
cat backup.json | ai-pipe session import my-chat

# Overwrite an existing session
ai-pipe session import my-chat backup.json --force

# Delete a session
ai-pipe session delete my-chat
```

If another process changes a session while a request is running, ai-pipe reports an error instead of overwriting the other turn.

## 🔗 Chain Mode

Chain multiple LLM calls where the output of one becomes the input to the next. Create a chain config JSON file defining the steps:

**`chain.json`**:

```json
[
  { "prompt": "Translate to French: {{input}}" },
  { "prompt": "Summarize in one sentence: {{input}}" },
  { "model": "anthropic/claude-sonnet-4-5", "prompt": "Rate the quality of this translation 1-10: {{input}}" }
]
```

Each step can optionally override the `model` and `system` prompt. The `{{input}}` placeholder is replaced with the output from the previous step (or the initial prompt for the first step).

```bash
# Run a chain
ai-pipe --chain chain.json "Hello, how are you today?"

# With verbose output (shows intermediate steps on stderr)
ai-pipe --chain chain.json --verbose "Hello world"

# Pipe into a chain
cat article.md | ai-pipe --chain summarize-chain.json

# Combine with other flags
ai-pipe --chain chain.json --json "Hello world"
ai-pipe --chain chain.json --markdown "Hello world"
```

`--json` reports token usage summed across all steps.

Unknown keys in a step are errors. The chain stops with status 1 if a step other than the last returns no text. The default model needs credentials only when a step leaves out `model`.

> **Note:** Chain mode is always non-streaming. Each step needs the full output before the next step can begin.

## ✂️ File Slicing (Gemini)

With `google/` and `vertex/` models, `-f` sends PDF, Office, OpenDocument, audio, and video files natively. Slicing flags select the parts to process, so you pay only for those. They need Gemini 3 or later.

```bash
ai-pipe -m google/gemini-4-neon -f report.pdf --page-range 3-7 "summarize the revenue chart"
ai-pipe -m google/gemini-4-neon -f model.xlsx --sheet 2 --cells A1:H50 --layers data,formulas "audit these formulas"
ai-pipe -m google/gemini-4-neon -f demo.mp4 --time-range 1:30-2:45 --fps 2 --resolution low "what happens here?"
```

Each flag applies to every attached file of a matching type. See [Slicing files](docs/providers.md#slicing-files) for all values and limits.

## 🛠️ Command Options

```
Usage: ai-pipe [command|options] [prompt...]

Commands:
  init                         Interactive setup wizard
  config show                  Show current configuration
  config set <key> <value>     Set a config value
  config reset                 Reset config to defaults
  config path                  Print config directory path
  session list                 List all saved sessions
  session export <name>        Export a session (--format json|md)
  session import <name> [file] Import a session (add --force to overwrite)
  session delete <name>        Delete a session
  models [provider]            List model IDs (--detect probes local servers)
  cache clear                  Remove cached responses

Options:
  -m, --model <model>          Model in provider/model-id format
  -s, --system <prompt>        System prompt
  -r, --role <name>            Use a saved role from ~/.ai-pipe/roles/
  -f, --file <path>            Include file contents in prompt (repeatable)
  -i, --image <path>           Include image in prompt for vision models (repeatable)
  --page-range <range>         Pages of attached documents (3-7, 3, 3- or -7)
  --sheet <n>                  Sheet of attached spreadsheets, counted from 1
  --cells <range>              Cells of attached spreadsheets (A1:H50)
  --time-range <range>         Part of attached audio or video (90-165, 1:30-2:45)
  --fps <n>                    Frames per second to sample from video (up to 24)
  --resolution <level>         Media resolution (low, medium, high, ultra-high)
  --layers <list>              Content layers to read, such as page-text or formulas
  -j, --json                   Output full JSON response object
  -F, --format <fmt>           Output format (json, yaml, csv, text)
      --agent                  Run one prompt with a bounded MCP tool loop
      --agent-tools <names>    Comma-separated tool execution allowlist
      --agent-steps <count>    Maximum model calls (2–20, default 5)
  --no-stream                  Wait for full response, then print
  --markdown                   Render markdown output (--no-markdown for plain text in chat)
  -t, --temperature <n>        Sampling temperature (0-2)
  --max-output-tokens <n>      Maximum tokens to generate
  -c, --config <path>          Path to config directory
  --env-file <path>            Load environment variables from a file
  -C, --session <name>         Session name for conversation history
  --providers                  List supported providers and their API key status
  --roles                      List available roles from ~/.ai-pipe/roles/
  --completions <shell>        Generate shell completions (bash, zsh, fish)
  -T, --template <name>        Use a prompt template from ~/.ai-pipe/templates/
  --templates                  List available templates
  --cost                       Show estimated token costs
  -B, --budget <amount>        Dollar budget (stops agent loops, warns otherwise)
  --retries <n>                Retry on rate limit or transient errors (0=none)
  -D, --diff <models>           Compare models (comma-separated)
  --tools <path>               Load tool definitions from JSON config
  --chain <path>               Path to chain config JSON for multi-step LLM calls
  -v, --verbose                Show diagnostics and intermediate chain outputs on stderr
  -P, --plugins <path>         Load plugins from JSON config
  --no-cache                   Disable response caching
  --no-update-check            Disable update version check
  -V, --version                Print version
  -h, --help                   Print help
```

Unknown flags and flags that the selected mode does not support are errors. See the [API reference](docs/api.md#unsupported-combinations).

## 📦 Building & Distribution

Compile to a standalone binary:

```bash
# Current platform
bun run build

# Cross-platform builds
bun run build:mac        # macOS ARM
bun run build:mac-x64    # macOS Intel
bun run build:linux      # Linux x64
bun run build:linux-arm  # Linux ARM
bun run build:all        # All targets
```

Binaries are output to `dist/`.

## 🧪 Development

```bash
# Install dependencies
bun install

# Run tests
bun test

# Type checking
bun run typecheck     # TypeScript type checking
```

## 🚀 Releasing

Include at least a patch bump in any PR that changes shipped code.

```sh
bun pm version patch --no-git-tag-version
```

Use `minor` or `major` when appropriate. When a higher version lands on `main`, GitHub Actions tests it, tags the merge commit, and publishes the release binaries and packages. For a retry, re-run the failed jobs or dispatch the Release workflow on `main` or the matching version tag.

## 🗺️ Roadmap

- [x] **Streaming by default** — tokens print as they arrive
- [x] **Pipe-friendly** — reads from stdin, writes to stdout, errors to stderr
- [x] **JSON output** — structured response with usage and finish reason
- [x] **Config directory** — set defaults in `~/.ai-pipe/`
- [x] **Shell completions** — bash, zsh, fish
- [x] **Standalone binary** — compile to a single executable with `bun build --compile`
- [x] **Cloud and local providers** — OpenAI, Anthropic, Google, LM Studio, Ollama, and more
- [x] **npm publishing** — `npm install -g ai-pipe` / `bun install -g ai-pipe`
- [x] **File attachments** — include file contents in prompts with `-f`
- [x] **Conversation history** — continue previous conversations with `-C`, named sessions with `--session`
- [x] **Image input** — attach images for vision models with `--image`
- [x] **Roles** — saved system prompts in `~/.ai-pipe/roles/` (e.g. `ai-pipe --role reviewer`)
- [x] **Markdown rendering** — syntax-highlighted, formatted output in the terminal
- [x] **Cost tracking** — show estimated token costs per request
- [x] **Response caching** — skip duplicate API calls for identical prompts
- [x] **Update notifications** — check for new versions and prompt to upgrade
- [x] **Tool use** — function calling and MCP support
- [x] **Interactive chat mode** — back-and-forth conversation with `--chat`
- [x] **MCP support** — Model Context Protocol via `@ai-sdk/mcp`
- [x] **Provider-specific defaults** — per-provider temperature/maxTokens in config
- [x] **Streaming Markdown in chat** — progressive rendering in the interactive terminal
- [x] **Config commands** — `ai-pipe init` wizard, `config set/show/reset/path`
- [x] **citty migration** — replaced Commander.js with citty (UnJS)
- [x] **Prompt templates** — reusable prompt snippets in `~/.ai-pipe/templates/`
- [x] **Output formats** — CSV, YAML, JSON, text structured output modes
- [x] **Session export/import** — share conversations as JSON/Markdown
- [x] **Token budget** — set a max spend per session with `--budget`
- [x] **Model aliases** — short names for long model IDs in config
- [x] **Retry with backoff** — automatic retry on rate limits and transient errors
- [x] **Piped chain mode** — chain multiple LLM calls with `--chain`
- [x] **Plugin system** — loadable extensions for custom providers/transforms
- [x] **Response diffing** — compare outputs across models for same prompt

## 📚 Documentation

- [API Reference](docs/api.md)
- [Provider Configuration](docs/providers.md)
- [Examples](docs/examples.md)
- [Release & Distribution Runbook](docs/release.md)
- [Contributing Guide](CONTRIBUTING.md)

## 🤝 Contributing

Contributions are welcome!

1. Fork the repository
2. Create your feature branch (`git checkout -b feature/amazing-feature`)
3. Commit your changes (`git commit -m 'Add amazing feature'`)
4. Push to the branch (`git push origin feature/amazing-feature`)
5. Open a Pull Request

## 📄 License

This project is licensed under the GNU General Public License v3.0 - see the [LICENSE](LICENSE) file for details.

## 🙏 Acknowledgments

- [Vercel](https://vercel.com/) for the amazing AI SDK
- [Bun](https://bun.sh/) for the fast JavaScript runtime
- All our amazing contributors and users!

---

<div align="center">

**Built with ❤️ using ai-pipe**

</div>
