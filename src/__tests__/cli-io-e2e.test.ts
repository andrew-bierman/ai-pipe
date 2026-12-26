import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CLI = join(import.meta.dir, "..", "index.ts");
const TIMEOUT = 30_000;

let home: string;
let configDir: string;
let server: Bun.Server<undefined>;
let prompts: string[];

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "ai-pipe-cli-io-"));
  configDir = join(home, ".ai-pipe");
  await mkdir(configDir);
  prompts = [];
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      if (request.method === "GET") {
        return Response.json({ data: [{ id: "one" }, { id: "two" }] });
      }
      const body = (await request.json()) as {
        messages: { content: string }[];
      };
      prompts.push(body.messages.at(-1)?.content ?? "");
      return Response.json({
        id: "x",
        created: 1,
        model: "test",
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

interface RunOptions {
  /** Close our end of this pipe before the CLI writes to it. */
  closed?: "stdout" | "stderr";
  env?: Record<string, string>;
}

function run(cmd: string[], { closed, env }: RunOptions = {}) {
  const [command = "", ...args] = cmd;
  const child = spawn(command, args, {
    cwd: home,
    env: {
      HOME: home,
      USERPROFILE: home,
      PATH: process.env.PATH,
      LM_STUDIO_BASE_URL: new URL("/v1", server.url).href,
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 15_000,
  });
  const output = { stdout: "", stderr: "" };
  for (const name of ["stdout", "stderr"] as const) {
    if (name === closed) child[name].destroy();
    else {
      child[name].on("data", (chunk) => {
        output[name] += chunk;
      });
    }
  }
  return new Promise<typeof output & { exitCode: number | null }>(
    (resolve, reject) => {
      child.on("error", reject);
      child.on("close", (exitCode) => resolve({ ...output, exitCode }));
    },
  );
}

const cli = (args: string[], options?: RunOptions) =>
  run([process.execPath, CLI, ...args], options);

const ask = (args: string[], options?: RunOptions) =>
  cli(
    ["--no-update-check", "--no-stream", "-m", "lmstudio/test", ...args],
    options,
  );

describe("output that cannot be written", () => {
  test.each([[["models", "lmstudio"]], [["--completions", "bash"]]])(
    "%j ends quietly when the reader closes the pipe",
    async (args) => {
      const { stderr, exitCode } = await cli(args, { closed: "stdout" });
      expect(stderr).toBe("");
      expect(exitCode).toBe(0);
    },
    TIMEOUT,
  );

  test.skipIf(!existsSync("/dev/full"))(
    "a full disk is reported in one line with a failure status",
    async () => {
      const { stderr, exitCode } = await run([
        "sh",
        "-c",
        'exec "$0" "$@" > /dev/full',
        process.execPath,
        CLI,
        "models",
        "lmstudio",
      ]);
      expect(stderr).toMatch(/^Error: Could not write output: .*ENOSPC.*\n$/);
      expect(exitCode).toBe(1);
    },
    TIMEOUT,
  );

  test(
    "closed stderr does not lose the answer",
    async () => {
      const { stdout, exitCode } = await ask(["--verbose", "hi"], {
        closed: "stderr",
      });
      expect(stdout).toBe("answer\n");
      expect(exitCode).toBe(0);
    },
    TIMEOUT,
  );
});

describe("--config", () => {
  test(
    "rejects a file instead of using the defaults",
    async () => {
      const file = join(configDir, "config.json");
      await Bun.write(file, "{}");
      const { stderr, exitCode } = await ask(["-c", file, "hi"]);
      expect(stderr).toBe(
        `Error: --config must be a directory, but ${file} is a file.\n`,
      );
      expect(exitCode).toBe(1);
      expect(prompts).toEqual([]);
    },
    TIMEOUT,
  );

  test(
    "config set still creates a missing directory",
    async () => {
      const dir = join(home, "new");
      const { exitCode } = await cli([
        "-c",
        dir,
        "config",
        "set",
        "model",
        "a",
      ]);
      expect(exitCode).toBe(0);
      expect(await Bun.file(join(dir, "config.json")).json()).toEqual({
        model: "a",
      });
    },
    TIMEOUT,
  );
});

describe("words after --", () => {
  test(
    "are a prompt even when they name a command",
    async () => {
      const { stdout, exitCode } = await ask(["--", "config", "files"]);
      expect(stdout).toBe("answer\n");
      expect(exitCode).toBe(0);
      expect(prompts).toEqual(["config files"]);
    },
    TIMEOUT,
  );

  test(
    "stay arguments of a command given before it",
    async () => {
      const { exitCode } = await cli(["config", "set", "--", "system", "-x"]);
      expect(exitCode).toBe(0);
      expect(await Bun.file(join(configDir, "config.json")).json()).toEqual({
        system: "-x",
      });
    },
    TIMEOUT,
  );
});

test(
  "retrying after an afterResponse plugin failed uses the cached answer",
  async () => {
    const plugins = join(home, "plugins.json");
    await Bun.write(
      join(home, "plugin.ts"),
      `export const name = "p";
export function afterResponse({ text }) {
  if (process.env.PLUGIN_FAILS) throw new Error("boom");
  return text.toUpperCase();
}`,
    );
    await Bun.write(plugins, JSON.stringify([{ path: "./plugin.ts" }]));

    const failed = await ask(["-P", plugins, "hi"], {
      env: { PLUGIN_FAILS: "1" },
    });
    expect(failed.stdout).toBe("");
    expect(failed.stderr).toContain("boom");
    expect(failed.exitCode).toBe(1);

    const retried = await ask(["-P", plugins, "hi"]);
    expect(retried.stdout).toBe("ANSWER\n");
    expect(prompts).toEqual(["hi"]);
  },
  TIMEOUT,
);

test(
  "config set commands running at the same time keep every key",
  async () => {
    const names = ["openai", "anthropic", "groq", "xai", "mistral", "cohere"];
    const results = await Promise.all(
      names.map((name) => cli(["config", "set", name, `key-${name}`])),
    );
    expect(results.map(({ exitCode }) => exitCode)).toEqual(names.map(() => 0));
    expect(await Bun.file(join(configDir, "apiKeys.json")).json()).toEqual(
      Object.fromEntries(names.map((name) => [name, `key-${name}`])),
    );
  },
  TIMEOUT,
);

test(
  "config show lists a key set under an alternative name",
  async () => {
    const { stdout } = await cli(["config", "show"], {
      env: { TOGETHER_API_KEY: "secret" },
    });
    expect(stdout).toContain("togetherai: TOGETHER_API_KEY (set)");
  },
  TIMEOUT,
);
