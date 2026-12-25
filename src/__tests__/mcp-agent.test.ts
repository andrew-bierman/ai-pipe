import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// More than runCLI allows, so a slow machine shows what the CLI printed.
setDefaultTimeout(20_000);

const CLI = join(import.meta.dir, "..", "index.ts");
const tmpDir = tmpdir();
const uid = () => `${Date.now()}-${Math.random().toString(36).slice(2)}`;

const tempDirs: string[] = [];

function makeTmpDir(): string {
  const dir = join(tmpDir, `ai-mcp-agent-${uid()}`);
  mkdirSync(dir, { recursive: true });
  tempDirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

async function runCLI(
  args: string[],
  env: Record<string, string>,
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const proc = Bun.spawn([process.execPath, CLI, ...args], {
    stdout: "pipe",
    stderr: "pipe",
    stdin: "ignore",
    env: { ...process.env, ...env },
    signal: AbortSignal.timeout(10_000),
  });

  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  const exitCode = await proc.exited;
  return { stdout, stderr, exitCode };
}

const MCP_SERVER_SCRIPT = `
import { appendFileSync } from "node:fs";

const [startMarker, listMarker, callMarker] = process.argv.slice(2);
if (startMarker) appendFileSync(startMarker, "started\\n");

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let newlineIndex = buffer.indexOf("\\n");
  while (newlineIndex !== -1) {
    const line = buffer.slice(0, newlineIndex).trim();
    buffer = buffer.slice(newlineIndex + 1);
    if (line) handleMessage(JSON.parse(line));
    newlineIndex = buffer.indexOf("\\n");
  }
});

function send(message) {
  process.stdout.write(JSON.stringify(message) + "\\n");
}

function handleMessage(message) {
  if (message.id === undefined) return;
  if (message.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: message.id,
      result: {
        protocolVersion: message.params?.protocolVersion ?? "2025-11-25",
        serverInfo: { name: "test-mcp-server", version: "1.0.0" },
        capabilities: { tools: {} },
      },
    });
    return;
  }
  if (message.method === "tools/list") {
    if (listMarker) appendFileSync(listMarker, "listed\\n");
    send({
      jsonrpc: "2.0",
      id: message.id,
      result: {
        tools: [
          {
            name: "echo",
            description: "Echo the provided text",
            inputSchema: {
              type: "object",
              properties: { text: { type: "string" } },
              required: ["text"],
            },
          },
        ],
      },
    });
    return;
  }
  if (message.method === "tools/call") {
    if (callMarker) appendFileSync(callMarker, "called\\n");
    send({
      jsonrpc: "2.0",
      id: message.id,
      result: { content: [{ type: "text", text: "echoed" }] },
    });
    return;
  }
  send({
    jsonrpc: "2.0",
    id: message.id,
    error: { code: -32601, message: "Method not found" },
  });
}
`;

interface McpFixture {
  configPath: string;
  markers: { start: string; list: string; call: string };
}

async function writeMcpConfig(dir: string, serverName = "test") {
  const serverPath = join(dir, "mcp-server.mjs");
  await Bun.write(serverPath, MCP_SERVER_SCRIPT);

  const markers = {
    start: join(dir, "mcp-server.started"),
    list: join(dir, "mcp-server.listed"),
    call: join(dir, "mcp-server.called"),
  };

  const configPath = join(dir, "mcp.json");
  await Bun.write(
    configPath,
    JSON.stringify({
      servers: {
        [serverName]: {
          command: process.execPath,
          args: [serverPath, markers.start, markers.list, markers.call],
        },
      },
    }),
  );

  return { configPath, markers } satisfies McpFixture;
}

function startMockModel(answer = "done") {
  const requests: unknown[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      if (
        new URL(request.url).pathname !== "/v1/chat/completions" ||
        request.method !== "POST"
      ) {
        return new Response("Unknown endpoint", { status: 404 });
      }
      requests.push(await request.json());
      return Response.json({
        id: "chatcmpl-mcp-agent",
        object: "chat.completion",
        created: 1,
        model: "test-model",
        choices: [
          {
            index: 0,
            message: { role: "assistant", content: answer },
            finish_reason: "stop",
          },
        ],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      });
    },
  });

  return {
    server,
    requests,
    baseURL: new URL("/v1", server.url).href,
  };
}

describe("CLI: --mcp requires --agent", () => {
  test("rejects --mcp without --agent with an error and no MCP execution", async () => {
    const dir = makeTmpDir();
    const fixture = await writeMcpConfig(dir);
    const mock = startMockModel();
    try {
      const { stdout, stderr, exitCode } = await runCLI(
        [
          "-m",
          "lmstudio/test-model",
          "--no-stream",
          "--no-update-check",
          "--mcp",
          fixture.configPath,
          "hello",
        ],
        {
          HOME: dir,
          USERPROFILE: dir,
          LM_STUDIO_BASE_URL: mock.baseURL,
        },
      );

      expect(exitCode).toBe(1);
      expect(stderr).toContain("Error:");
      expect(stderr).toMatch(/--mcp/i);
      expect(stderr).toMatch(/--agent/i);

      // MCP server must never be spawned, listed, or called, and no model call happens.
      expect(await Bun.file(fixture.markers.start).exists()).toBe(false);
      expect(await Bun.file(fixture.markers.list).exists()).toBe(false);
      expect(await Bun.file(fixture.markers.call).exists()).toBe(false);
      expect(mock.requests).toHaveLength(0);
      expect(stdout).toBe("");
    } finally {
      mock.server.stop(true);
    }
  });

  test("allows --mcp with --agent and a valid --agent-tools allowlist", async () => {
    const dir = makeTmpDir();
    const fixture = await writeMcpConfig(dir);
    const mock = startMockModel("agent done");
    try {
      const { stdout, stderr, exitCode } = await runCLI(
        [
          "-m",
          "lmstudio/test-model",
          "--no-stream",
          "--no-update-check",
          "--mcp",
          fixture.configPath,
          "--agent",
          "--agent-tools",
          "test__echo",
          "hello",
        ],
        {
          HOME: dir,
          USERPROFILE: dir,
          LM_STUDIO_BASE_URL: mock.baseURL,
        },
      );

      expect(stderr).not.toMatch(/--mcp/i);
      expect(stderr).not.toContain("unavailable");
      expect(exitCode).toBe(0);
      expect(stdout).toContain("agent done");
      expect(await Bun.file(fixture.markers.start).exists()).toBe(true);
      expect(await Bun.file(fixture.markers.list).exists()).toBe(true);
      expect(await Bun.file(fixture.markers.call).exists()).toBe(false);
      expect(mock.requests).toHaveLength(1);
      const requestBody = mock.requests[0] as {
        tools?: Array<{ function?: { name?: string } }>;
      };
      expect(requestBody.tools?.map((tool) => tool.function?.name)).toEqual([
        "test__echo",
      ]);
    } finally {
      mock.server.stop(true);
    }
  });

  test("rejects an unknown --agent-tools entry for --mcp with --agent", async () => {
    const dir = makeTmpDir();
    const fixture = await writeMcpConfig(dir);
    const mock = startMockModel();
    try {
      const { stderr, exitCode } = await runCLI(
        [
          "-m",
          "lmstudio/test-model",
          "--no-update-check",
          "--mcp",
          fixture.configPath,
          "--agent",
          "--agent-tools",
          "test__missing",
          "hello",
        ],
        {
          HOME: dir,
          USERPROFILE: dir,
          LM_STUDIO_BASE_URL: mock.baseURL,
        },
      );

      expect(exitCode).toBe(1);
      expect(stderr).toContain('MCP tool "test__missing" is unavailable');
      expect(mock.requests).toHaveLength(0);
    } finally {
      mock.server.stop(true);
    }
  });
});
