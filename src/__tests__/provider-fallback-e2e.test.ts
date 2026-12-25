import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CLI = join(import.meta.dir, "..", "index.ts");
const TEST_TIMEOUT_MS = 60_000;

let home: string;
let server: Bun.Server<undefined>;
let requests: { path: string; headers: Headers; model: unknown }[];

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "ai-pipe-provider-fallback-"));
  requests = [];
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const { pathname } = new URL(request.url);
      const body =
        request.method === "POST"
          ? ((await request.json()) as { model?: unknown })
          : {};
      requests.push({
        path: pathname,
        headers: request.headers,
        model: body.model,
      });
      if (pathname === "/v1/models") {
        return Response.json({ data: [{ id: "listed" }] });
      }
      if (pathname === "/v1/chat/completions") {
        const chunk = {
          id: "x",
          created: 1,
          model: body.model,
          choices: [
            { index: 0, delta: { content: "hi" }, finish_reason: "stop" },
          ],
        };
        return new Response(`data: ${JSON.stringify(chunk)}\n\n`, {
          headers: { "content-type": "text/event-stream" },
        });
      }
      return Response.json({ error: { message: "denied" } }, { status: 401 });
    },
  });
});

afterEach(async () => {
  server.stop(true);
  await rm(home, { recursive: true, force: true });
});

async function runCli(
  args: string[],
  env: Record<string, string> = {},
  files: { config?: object; apiKeys?: Record<string, string> } = {},
) {
  const configDir = join(home, ".ai-pipe");
  await Bun.write(
    join(configDir, "config.json"),
    JSON.stringify(files.config ?? {}),
  );
  await Bun.write(
    join(configDir, "apiKeys.json"),
    JSON.stringify(files.apiKeys ?? {}),
  );
  const proc = Bun.spawn(
    [process.execPath, CLI, "--no-update-check", "--no-cache", ...args],
    {
      cwd: home,
      env: {
        HOME: home,
        USERPROFILE: home,
        PATH: process.env.PATH,
        // Nothing here may reach a real provider.
        HTTPS_PROXY: "http://127.0.0.1:1",
        ...env,
      },
      stdin: new Blob([""]),
      stdout: "pipe",
      stderr: "pipe",
      timeout: 15_000,
    },
  );
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, exitCode };
}

const v1 = () => new URL("/v1", server.url).href;
const edge = () => ({
  config: {
    customProviders: { edge: { baseURL: v1(), apiKeyEnv: "EDGE_KEY" } },
  },
});

describe("blank credentials", () => {
  test(
    "are reported as missing before any request",
    async () => {
      const aws = { AWS_REGION: "us-east-1", AWS_ENDPOINT_URL: v1() };
      const cases: [string, Record<string, string>, string][] = [
        [
          "openai/m",
          { OPENAI_API_KEY: "  ", OPENAI_BASE_URL: v1() },
          "variable(s): OPENAI_API_KEY.",
        ],
        [
          "azure/m",
          {
            AZURE_AI_API_KEY: " ",
            AZURE_API_KEY: "\t",
            AZURE_BASE_URL: v1(),
          },
          "variable(s): AZURE_AI_API_KEY.",
        ],
        [
          "bedrock/m",
          { ...aws, AWS_ACCESS_KEY_ID: "id", AWS_SECRET_ACCESS_KEY: " " },
          "variable(s): AWS_SECRET_ACCESS_KEY.",
        ],
        [
          "vertex/m",
          { GOOGLE_VERTEX_API_KEY: " " },
          "variable(s): GOOGLE_VERTEX_PROJECT, GOOGLE_VERTEX_LOCATION.",
        ],
        ["edge/m", { EDGE_KEY: " " }, 'Set EDGE_KEY to use provider "edge".'],
      ];
      for (const [model, env, message] of cases) {
        const result = await runCli(["-m", model, "hello"], env, edge());
        expect(result.stderr).toContain(message);
        expect(result.exitCode).toBe(1);
      }
      expect(requests).toHaveLength(0);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "are listed as missing by --providers",
    async () => {
      const { stdout } = await runCli(
        ["--providers"],
        { OPENAI_API_KEY: " ", GOOGLE_VERTEX_API_KEY: " ", EDGE_KEY: " " },
        edge(),
      );
      for (const provider of ["openai", "vertex", "edge"]) {
        const row = stdout
          .split("\n")
          .find((line) => line.startsWith(`${provider} `));
        expect(row).toEndWith("✗ missing");
      }
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "are not sent to a local server, where the key is optional",
    async () => {
      const env = { LM_STUDIO_BASE_URL: v1(), LM_STUDIO_API_KEY: " " };
      const chat = await runCli(["-m", "lmstudio/m", "hello"], env);
      expect(chat.stdout).toBe("hi\n");
      const listing = await runCli(["models", "lmstudio"], env);
      expect(listing.stdout).toContain("lmstudio/listed");
      expect(requests.map(({ path }) => path)).toEqual([
        "/v1/chat/completions",
        "/v1/models",
      ]);
      for (const { headers } of requests) {
        expect(headers.get("authorization")).toBeNull();
      }
    },
    TEST_TIMEOUT_MS,
  );
});

test(
  "bedrock signs with trimmed credentials and without a blank session token",
  async () => {
    const result = await runCli(["-m", "bedrock/m", "hello"], {
      AWS_ACCESS_KEY_ID: "id\n",
      AWS_SECRET_ACCESS_KEY: "secret\n",
      AWS_REGION: "eu-west-1\n",
      AWS_SESSION_TOKEN: " ",
      AWS_ENDPOINT_URL: v1(),
    });
    expect(result.stderr).toContain("Invalid API key.");
    expect(requests).toHaveLength(1);
    const headers = requests[0]?.headers;
    expect(headers?.get("authorization")).toMatch(
      /Credential=id\/\d+\/eu-west-1\/bedrock\/aws4_request/,
    );
    expect(headers?.has("x-amz-security-token")).toBe(false);
  },
  TEST_TIMEOUT_MS,
);

test(
  "a malformed cloud base URL names its variable and not its value",
  async () => {
    const cases: [string, string, Record<string, string>][] = [
      ["openai", "OPENAI_BASE_URL", { OPENAI_API_KEY: "k" }],
      ["anthropic", "ANTHROPIC_BASE_URL", { ANTHROPIC_API_KEY: "k" }],
      ["azure", "AZURE_BASE_URL", { AZURE_API_KEY: "k" }],
      [
        "bedrock",
        "AWS_ENDPOINT_URL",
        { AWS_BEARER_TOKEN_BEDROCK: "k", AWS_REGION: "us-east-1" },
      ],
    ];
    for (const [provider, name, env] of cases) {
      const result = await runCli(["-m", `${provider}/m`, "hello"], {
        ...env,
        [name]: `${server.url.host}/v1`,
      });
      expect(result.stderr).toBe(
        `Error: ${name} must be an HTTP(S) base URL.\n`,
      );
      expect(result.exitCode).toBe(1);
    }
    expect(requests).toHaveLength(0);
  },
  TEST_TIMEOUT_MS,
);

test(
  "apiKeys.json fills in for an unset key and gives way to the environment",
  async () => {
    const args = ["-m", "bare-model", "hello"];
    const env = { OPENAI_BASE_URL: v1() };
    const files = { apiKeys: { openai: "from-file" } };
    await runCli(args, env, files);
    await runCli(args, { ...env, OPENAI_API_KEY: "from-env" }, files);
    // A bare model ID goes to OpenAI.
    expect(requests.map(({ path, model }) => [path, model])).toEqual([
      ["/v1/responses", "bare-model"],
      ["/v1/responses", "bare-model"],
    ]);
    expect(requests.map(({ headers }) => headers.get("authorization"))).toEqual(
      ["Bearer from-file", "Bearer from-env"],
    );
  },
  TEST_TIMEOUT_MS,
);

test(
  "a legacy Ollama host in apiKeys.json is used until OLLAMA_HOST is set",
  async () => {
    const args = ["-m", "ollama/m", "hello"];
    const files = { apiKeys: { ollama: `${server.url.host}/legacy` } };
    await runCli(args, {}, files);
    await runCli(args, { OLLAMA_HOST: `${server.url.host}/env` }, files);
    expect(requests.map(({ path }) => path)).toEqual([
      "/legacy/api/chat",
      "/env/api/chat",
    ]);
  },
  TEST_TIMEOUT_MS,
);
