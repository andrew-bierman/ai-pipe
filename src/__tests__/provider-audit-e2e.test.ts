import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CLI = join(import.meta.dir, "..", "index.ts");
const TEST_TIMEOUT_MS = 30_000;

let home: string;
let server: Bun.Server<undefined>;
let requests: Record<string, unknown>[];
let reply: (body: Record<string, unknown>) => Response | Promise<Response>;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "ai-pipe-provider-audit-"));
  requests = [];
  reply = ollamaChat;
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    async fetch(request) {
      const body = (await request.json()) as Record<string, unknown>;
      requests.push(body);
      return reply(body);
    },
  });
});

afterEach(async () => {
  server.stop(true);
  await rm(home, { recursive: true, force: true });
});

const ndjson = (event: object) => `${JSON.stringify(event)}\n`;

function ollamaChat(): Response {
  return new Response(
    ndjson({
      model: "m",
      message: { role: "assistant", content: "hi", thinking: "hmm" },
      done: true,
      done_reason: "stop",
      prompt_eval_count: 3,
      eval_count: 4,
    }),
    { headers: { "content-type": "application/x-ndjson" } },
  );
}

async function runCli(
  args: string[],
  {
    config = {},
    stdin = "",
  }: { config?: object; stdin?: string | Uint8Array<ArrayBuffer> } = {},
) {
  await Bun.write(
    join(home, ".ai-pipe", "config.json"),
    JSON.stringify(config),
  );
  const proc = Bun.spawn(
    [
      ...[process.execPath, CLI, "--no-update-check", "--no-cache"],
      ...["-m", "ollama/m", ...args],
    ],
    {
      cwd: home,
      env: {
        HOME: home,
        USERPROFILE: home,
        PATH: process.env.PATH,
        OLLAMA_HOST: server.url.href,
      },
      stdin: new Blob([stdin]),
      stdout: "pipe",
      stderr: "pipe",
      timeout: 10_000,
    },
  );
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, exitCode };
}

async function writeSchema(): Promise<string> {
  const path = join(home, "schema.json");
  await Bun.write(path, JSON.stringify({ type: "object", properties: {} }));
  return path;
}

function lastPrompt(): string | undefined {
  const messages = requests.at(-1)?.messages as { content: string }[];
  return messages.at(-1)?.content;
}

describe("Ollama requests", () => {
  test(
    "a timeout ends a request that gets no reply",
    async () => {
      reply = () => new Promise<Response>(() => {});
      const config = { generation: { timeout: 300 } };
      const schema = ["--schema", await writeSchema()];
      for (const args of [[], ["--json"], schema]) {
        expect(await runCli([...args, "hello"], { config })).toEqual({
          stdout: "",
          stderr: "Error: The operation timed out.\n",
          exitCode: 1,
        });
      }
      expect(requests).toHaveLength(3);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "a timeout ends a stream that stalls",
    async () => {
      const { promise: cancelled, resolve } = Promise.withResolvers<void>();
      const chunk = ndjson({
        model: "m",
        message: { role: "assistant", content: "partial" },
        done: false,
      });
      reply = () =>
        new Response(
          new ReadableStream({
            start: (controller) =>
              controller.enqueue(new TextEncoder().encode(chunk)),
            cancel: () => resolve(),
          }),
        );
      const result = await runCli(["hello"], {
        config: { generation: { timeout: 500 } },
      });
      expect(result.stdout).toStartWith("partial");
      expect(result.stderr).toContain("The operation timed out.");
      expect(result.exitCode).toBe(1);
      await cancelled;
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "HTTP errors leave stdout empty and name the status",
    async () => {
      const cases: [Response, string][] = [
        [new Response("404 page not found", { status: 404 }), "404: Not Found"],
        [
          Response.json({ error: "model 'm' not found" }, { status: 404 }),
          "404: model 'm' not found",
        ],
        [
          new Response("nope", {
            status: 400,
            headers: { "content-type": "application/json" },
          }),
          "400: Bad Request",
        ],
      ];
      for (const [response, message] of cases) {
        reply = () => response;
        expect(await runCli(["hello"])).toEqual({
          stdout: "",
          stderr: `Error: API returned ${message}\n`,
          exitCode: 1,
        });
      }
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "--retries applies to a busy server",
    async () => {
      const busy = () => Response.json({ error: "busy" }, { status: 503 });
      reply = () => (requests.length === 1 ? busy() : ollamaChat());
      const retried = await runCli(["--retries", "1", "hello"]);
      expect(retried).toEqual({ stdout: "hi\n", stderr: "", exitCode: 0 });
      expect(requests).toHaveLength(2);

      requests = [];
      reply = busy;
      const schema = ["--schema", await writeSchema()];
      const failed = await runCli([...schema, "--retries", "0", "hello"]);
      expect(failed.stderr).toBe("Error: API returned 503: busy\n");
      expect(requests).toHaveLength(1);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "provider options reach the request",
    async () => {
      const ollama = { think: true, options: { num_ctx: 8192 } };
      const result = await runCli(["hello"], {
        config: { generation: { providerOptions: { ollama } } },
      });
      expect(result.stdout).toBe("hi\n");
      expect(requests[0]).toMatchObject(ollama);
    },
    TEST_TIMEOUT_MS,
  );
});

test(
  "a file with code fences stays inside its own fence",
  async () => {
    const notes = "a\n```js\nx\n```\n````\n";
    await Bun.write(join(home, "notes.md"), notes);
    await Bun.write(join(home, "plain.txt"), "plain");
    await runCli(["-f", "notes.md", "-f", "plain.txt", "sum up"]);
    expect(lastPrompt()).toBe(
      `sum up\n\n# notes.md\n\`\`\`\`\`\n${notes}\n\`\`\`\`\`\n\n# plain.txt\n\`\`\`\nplain\n\`\`\``,
    );
  },
  TEST_TIMEOUT_MS,
);

test(
  "piped text with a byte order mark is decoded like a file",
  async () => {
    const utf8 = Buffer.from("\ufeffhé\n");
    const utf16 = Buffer.from("\ufeffhé\n", "utf16le");
    for (const stdin of [utf8, utf16]) {
      await runCli([], { stdin });
      expect(lastPrompt()).toBe("hé");
    }
  },
  TEST_TIMEOUT_MS,
);
