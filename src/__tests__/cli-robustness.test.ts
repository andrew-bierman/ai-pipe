import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const CLI = resolve(import.meta.dir, "../index.ts");
const TIMEOUT = 20_000;

let home: string;
let requests: Array<{ model: string }>;
let server: ReturnType<typeof Bun.serve>;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "ai-pipe-robust-"));
  requests = [];
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const body = (await request.json()) as {
        model: string;
        stream?: boolean;
      };
      requests.push(body);
      if (body.stream) {
        const chunk = (delta: object, finish_reason: string | null) =>
          `data: ${JSON.stringify({
            id: "r",
            object: "chat.completion.chunk",
            created: 0,
            model: body.model,
            choices: [{ index: 0, delta, finish_reason }],
          })}\n\n`;
        return new Response(
          `${chunk({ content: "a" }, null)}${chunk({ content: "b" }, null)}${chunk({}, "stop")}data: [DONE]\n\n`,
          { headers: { "Content-Type": "text/event-stream" } },
        );
      }
      return Response.json({
        id: "r",
        object: "chat.completion",
        created: 0,
        model: body.model,
        choices: [
          {
            index: 0,
            message: { role: "assistant", content: "answer" },
            finish_reason: "stop",
          },
        ],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      });
    },
  });
});

afterEach(async () => {
  server.stop(true);
  await rm(home, { recursive: true, force: true });
});

function spawnCli(args: string[], stdout: "pipe" | Bun.BunFile = "pipe") {
  return Bun.spawn([process.execPath, CLI, "--no-update-check", ...args], {
    cwd: home,
    env: {
      HOME: home,
      USERPROFILE: home,
      PATH: process.env.PATH,
      LM_STUDIO_BASE_URL: new URL("/v1", server.url).href,
    },
    stdin: "ignore",
    stdout,
    stderr: "pipe",
    timeout: 15_000,
  });
}

test.skipIf(!existsSync("/dev/full")).each([[["--no-stream"]], [[]]])(
  "a failed write to stdout is reported once and still runs cleanup %j",
  async (flags: string[]) => {
    const marker = join(home, "cleaned");
    await Bun.write(
      join(home, "plugin.ts"),
      `export default { name: "p", cleanup: () => Bun.write(${JSON.stringify(marker)}, "yes").then(() => {}) };`,
    );
    await Bun.write(
      join(home, "plugins.json"),
      JSON.stringify([{ path: "./plugin.ts" }]),
    );
    const child = spawnCli(
      ["-m", "lmstudio/m", ...flags, "--plugins", "plugins.json", "hi"],
      Bun.file("/dev/full"),
    );
    const stderr = await new Response(child.stderr).text();
    expect(await child.exited).toBe(1);
    expect(stderr).toMatch(/^Error: Could not write output: .*\n$/);
    expect(await Bun.file(marker).exists()).toBe(true);
  },
  TIMEOUT,
);

test(
  "a chain whose steps all name a model needs no default credentials",
  async () => {
    await Bun.write(
      join(home, "chain.json"),
      JSON.stringify([
        { model: "lmstudio/a", prompt: "One: {{input}}" },
        { model: "lmstudio/b", prompt: "Two: {{input}}" },
      ]),
    );
    const child = spawnCli(["--chain", "chain.json", "hi"]);
    const [stdout, stderr] = await Promise.all([
      new Response(child.stdout as ReadableStream).text(),
      new Response(child.stderr).text(),
    ]);
    expect(stderr).toBe("");
    expect(stdout).toBe("answer\n");
    expect(await child.exited).toBe(0);
    expect(requests.map((request) => request.model)).toEqual(["a", "b"]);
  },
  TIMEOUT,
);

test(
  "a chain step without a model still requires the default credentials",
  async () => {
    await Bun.write(
      join(home, "chain.json"),
      JSON.stringify([
        { model: "lmstudio/a", prompt: "One: {{input}}" },
        { prompt: "Two: {{input}}" },
      ]),
    );
    const child = spawnCli(["--chain", "chain.json", "hi"]);
    expect(await new Response(child.stderr).text()).toContain("OPENAI_API_KEY");
    expect(await child.exited).toBe(1);
    expect(requests).toHaveLength(0);
  },
  TIMEOUT,
);

test(
  "a request that can never settle fails instead of exiting silently",
  async () => {
    await Bun.write(
      join(home, "plugin.ts"),
      `export default { name: "p", beforeRequest: () => new Promise(() => {}) };`,
    );
    await Bun.write(
      join(home, "plugins.json"),
      JSON.stringify([{ path: "./plugin.ts" }]),
    );
    const child = spawnCli([
      "-m",
      "lmstudio/m",
      "--plugins",
      "plugins.json",
      "hi",
    ]);
    expect(await new Response(child.stderr).text()).toContain(
      "The request ended without a response.",
    );
    expect(await child.exited).toBe(1);
  },
  TIMEOUT,
);

test(
  "--schema rejects --raw instead of ignoring it",
  async () => {
    await Bun.write(join(home, "s.json"), '{"type":"object"}');
    const child = spawnCli([
      "-m",
      "lmstudio/m",
      "--schema",
      "s.json",
      "--raw",
      "hi",
    ]);
    expect(await new Response(child.stderr).text()).toContain("--raw");
    expect(await child.exited).toBe(1);
    expect(requests).toHaveLength(0);
  },
  TIMEOUT,
);

test(
  "a plugin may blank the response without a warning about the model",
  async () => {
    await Bun.write(
      join(home, "plugin.ts"),
      'export default { name: "p", afterResponse: () => "" };',
    );
    await Bun.write(
      join(home, "plugins.json"),
      JSON.stringify([{ path: "./plugin.ts" }]),
    );
    for (const flags of [["--no-stream"], []]) {
      const child = spawnCli([
        "-m",
        "lmstudio/m",
        ...flags,
        "--plugins",
        "plugins.json",
        "hi",
      ]);
      expect(await new Response(child.stderr).text()).toBe("");
      expect(await child.exited).toBe(0);
    }
  },
  TIMEOUT,
);

test(
  "Ctrl+C keeps its exit status when the request can never settle",
  async () => {
    await Bun.write(
      join(home, "plugin.ts"),
      `export default {
        name: "p",
        beforeRequest: () =>
          new Promise(() => {
            const timer = setInterval(() => {}, 1000);
            process.on("SIGINT", () => clearInterval(timer));
            console.error("ready");
          }),
      };`,
    );
    await Bun.write(
      join(home, "plugins.json"),
      JSON.stringify([{ path: "./plugin.ts" }]),
    );
    const child = spawnCli([
      "-m",
      "lmstudio/m",
      "--plugins",
      "plugins.json",
      "hi",
    ]);
    const reader = child.stderr.getReader();
    const first = await reader.read();
    expect(new TextDecoder().decode(first.value)).toBe("ready\n");
    child.kill("SIGINT");
    expect(await child.exited).toBe(130);
    expect((await reader.read()).done).toBe(true);
  },
  TIMEOUT,
);
