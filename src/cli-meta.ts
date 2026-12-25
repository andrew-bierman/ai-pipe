import type { ArgsDef } from "citty";
import { APP } from "./constants.ts";

/** Built-in CLI flag metadata not declared in citty's mainCommand.args. */
export interface BuiltinCliFlag {
  readonly name: string;
  readonly alias: string;
  readonly description: string;
}

/** Top-level CLI subcommand metadata for usage rendering and completions. */
export interface CliSubcommand {
  readonly name: string;
  readonly usageName: string;
  readonly description: string;
  readonly actions?: readonly string[];
}

/**
 * Main CLI argument definitions passed to citty's defineCommand.
 *
 * Repeatable flags (-f, -i) are still parsed separately via
 * parseRepeatableFlag() because citty does not support repeatable options natively.
 */
export const CLI_ARGS = {
  detect: {
    type: "boolean",
    description: "Probe configured and local endpoints with the models command",
  },
  model: {
    type: "string",
    alias: "m",
    description: "Model in provider/model-id format",
  },
  system: {
    type: "string",
    alias: "s",
    description: "System prompt",
  },
  role: {
    type: "string",
    alias: "r",
    description: `Use a role from ~/${APP.configDirName}/roles/`,
  },
  file: {
    type: "string",
    alias: "f",
    description:
      "Include file in prompt; google/vertex read PDF, Office, audio and video natively (repeatable)",
  },
  image: {
    type: "string",
    alias: "i",
    description: "Include image in prompt for vision models (repeatable)",
  },
  pageRange: {
    type: "string",
    description:
      "Pages of attached documents (3-7, 3, 3- or -7; google/vertex)",
  },
  sheet: {
    type: "string",
    description:
      "Sheet of attached spreadsheets, counted from 1 (google/vertex)",
  },
  cells: {
    type: "string",
    description: "Cells of attached spreadsheets (A1:H50; google/vertex)",
  },
  timeRange: {
    type: "string",
    description:
      "Part of attached audio or video (90-165, 1:30-2:45; google/vertex)",
  },
  fps: {
    type: "string",
    description: "Frames per second to sample from video (0-24; google/vertex)",
  },
  resolution: {
    type: "string",
    description:
      "Media resolution (low, medium, high, ultra-high; google/vertex)",
  },
  layers: {
    type: "string",
    description:
      "Content layers to read, such as page-text or formulas (google/vertex)",
  },
  json: {
    type: "boolean",
    alias: "j",
    description: "Output full JSON response object",
    default: false,
  },
  raw: {
    type: "boolean",
    description:
      "Include raw provider response body, headers, and reasoning in JSON output",
    default: false,
  },
  schema: {
    type: "string",
    description: "Output validated JSON using a JSON Schema file",
  },
  format: {
    type: "string",
    alias: "F",
    description: "Output format (json, yaml, csv, text)",
  },
  stream: {
    type: "boolean",
    description: "Stream output as it arrives",
    negativeDescription: "Wait for full response, then print",
    default: true,
  },
  force: {
    type: "boolean",
    description: "Overwrite an existing session when using session import",
  },
  cache: {
    type: "boolean",
    description: "Enable response caching",
    negativeDescription: "Disable response caching",
    default: true,
  },
  markdown: {
    type: "boolean",
    description: "Render markdown output",
    negativeDescription: "Display plain text in chat",
  },
  stats: {
    type: "boolean",
    description: "Print token counts and timing to stderr",
    default: false,
  },
  cost: {
    type: "boolean",
    description: "Show estimated cost of the request",
    default: false,
  },
  chat: {
    type: "boolean",
    description: "Start interactive chat mode",
    default: false,
  },
  temperature: {
    type: "string",
    alias: "t",
    description: `Sampling temperature (${APP.temperature.min}-${APP.temperature.max})`,
  },
  maxOutputTokens: {
    type: "string",
    description: "Maximum tokens to generate",
  },
  config: {
    type: "string",
    alias: "c",
    description: "Path to config directory",
  },
  envFile: {
    type: "string",
    description: "Load environment variables from a file (never overrides)",
  },
  session: {
    type: "string",
    alias: "C",
    description: "Session name for conversation history",
  },
  providers: {
    type: "boolean",
    description: "List supported providers and their API key status",
    default: false,
  },
  roles: {
    type: "boolean",
    description: `List available roles from ~/${APP.configDirName}/roles/`,
    default: false,
  },
  template: {
    type: "string",
    alias: "T",
    description: `Use a template from ~/${APP.configDirName}/templates/`,
  },
  templates: {
    type: "boolean",
    description: `List available templates from ~/${APP.configDirName}/templates/`,
    default: false,
  },
  completions: {
    type: "string",
    description: `Generate shell completions (${APP.supportedShells.join(", ")})`,
  },
  retries: {
    type: "string",
    description: "Number of retries on rate limit or transient errors",
  },
  tools: {
    type: "string",
    description: "Path to tools configuration file (JSON)",
  },
  mcp: {
    type: "string",
    description: "Path to MCP config file (JSON), or a preset: gemini-docs",
  },
  agent: {
    type: "boolean",
    description: "Run a bounded tool loop with explicitly authorized MCP tools",
  },
  agentTools: {
    type: "string",
    description: "Comma-separated MCP tool names authorized to execute",
  },
  agentSteps: {
    type: "string",
    description: "Maximum agent model calls (2–20, default 5)",
  },
  budget: {
    type: "string",
    alias: "B",
    description:
      "Dollar budget: stops agents and chats, warns after single requests",
  },
  chain: {
    type: "string",
    description: "Path to chain config JSON file for multi-step LLM calls",
  },
  verbose: {
    type: "boolean",
    alias: "v",
    description:
      "Show config/provider diagnostics and intermediate chain outputs on stderr",
    default: false,
  },
  plugins: {
    type: "string",
    alias: "P",
    description: "Path to plugins configuration file (JSON)",
  },
  diff: {
    type: "string",
    alias: "D",
    description:
      "Compare models (comma-separated, e.g., openai/gpt-4o,anthropic/claude-sonnet-4-5)",
  },
  updateCheck: {
    type: "boolean",
    description: "Check for updates after execution",
    negativeDescription: "Disable update notifications",
    default: true,
  },
} as const satisfies ArgsDef;

/** Built-in flags provided by citty rather than CLI_ARGS. */
export const BUILTIN_CLI_FLAGS = [
  {
    name: "version",
    alias: "V",
    description: "Show version",
  },
  {
    name: "help",
    alias: "h",
    description: "Show help",
  },
] as const satisfies readonly BuiltinCliFlag[];

/** Top-level CLI subcommands and their nested actions. */
export const CLI_SUBCOMMANDS = [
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
    description: "Manage conversation sessions (list, export, import, delete)",
    actions: ["list", "export", "import", "delete"],
  },
  {
    name: "cache",
    usageName: "cache clear",
    description: "Delete cached responses",
    actions: ["clear"],
  },
] as const satisfies readonly CliSubcommand[];
