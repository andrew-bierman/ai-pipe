import {
  afterEach,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { mkdirSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Starting a process can take longer than the default 5 seconds on a busy machine.
setDefaultTimeout(30_000);

const CLI = join(import.meta.dir, "..", "index.ts");

let testHome: string;
let configDir: string;
let historyDir: string;

function makeTmpDir(): string {
  return join(
    tmpdir(),
    `ai-cli-safety-${Date.now()}-${Math.random().toString(36).slice(2)}`,
  );
}

beforeEach(() => {
  testHome = makeTmpDir();
  configDir = join(testHome, ".ai-pipe");
  historyDir = join(configDir, "history");
  mkdirSync(historyDir, { recursive: true });
});

afterEach(() => {
  rmSync(testHome, { recursive: true, force: true });
});

async function runCLI(
  args: string[],
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const proc = Bun.spawn(["bun", CLI, ...args], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
      HOME: testHome,
      USERPROFILE: testHome,
    },
  });
  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  const exitCode = await proc.exited;
  return { stdout, stderr, exitCode };
}

describe("CLI: config refuses to overwrite unparseable files", () => {
  test("config set aborts on malformed config.json and leaves it untouched", async () => {
    const configPath = join(configDir, "config.json");
    const corrupt = "{ not valid json";
    await Bun.write(configPath, corrupt);

    const { exitCode, stderr } = await runCLI([
      "config",
      "set",
      "model",
      "openai/gpt-4o",
    ]);

    expect(exitCode).toBe(1);
    expect(stderr).toContain(configPath);
    expect(stderr).toContain("JSON syntax error");
    expect(await Bun.file(configPath).text()).toBe(corrupt);
  });

  test("config set aborts on malformed apiKeys.json and leaves it untouched", async () => {
    const apiKeysPath = join(configDir, "apiKeys.json");
    const corrupt = "{ not valid json";
    await Bun.write(apiKeysPath, corrupt);

    const { exitCode, stderr } = await runCLI([
      "config",
      "set",
      "openai",
      "sk-test",
    ]);

    expect(exitCode).toBe(1);
    expect(stderr).toContain(apiKeysPath);
    expect(stderr).toContain("JSON syntax error");
    expect(await Bun.file(apiKeysPath).text()).toBe(corrupt);
  });

  test("config reset aborts on malformed config.json and leaves it untouched", async () => {
    const configPath = join(configDir, "config.json");
    const corrupt = "{ not valid json";
    await Bun.write(configPath, corrupt);

    const { exitCode, stderr } = await runCLI(["config", "reset"]);

    expect(exitCode).toBe(1);
    expect(stderr).toContain(configPath);
    expect(await Bun.file(configPath).text()).toBe(corrupt);
  });

  test("config show aborts on malformed apiKeys.json", async () => {
    const apiKeysPath = join(configDir, "apiKeys.json");
    await Bun.write(apiKeysPath, "not valid json");

    const { exitCode, stderr } = await runCLI(["config", "show"]);

    expect(exitCode).toBe(1);
    expect(stderr).toContain(apiKeysPath);
  });

  test("config set writes atomically and leaves no temp files", async () => {
    const { exitCode } = await runCLI([
      "config",
      "set",
      "model",
      "openai/gpt-4o",
    ]);

    expect(exitCode).toBe(0);
    expect(
      JSON.parse(await Bun.file(join(configDir, "config.json")).text()),
    ).toEqual({ model: "openai/gpt-4o" });
    expect(
      readdirSync(configDir).filter((entry) => entry.includes(".tmp-")),
    ).toEqual([]);
  });
});

describe("CLI: init refuses to overwrite unparseable files", () => {
  test("init aborts on malformed config.json and leaves it untouched", async () => {
    const configPath = join(configDir, "config.json");
    const corrupt = "{ not valid json";
    await Bun.write(configPath, corrupt);

    const { exitCode, stderr } = await runCLI(["init"]);

    expect(exitCode).toBe(1);
    expect(stderr).toContain(configPath);
    expect(await Bun.file(configPath).text()).toBe(corrupt);
  });

  test("init aborts on malformed apiKeys.json and leaves it untouched", async () => {
    const apiKeysPath = join(configDir, "apiKeys.json");
    const corrupt = "{ not valid json";
    await Bun.write(apiKeysPath, corrupt);

    const { exitCode, stderr } = await runCLI(["init"]);

    expect(exitCode).toBe(1);
    expect(stderr).toContain(apiKeysPath);
    expect(await Bun.file(apiKeysPath).text()).toBe(corrupt);
  });
});

describe("CLI: session import and corrupt session files", () => {
  const messages = [{ role: "user", content: "hello" }];

  test("session import requires --force to overwrite an existing session", async () => {
    const sessionName = "existing-session";
    const sessionPath = join(historyDir, `${sessionName}.json`);
    const oldContent = JSON.stringify([{ role: "user", content: "old" }]);
    await Bun.write(sessionPath, oldContent);
    const inputPath = join(testHome, "import.json");
    await Bun.write(inputPath, JSON.stringify(messages));

    const denied = await runCLI(["session", "import", sessionName, inputPath]);
    expect(denied.exitCode).toBe(1);
    expect(denied.stderr).toContain("already exists");
    expect(denied.stderr).toContain("--force");
    expect(await Bun.file(sessionPath).text()).toBe(oldContent);

    const forced = await runCLI([
      "session",
      "import",
      sessionName,
      inputPath,
      "--force",
    ]);
    expect(forced.exitCode).toBe(0);
    expect(JSON.parse(await Bun.file(sessionPath).text())).toEqual(messages);
    expect(
      readdirSync(historyDir).filter((entry) => entry.includes(".tmp-")),
    ).toEqual([]);
  });

  test("session export aborts on a corrupt session file", async () => {
    const sessionName = "corrupt-session";
    const sessionPath = join(historyDir, `${sessionName}.json`);
    await Bun.write(sessionPath, "not valid json {");

    const { exitCode, stderr } = await runCLI([
      "session",
      "export",
      sessionName,
    ]);

    expect(exitCode).toBe(1);
    expect(stderr).toContain("Invalid session history file");
    expect(stderr).toContain(sessionPath);
  });
});
