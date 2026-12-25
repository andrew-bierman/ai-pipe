import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rm, stat, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateCompletions } from "../completions.ts";
import { checkForUpdates } from "../update.ts";

const CLI = join(import.meta.dir, "..", "index.ts");
const TIMEOUT = 30_000;

interface ChatRequest {
  messages: { role: string; content: string }[];
  max_tokens?: number;
}

let home: string;
let configDir: string;
let server: Bun.Server<undefined>;
let requests: ChatRequest[];

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "ai-pipe-cli-audit-"));
  configDir = join(home, ".ai-pipe");
  requests = [];
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      requests.push((await request.json()) as ChatRequest);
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

async function runCommand(cmd: string[]) {
  const proc = Bun.spawn(cmd, {
    cwd: home,
    env: {
      HOME: home,
      USERPROFILE: home,
      PATH: process.env.PATH,
      LM_STUDIO_BASE_URL: new URL("/v1", server.url).href,
    },
    stdin: new Blob([""]),
    stdout: "pipe",
    stderr: "pipe",
    timeout: 15_000,
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, exitCode };
}

const runCli = (...args: string[]) =>
  runCommand([process.execPath, CLI, ...args]);

const ask = (...args: string[]) =>
  runCli(
    "--no-update-check",
    "--no-stream",
    "--no-cache",
    "-m",
    "lmstudio/test",
    ...args,
  );

describe("numeric flags", () => {
  test.each([
    ["--max-output-tokens", "100k"],
    ["--temperature", "0.5abc"],
    ["--retries", "2.7"],
    ["--budget", "1,50"],
  ])(
    "%s rejects %s instead of using part of it",
    async (flag, value) => {
      const result = await ask("hi", flag, value);
      expect(result.stderr).toStartWith("Error: Invalid option");
      expect(result.exitCode).toBe(1);
      expect(requests).toEqual([]);
    },
    TIMEOUT,
  );

  test(
    "read exponents in full",
    async () => {
      expect((await ask("hi", "--max-output-tokens", "1e3")).exitCode).toBe(0);
      expect(requests[0]?.max_tokens).toBe(1000);
    },
    TIMEOUT,
  );
});

describe("flags without their value", () => {
  test.each([
    ["-f", "--file"],
    ["-i", "--image"],
    ["-C", "--session"],
    ["-T", "--template"],
    ["-r", "--role"],
    ["-c", "--config"],
    ["-D", "--diff"],
    ["--chain", "--chain"],
    ["--mcp", "--mcp"],
    ["--completions", "--completions"],
  ])(
    "%s is an error, not ignored",
    async (flag, name) => {
      expect(await ask("hi", flag)).toEqual({
        stdout: "",
        stderr: `Error: Missing value for ${name}.\n`,
        exitCode: 1,
      });
      expect(requests).toEqual([]);
    },
    TIMEOUT,
  );

  test(
    "--system may be blank, to override a configured prompt",
    async () => {
      await Bun.write(
        join(configDir, "config.json"),
        JSON.stringify({ system: "configured" }),
      );
      expect((await ask("hi", "--system", "")).exitCode).toBe(0);
      expect(JSON.stringify(requests[0])).not.toContain("configured");
    },
    TIMEOUT,
  );
});

test(
  "--file takes the next argument even if it starts with a dash",
  async () => {
    await Bun.write(join(home, "-notes.txt"), "dashed notes");
    expect((await ask("hi", "-f", "-notes.txt")).exitCode).toBe(0);
    expect(requests[0]?.messages[0]?.content).toContain("dashed notes");

    const swallowed = await ask("hi", "-f", "--json");
    expect(swallowed.stderr).toBe("Error: File not found: --json\n");
    expect(swallowed.exitCode).toBe(1);

    // Here -f is the system prompt.
    expect((await ask("-s", "-f", "hi")).exitCode).toBe(0);
    expect(requests.at(-1)?.messages).toEqual([
      { role: "system", content: "-f" },
      { role: "user", content: "hi" },
    ]);
  },
  TIMEOUT,
);

test(
  "a negated flag with a value is rejected instead of ignored",
  async () => {
    const result = await ask("hi", "--no-cache=true");
    expect(result.stderr).toStartWith(
      "Error: Unknown option: --no-cache=true.",
    );
    expect(result.exitCode).toBe(1);
    expect(requests).toEqual([]);
  },
  TIMEOUT,
);

test(
  "config set rejects an unquoted value instead of saving its first word",
  async () => {
    const result = await runCli("config", "set", "system", "You", "are", "x");
    expect(result.stderr).toContain("Quote a value that contains spaces");
    expect(result.stdout).toBe("");
    expect(result.exitCode).toBe(1);
    expect(await Bun.file(join(configDir, "config.json")).exists()).toBe(false);
  },
  TIMEOUT,
);

test(
  "an unknown session command fails and keeps stdout clean",
  async () => {
    const result = await runCli("session", "lst");
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("Usage: ai-pipe session <command>");
    expect(result.exitCode).toBe(1);
  },
  TIMEOUT,
);

// Root can read every file.
describe.skipIf(process.getuid?.() === 0)("unreadable input", () => {
  test.each([
    ["role", ["-r", "locked", "hi"]],
    ["template", ["-T", "locked", "hi"]],
    ["session import", ["session", "import", "x", ".ai-pipe/roles/locked.md"]],
  ])(
    "%s reports one line without a stack trace",
    async (_name, args) => {
      for (const dir of ["roles", "templates"]) {
        const path = join(configDir, dir, "locked.md");
        await Bun.write(path, "x");
        await chmod(path, 0);
      }
      const result = await ask(...args);
      expect(result.stderr).toMatch(/^Error: EACCES: .*\n$/);
      expect(result.exitCode).toBe(1);
    },
    TIMEOUT,
  );
});

test.skipIf(process.platform === "win32")(
  "a directory as stdin reports one line without a stack trace",
  async () => {
    const result = await runCommand([
      "sh",
      "-c",
      '"$0" "$@" < /',
      process.execPath,
      CLI,
      "--no-update-check",
      "-m",
      "lmstudio/test",
      "hi",
    ]);
    expect(result.stderr).toMatch(/^Error: EISDIR: .*\n$/);
    expect(result.exitCode).toBe(1);
  },
  TIMEOUT,
);

test(
  "--roles and --templates list symlinked files, which can also be loaded",
  async () => {
    await Bun.write(join(home, "shared.md"), "shared");
    for (const dir of ["roles", "templates"]) {
      await mkdir(join(configDir, dir), { recursive: true });
      await symlink(join(home, "shared.md"), join(configDir, dir, "linked.md"));
      const { stdout } = await runCli(`--${dir}`);
      expect(stdout).toBe(`Available ${dir}:\n  - linked\n`);
    }
  },
  TIMEOUT,
);

test("the update check creates the config directory owner-only", async () => {
  await checkForUpdates(join(configDir, ".update-check"), AbortSignal.abort());
  expect((await stat(configDir)).mode & 0o777).toBe(0o700);
});

test.skipIf(!Bun.which("bash"))(
  "bash completes names that contain spaces as one word",
  async () => {
    await Bun.write(join(home, "my file.txt"), "");
    await mkdir(join(home, "my dir"));
    const script = `${generateCompletions("bash")}
complete_words() {
  COMP_WORDS=("$@"); COMP_CWORD=$(($# - 1)); COMPREPLY=()
  _ai_pipe_completions
  printf '[%s]' "\${COMPREPLY[@]}"
}
complete_words ai-pipe -f "my f"
complete_words ai-pipe -c my
complete_words ai-pipe --completions ""`;
    const { stdout } = await runCommand(["bash", "--norc", "-c", script]);
    expect(stdout).toBe("[my file.txt][my dir][bash][zsh][fish]");
  },
  TIMEOUT,
);
