import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CLI = join(import.meta.dir, "..", "index.ts");
const STDIO_SERVER = join(import.meta.dir, "fixtures", "mcp-stdio-server.ts");
const TIMEOUT = 20_000;

let home: string;
let configPath: string;
/** Answers the model's requests and the stdio fixture's reports. */
let server: Bun.Server<undefined>;

beforeEach(async () => {
  home = await realpath(await mkdtemp(join(tmpdir(), "ai-pipe-mcp-config-")));
  configPath = join(home, "mcp.json");
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      if (!request.url.endsWith("/chat/completions")) return new Response();
      return Response.json({
        id: "x",
        object: "chat.completion",
        created: 1,
        model: "test",
        choices: [
          {
            index: 0,
            message: { role: "assistant", content: "FINAL" },
            finish_reason: "stop",
          },
        ],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      });
    },
  });
});

afterEach(async () => {
  await server.stop(true);
  await rm(home, { recursive: true, force: true });
});

const docs = () => ({
  command: process.execPath,
  args: [STDIO_SERVER, server.url.origin],
});

/** Run an agent that is allowed to use docs__lookup. */
async function run(config?: unknown) {
  if (config !== undefined) {
    await Bun.write(
      configPath,
      typeof config === "string" ? config : JSON.stringify(config),
    );
  }
  const args = ["-m", "lmstudio/test", "--no-update-check"];
  args.push("--mcp", configPath, "--agent", "--agent-tools", "docs__lookup");
  const proc = Bun.spawn([process.execPath, CLI, ...args, "hi"], {
    cwd: home,
    env: {
      HOME: home,
      USERPROFILE: home,
      PATH: process.env.PATH,
      LM_STUDIO_BASE_URL: new URL("/v1", server.url).href,
    },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout: 15_000,
    killSignal: "SIGKILL",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, exitCode };
}

test(
  "servers with unusable settings do not stop the others",
  async () => {
    const result = await run({
      servers: {
        blank: { command: "" },
        socket: { url: "ws://127.0.0.1/mcp" },
        header: {
          url: server.url.href,
          headers: { "Authorization: Bearer sekret": "" },
        },
        env: { command: "x", env: { TOKEN: "sekret\0" } },
        docs: docs(),
      },
    });
    expect(result).toEqual({
      stdout: "FINAL\n",
      stderr: [
        'Warning: Skipping MCP server "blank": "command" is empty',
        'Warning: Skipping MCP server "socket": "url" must start with http:// or https://',
        'Warning: Skipping MCP server "header": "headers" has an invalid name. Names cannot be empty or contain spaces or colons',
        'Warning: Skipping MCP server "env": "args" or "env" contains a null character',
        "",
      ].join("\n"),
      exitCode: 0,
    });
  },
  TIMEOUT,
);

test(
  "a relative cwd starts at the current directory, and must exist",
  async () => {
    const config = { servers: { docs: { ...docs(), cwd: "sub" } } };
    const missing = await run(config);
    expect(missing.exitCode).toBe(1);
    expect(missing.stdout).toBe("");
    expect(missing.stderr).toStartWith(
      `Warning: Skipping MCP server "docs": "cwd" is not an accessible directory: ${join(home, "sub")}\n`,
    );
    expect(missing.stderr).toContain('MCP tool "docs__lookup" is unavailable');

    await mkdir(join(home, "sub"));
    expect(await run(config)).toEqual({
      stdout: "FINAL\n",
      stderr: "",
      exitCode: 0,
    });
  },
  2 * TIMEOUT,
);

test(
  "servers wins over mcpServers with a warning that says so",
  async () => {
    const result = await run({
      servers: { docs: docs() },
      mcpServers: { other: { command: "x" } },
    });
    expect(result).toEqual({
      stdout: "FINAL\n",
      stderr: `Warning: Ignoring "mcpServers" in MCP config ${configPath} because "servers" is also set\n`,
      exitCode: 0,
    });
  },
  TIMEOUT,
);

test(
  "a config that starts with a byte order mark works",
  async () => {
    const config = JSON.stringify({ mcpServers: { docs: docs() } });
    expect(await run(`\ufeff${config}`)).toEqual({
      stdout: "FINAL\n",
      stderr: "",
      exitCode: 0,
    });
  },
  TIMEOUT,
);

test(
  "a JSON error does not show an unquoted secret",
  async () => {
    const result = await run(
      '{"servers":{"docs":{"command":"x","env":{"TOKEN":sekret}}}}',
    );
    expect(result.exitCode).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain(`Invalid JSON in ${configPath}: `);
    expect(result.stderr).toContain("Unexpected identifier");
    expect(result.stderr).not.toContain("sekret");
  },
  TIMEOUT,
);

test(
  "a directory is not reported as a missing file",
  async () => {
    await mkdir(configPath);
    const result = await run();
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain(
      `Could not read MCP config ${configPath}: `,
    );
    expect(result.stderr).not.toContain("not found");
  },
  TIMEOUT,
);

// Root can read any file.
test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "an unreadable file is not reported as invalid JSON",
  async () => {
    await Bun.write(configPath, "{}");
    await chmod(configPath, 0);
    const result = await run();
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain(
      `Could not read MCP config ${configPath}: `,
    );
    expect(result.stderr).toContain("permission denied");
    expect(result.stderr).not.toContain("Invalid JSON");
  },
  TIMEOUT,
);
