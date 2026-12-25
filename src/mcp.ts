import { ChildProcess } from "node:child_process";
import { stat } from "node:fs/promises";
import { resolve } from "node:path";
import {
  createMCPClient,
  type MCPClient,
  type MCPTransport,
} from "@ai-sdk/mcp";
import { Experimental_StdioMCPTransport } from "@ai-sdk/mcp/mcp-stdio";
import type { Tool } from "ai";
import { z } from "zod";
import { sanitizeForTerminal } from "./terminal.ts";

/** Schema for a single stdio-based MCP server configuration. */
export const StdioServerConfigSchema = z.object({
  // Other tools write this in their `mcpServers` entries.
  type: z.literal("stdio").optional(),
  command: z.string(),
  args: z.array(z.string()).optional(),
  env: z.record(z.string(), z.string()).optional(),
  cwd: z.string().optional(),
  disabled: z.boolean().optional(),
});

/** Schema for a single URL-based MCP server configuration. */
export const URLServerConfigSchema = z.object({
  url: z.string().url(),
  /** "http" is streamable HTTP. Defaults to "sse". */
  type: z
    .enum(["http", "streamable-http", "sse"])
    .transform((type) => (type === "streamable-http" ? "http" : type))
    .optional(),
  headers: z.record(z.string(), z.string()).optional(),
  disabled: z.boolean().optional(),
});

/** A single MCP server configuration (stdio or URL). */
export type ServerConfig =
  | z.infer<typeof StdioServerConfigSchema>
  | z.infer<typeof URLServerConfigSchema>;

/**
 * Schema for a single MCP server entry (stdio or URL).
 *
 * A z.union would report the failures of both variants, so the keys pick one.
 */
export const ServerConfigSchema = z
  .looseObject({})
  .transform((entry, ctx): ServerConfig => {
    const hasUrl = Object.hasOwn(entry, "url");
    if (hasUrl === Object.hasOwn(entry, "command")) {
      ctx.addIssue(
        hasUrl
          ? 'set either "command" or "url", not both'
          : 'needs a "command" or a "url"',
      );
      return z.NEVER;
    }
    const result = (
      hasUrl ? URLServerConfigSchema : StdioServerConfigSchema
    ).safeParse(entry);
    if (result.success) return result.data;
    for (const { message, path } of result.error.issues) {
      ctx.addIssue({ code: "custom", message, path });
    }
    return z.NEVER;
  });

/** Schema for the full MCP config file. */
export const MCPConfigSchema = z.object({
  servers: z.record(z.string(), ServerConfigSchema),
});

/** The full MCP config file format. */
export type MCPConfig = z.infer<typeof MCPConfigSchema>;

/** Configs built into ai-pipe, by the name that `--mcp` accepts. */
export const MCP_PRESETS: Readonly<Record<string, MCPConfig>> = {
  // Google's public Gemini API docs server. It needs no credentials.
  "gemini-docs": {
    servers: {
      "gemini-docs": { type: "http", url: "https://gemini-api-docs-mcp.dev" },
    },
  },
};

/** Check whether a server config uses stdio transport. */
function isStdioConfig(
  config: ServerConfig,
): config is z.infer<typeof StdioServerConfigSchema> {
  return "command" in config;
}

const errorMessage = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

const MAX_ERROR_LENGTH = 300;

/** An error message for display. Servers can put whole pages in theirs. */
function briefError(error: unknown): string {
  const message = errorMessage(error).replace(/\s+/g, " ").trim();
  return message.length > MAX_ERROR_LENGTH
    ? `${message.slice(0, MAX_ERROR_LENGTH)}…`
    : message;
}

function warn(message: string): void {
  console.warn(sanitizeForTerminal(`Warning: ${message}`, process.stderr));
}

/** Warn about keys that are ignored, which may be typos. */
function warnUnknownKeys(where: string, value: object, known: object): void {
  const unknown = Object.keys(value).filter(
    (key) => !Object.hasOwn(known, key),
  );
  if (unknown.length === 0) return;
  const keys = unknown.map((key) => JSON.stringify(key)).join(", ");
  warn(`Ignoring unknown keys in ${where}: ${keys}`);
}

/**
 * Find a setting that can't work, where the error from connecting would be
 * misleading or show a secret. The result must not contain args, env or headers.
 */
async function findProblem(server: ServerConfig): Promise<string | undefined> {
  if (!isStdioConfig(server)) {
    // Bun accepts URLs without a scheme, such as localhost:3000/mcp.
    if (/^(?!https?:)[a-z][a-z\d+.-]*:\/\//i.test(server.url)) {
      return '"url" must start with http:// or https://';
    }
    const names = Object.keys(server.headers ?? {});
    return names.every((name) => /^[\w!#$%&'*+.^`|~-]+$/.test(name))
      ? undefined
      : '"headers" has an invalid name. Names cannot be empty or contain spaces or colons';
  }
  const { command, args = [], env = {}, cwd } = server;
  if (!command.trim()) return '"command" is empty';
  if ([...args, ...Object.entries(env).flat()].some((s) => s.includes("\0"))) {
    return '"args" or "env" contains a null character';
  }
  // A missing cwd is otherwise reported as a missing command.
  if (cwd && !(await stat(cwd).catch(() => undefined))?.isDirectory()) {
    return `"cwd" is not an accessible directory: ${resolve(cwd)}`;
  }
  return undefined;
}

/**
 * Load and validate an MCP config file from disk, or get a built-in preset.
 *
 * A file with `mcpServers` instead of `servers` is also accepted. An existing
 * file wins over a preset with the same name. Enabled servers with settings that
 * can't work are left out with a warning.
 *
 * @param configPath - Absolute or relative path to the MCP config JSON file, or a name from MCP_PRESETS.
 * @returns The validated MCPConfig object. Presets are copied.
 * @throws If there is no such file or preset, or the file can't be read, contains invalid JSON or fails validation.
 */
export async function loadMCPConfig(configPath: string): Promise<MCPConfig> {
  let text: string;
  try {
    text = await Bun.file(configPath).text();
  } catch (err) {
    const { code } = err as NodeJS.ErrnoException;
    const missing = code === "ENOENT" || code === "ENOTDIR";
    const preset = Object.hasOwn(MCP_PRESETS, configPath)
      ? MCP_PRESETS[configPath]
      : undefined;
    if (preset && (missing || code === "EISDIR")) {
      return structuredClone(preset);
    }
    if (!missing) {
      throw new Error(
        `Could not read MCP config ${configPath}: ${errorMessage(err)}`,
      );
    }
    const names = Object.keys(MCP_PRESETS).join(", ");
    throw new Error(
      `MCP config file not found: ${configPath} (available presets: ${names})`,
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    // The message quotes text that is missing its quotes, which may be a secret.
    const message = errorMessage(err).replace(
      /(Unexpected identifier) .*/,
      "$1",
    );
    throw new Error(`Invalid JSON in ${configPath}: ${message}`);
  }

  let serversKey = "servers";
  if (
    parsed instanceof Object &&
    "mcpServers" in parsed &&
    !("servers" in parsed)
  ) {
    const { mcpServers, ...rest } = parsed;
    parsed = { ...rest, servers: mcpServers };
    serversKey = "mcpServers";
  }

  const result = MCPConfigSchema.safeParse(parsed);
  if (result.success) {
    const raw = parsed as { servers: Record<string, object> };
    if ("mcpServers" in raw) {
      warn(
        `Ignoring "mcpServers" in MCP config ${configPath} because "servers" is also set`,
      );
    }
    warnUnknownKeys(`MCP config ${configPath}`, raw, {
      ...MCPConfigSchema.shape,
      mcpServers: true,
    });
    for (const [name, server] of Object.entries(result.data.servers)) {
      const { shape } = isStdioConfig(server)
        ? StdioServerConfigSchema
        : URLServerConfigSchema;
      warnUnknownKeys(`MCP server "${name}"`, raw.servers[name] ?? {}, shape);
      const problem = server.disabled ? undefined : await findProblem(server);
      if (problem) {
        warn(`Skipping MCP server "${name}": ${problem}`);
        delete result.data.servers[name];
      }
    }
    return result.data;
  }
  const issues = result.error.issues
    .map(({ path: [root, ...rest], message }) => {
      const path = [root === "servers" ? serversKey : root, ...rest];
      return root === undefined ? message : `${path.join(".")}: ${message}`;
    })
    .join("; ");
  throw new Error(`Invalid MCP config ${configPath}: ${issues}`);
}

/** The SDK has no force-kill and hides the child, so read its private field. */
function getChildProcess(
  transport: Experimental_StdioMCPTransport,
): ChildProcess | undefined {
  const child = (transport as unknown as { process?: unknown }).process;
  return child instanceof ChildProcess ? child : undefined;
}

function waitForExit(child: ChildProcess): Promise<void> {
  if (
    child.pid === undefined ||
    child.exitCode !== null ||
    child.signalCode !== null
  ) {
    return Promise.resolve();
  }
  return new Promise((resolve) => child.once("exit", () => resolve()));
}

/**
 * Close a server's output shortly after it exits. A helper process that the
 * server left running can hold it open, which would hide the exit from the SDK
 * and keep this process running.
 */
function closeOutputOnExit(child: ChildProcess): void {
  child.once("exit", () => {
    // Leave time to read a last reply.
    setTimeout(() => child.stdout?.destroy(), 100).unref();
  });
}

/** Bun's own redirect error shows the whole URL, which may contain a key. */
function rejectRedirect(response: Response, url: string): void {
  const location = response.headers.get("location");
  if (response.status < 300 || response.status > 399 || !location) return;
  const { origin, pathname } = new URL(location, url);
  throw new Error(
    `the server redirects to ${origin}${pathname}. If that is the right address, use it as the "url"`,
  );
}

/**
 * Copy an event-stream response so that a broken connection ends the stream
 * instead of failing it. The SDK does not handle the rejection it gets from
 * cancelling a failed stream, which would crash the process.
 *
 * @param onEnd - Called at the end. A returned string is added to the stream.
 */
function withCleanEnd(
  response: Response,
  onEnd: () => string | undefined,
): Response {
  if (!response.ok || !response.body) return response;
  const reader = response.body.getReader();
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const chunk = await reader.read().catch(() => undefined);
      if (chunk && !chunk.done) {
        controller.enqueue(chunk.value);
        return;
      }
      const tail = onEnd();
      if (tail) controller.enqueue(new TextEncoder().encode(tail));
      controller.close();
    },
    cancel: (reason) => reader.cancel(reason).catch(() => {}),
  });
  return new Response(body, response);
}

/** An event that fails a request. The SDK ignores it if a reply came first. */
function lostReplyEvent(requestBody: unknown): string | undefined {
  const { id } = JSON.parse(String(requestBody));
  if (id === undefined) return undefined;
  const error = { code: -32000, message: "Connection closed before a reply" };
  // The blank line ends an event that was cut off.
  return `\n\ndata: ${JSON.stringify({ jsonrpc: "2.0", id, error })}\n\n`;
}

/**
 * Rewrite results that the SDK can't use. It rejects a whole result over an
 * audio part, or when only `structuredContent` is set, and shows the model
 * nothing when `content` is empty.
 */
function repairResult(result: object): object {
  const { content, structuredContent } = result as {
    content?: unknown;
    structuredContent?: unknown;
  };
  const isEmpty =
    content === undefined || (Array.isArray(content) && content.length === 0);
  if (isEmpty && structuredContent != null) {
    const text = JSON.stringify(structuredContent);
    return { ...result, content: [{ type: "text", text }] };
  }
  if (!Array.isArray(content)) return result;
  return {
    ...result,
    content: content.map((part) =>
      part?.type === "audio"
        ? { type: "text", text: `[${part.mimeType} audio omitted]` }
        : part,
    ),
  };
}

/** The SDK has no hook for results and hides the transport of a URL server. */
function repairResults(client: MCPClient): void {
  const { transport } = client as unknown as {
    transport?: Pick<MCPTransport, "onmessage">;
  };
  const onmessage = transport?.onmessage;
  if (!transport || !onmessage) return;
  transport.onmessage = (message) =>
    onmessage(
      "result" in message
        ? {
            ...message,
            result: repairResult(message.result) as typeof message.result,
          }
        : message,
    );
}

/** List every page of a server's tools. */
async function listTools(client: MCPClient, signal: AbortSignal) {
  const seen = new Set<string>();
  let page = await client.listTools({ options: { signal } });
  const tools = [...page.tools];
  while (page.nextCursor != null) {
    const cursor = page.nextCursor;
    if (seen.has(cursor)) {
      // Some servers end the list with an empty cursor instead of none.
      if (cursor === "") break;
      throw new Error(`tool list repeats the page cursor "${cursor}"`);
    }
    seen.add(cursor);
    page = await client.listTools({ params: { cursor }, options: { signal } });
    tools.push(...page.tools);
  }
  return client.toolsFromDefinitions({ tools });
}

/** Make a tool's errors say which server they came from. */
function withServerName(serverName: string, tool: Tool): Tool {
  const { execute } = tool;
  if (!execute) return tool;
  return {
    ...tool,
    execute: async (input, options) => {
      try {
        return await execute(input, options);
      } catch (err) {
        if (options.abortSignal?.aborted) throw err;
        throw new Error(`MCP server "${serverName}": ${briefError(err)}`, {
          cause: err,
        });
      }
    },
  };
}

/**
 * Warn about a tool name that some model providers reject.
 *
 * Providers disagree: Gemini also allows dots and colons, Gemini and Anthropic
 * allow 128 characters, and local servers often allow anything.
 */
function checkToolName(name: string): void {
  if (/^[\w-]{1,64}$/.test(name)) return;
  warn(
    `Some model providers reject the MCP tool name "${name}". Most allow up to 64 letters, digits, "_" and "-". To change the part before "__", rename the server in the MCP config.`,
  );
}

/** A server that is connected or connecting. */
interface Connection {
  name: string;
  tools: Record<string, Tool>;
  close: () => Promise<void>;
}

/**
 * Manages MCP server connections, tool discovery, and tool call routing.
 *
 * Uses @ai-sdk/mcp's createMCPClient which handles connection, tool discovery,
 * and automatic conversion of MCP tools to AI SDK format.
 *
 * Usage:
 * 1. Create an instance with `new MCPManager()`
 * 2. Call `connect(config)` to connect to all configured servers
 * 3. Call `getTools()` to get AI SDK-compatible tools
 * 4. Call `close()` to disconnect and clean up
 */
export class MCPManager {
  private servers: Connection[] = [];
  /** Cleanup of servers that failed to connect. */
  private closing: Promise<void>[] = [];
  private readonly verbose: boolean;
  private readonly connectTimeoutMs: number;
  private readonly closeTimeoutMs: number;

  /**
   * @param options.verbose - Show server stderr instead of discarding it.
   * @param options.connectTimeoutMs - Time each server gets to connect and list its tools.
   * @param options.closeTimeoutMs - Time each server gets to stop before it is killed.
   */
  constructor(
    options: {
      verbose?: boolean;
      connectTimeoutMs?: number;
      closeTimeoutMs?: number;
    } = {},
  ) {
    this.verbose = options.verbose ?? false;
    this.connectTimeoutMs = options.connectTimeoutMs ?? 15_000;
    this.closeTimeoutMs = options.closeTimeoutMs ?? 2_000;
  }

  /**
   * Connect to all MCP servers defined in the config and list their tools.
   *
   * Disabled servers are skipped. Servers that fail are warned about but do not prevent other servers from
   * connecting.
   *
   * @param config - The validated MCP config object.
   * @param signal - Aborts all connections. `close()` is still needed after.
   */
  async connect(config: MCPConfig, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    const enabled = Object.entries(config.servers).filter(
      ([, server]) => !server.disabled,
    );
    const results = await Promise.all(
      enabled.map(async ([name, serverConfig]) => {
        try {
          return await this.connectServer(name, serverConfig, signal);
        } catch (err) {
          const hint =
            isStdioConfig(serverConfig) && !this.verbose
              ? " (run with --verbose to see the server's stderr)"
              : "";
          return `Failed to connect to MCP server "${name}": ${briefError(err)}${hint}`;
        }
      }),
    );

    this.servers.push(
      ...results.filter((result) => typeof result === "object"),
    );
    signal?.throwIfAborted();
    for (const result of results) {
      if (typeof result === "string") {
        warn(result);
      }
    }
  }

  /**
   * Connect to a single MCP server using @ai-sdk/mcp's createMCPClient.
   */
  private async connectServer(
    name: string,
    config: ServerConfig,
    signal?: AbortSignal,
  ): Promise<Connection> {
    // Aborts the setup, and any request still running when close() gives up.
    const controller = new AbortController();
    const setupSignal = signal
      ? AbortSignal.any([signal, controller.signal])
      : controller.signal;
    const setupTimer = setTimeout(
      () =>
        controller.abort(
          new Error(`no response within ${this.connectTimeoutMs / 1000}s`),
        ),
      this.connectTimeoutMs,
    );

    let client: MCPClient | undefined;
    let child: ChildProcess | undefined;
    const close = async () => {
      const killTimer = setTimeout(() => {
        controller.abort();
        child?.kill("SIGKILL");
      }, this.closeTimeoutMs);
      await client?.close().catch(() => {});
      if (child) await waitForExit(child);
      clearTimeout(killTimer);
    };

    try {
      const initializationOptions = { signal: setupSignal };
      if (isStdioConfig(config)) {
        const transport = new Experimental_StdioMCPTransport({
          command: config.command,
          args: config.args,
          env: config.env,
          cwd: config.cwd,
          // A pipe that nobody reads would block a server that logs a lot.
          stderr: this.verbose ? "inherit" : "ignore",
        });
        const connecting = createMCPClient({
          transport,
          initializationOptions,
        });
        child = getChildProcess(transport);
        if (child) closeOutputOnExit(child);
        client = await connecting;
      } else {
        const type = config.type ?? "sse";
        let disconnected = false;
        const fetchStream = async (
          input: string | URL | Request,
          init?: RequestInit,
        ) => {
          const noRedirect = init?.redirect === "error";
          const response = await fetch(input, {
            ...init,
            redirect: noRedirect ? "manual" : init?.redirect,
            // The SDK sends the final DELETE without a signal.
            signal: init?.signal ?? controller.signal,
          });
          if (noRedirect) rejectRedirect(response, config.url);
          if (type === "sse") {
            if (init?.method === "POST") return response;
            return withCleanEnd(response, () => {
              // The SDK closed the stream, and may have a better error.
              if (init?.signal?.aborted) return undefined;
              disconnected = true;
              controller.abort(new Error("the server closed the connection"));
              return undefined;
            });
          }
          const isStream = response.headers
            .get("content-type")
            ?.includes("text/event-stream");
          if (!isStream) return response;
          // The SDK reopens a GET stream that fails, and its timer would delay
          // the exit. No replies come from that stream.
          return withCleanEnd(response, () =>
            init?.method === "POST" ? lostReplyEvent(init.body) : undefined,
          );
        };
        client = await createMCPClient({
          initializationOptions,
          transport: {
            type,
            url: config.url,
            headers: config.headers,
            fetch: Object.assign(fetchStream, { preconnect: fetch.preconnect }),
          },
          // Errors before the end of the stream are harmless, such as a message
          // that does not parse. The one after it means that no reply can come.
          onUncaughtError: () => {
            if (disconnected) void client?.close();
          },
        });
      }

      repairResults(client);
      const tools: Record<string, Tool> = {};
      const listed = await listTools(client, setupSignal);
      for (const [toolName, tool] of Object.entries(listed)) {
        tools[toolName] = withServerName(name, tool as Tool);
      }
      return { name, tools, close };
    } catch (err) {
      this.closing.push(close());
      throw controller.signal.aborted ? controller.signal.reason : err;
    } finally {
      clearTimeout(setupTimer);
    }
  }

  /**
   * Get all discovered MCP tools converted to AI SDK tool format.
   *
   * Tool names are prefixed with the server name to avoid collisions,
   * using the format `serverName__toolName`.
   *
   * @returns A record of AI SDK tools keyed by prefixed tool name.
   */
  async getTools(
    allowedNames?: ReadonlySet<string>,
    signal?: AbortSignal,
  ): Promise<Record<string, Tool>> {
    signal?.throwIfAborted();
    const tools: Record<string, Tool> = {};

    for (const server of this.servers) {
      for (const [toolName, toolDef] of Object.entries(server.tools)) {
        const prefixedName = `${server.name}__${toolName}`;
        if (allowedNames) {
          if (!allowedNames.has(prefixedName)) continue;
          if (Object.hasOwn(tools, prefixedName)) {
            throw new Error(
              `Ambiguous MCP tool name "${prefixedName}". Rename one of the servers in the MCP config.`,
            );
          }
          checkToolName(prefixedName);
        }
        tools[prefixedName] = toolDef;
      }
    }

    return tools;
  }

  /**
   * Get the number of connected servers.
   */
  get serverCount(): number {
    return this.servers.length;
  }

  /**
   * Disconnect from all MCP servers, killing any that do not stop in time.
   */
  async close(): Promise<void> {
    const closing = [
      ...this.closing,
      ...this.servers.map((server) => server.close()),
    ];
    this.servers = [];
    this.closing = [];
    await Promise.all(closing);
  }
}
