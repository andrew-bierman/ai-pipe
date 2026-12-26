import {
  afterAll,
  beforeAll,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Starting a process can take longer than the default 5 seconds on a busy machine.
setDefaultTimeout(30_000);

const CLI = join(import.meta.dir, "..", "index.ts");

const SESSION_NAME = "cli-export-test";
const SESSION_MESSAGES = [
  { role: "user", content: "What is the capital of France?" },
  { role: "assistant", content: "The capital of France is Paris." },
];

function makeTmpDir(): string {
  const dir = join(
    tmpdir(),
    `ai-session-export-${Date.now()}-${Math.random().toString(36).slice(2)}`,
  );
  mkdirSync(dir, { recursive: true });
  return dir;
}

const testHome = makeTmpDir();
const historyDir = join(testHome, ".ai-pipe", "history");

beforeAll(async () => {
  mkdirSync(historyDir, { recursive: true });
  await Bun.write(
    join(historyDir, `${SESSION_NAME}.json`),
    JSON.stringify(SESSION_MESSAGES, null, 2),
  );
});

afterAll(() => rmSync(testHome, { recursive: true, force: true }));

async function runCLI(
  args: string[],
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const proc = Bun.spawn(["bun", CLI, ...args], {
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

describe("CLI: session export --format", () => {
  test("--format md emits Markdown, not JSON", async () => {
    const { stdout, stderr, exitCode } = await runCLI([
      "session",
      "export",
      SESSION_NAME,
      "--format",
      "md",
    ]);

    expect(exitCode).toBe(0);
    expect(stderr).toBe("");
    expect(stdout).toContain(`# Session: ${SESSION_NAME}`);
    expect(stdout).toContain("## User");
    expect(stdout).toContain("## Assistant");
    expect(stdout).toContain("What is the capital of France?");
    expect(stdout).toContain("The capital of France is Paris.");

    const trimmed = stdout.trimStart();
    expect(trimmed.startsWith("[")).toBe(false);
    expect(trimmed.startsWith("{")).toBe(false);
    expect(() => JSON.parse(stdout)).toThrow();
  });

  test("--format json emits valid JSON", async () => {
    const { stdout, stderr, exitCode } = await runCLI([
      "session",
      "export",
      SESSION_NAME,
      "--format",
      "json",
    ]);

    expect(exitCode).toBe(0);
    expect(stderr).toBe("");
    expect(JSON.parse(stdout)).toEqual(SESSION_MESSAGES);
  });

  test("unsupported format exits non-zero with a clear error", async () => {
    const { stdout, stderr, exitCode } = await runCLI([
      "session",
      "export",
      SESSION_NAME,
      "--format",
      "bogus",
    ]);

    expect(exitCode).not.toBe(0);
    expect(stdout).toBe("");
    expect(stderr.toLowerCase()).toContain("bogus");
    expect(stderr.toLowerCase()).toContain("format");
  });
});

describe("CLI: session names with special characters", () => {
  test("a session is reachable by its original and its listed name", async () => {
    const original = "notes.v1/日本";
    const source = join(testHome, "import.json");
    await Bun.write(source, JSON.stringify(SESSION_MESSAGES));
    expect(
      (await runCLI(["session", "import", original, source])).exitCode,
    ).toBe(0);

    const { stdout: list } = await runCLI(["session", "list"]);
    const listed = list.match(/notes_v1___-[0-9a-f]{12}/)?.[0] ?? "";
    expect(listed).not.toBe("");

    for (const name of [original, listed]) {
      const { stdout } = await runCLI(["session", "export", name]);
      expect(JSON.parse(stdout)).toEqual(SESSION_MESSAGES);
    }

    // The colliding name from older versions must not reach this session.
    expect(
      (await runCLI(["session", "delete", "notes_v1___"])).exitCode,
    ).not.toBe(0);
    expect((await runCLI(["session", "delete", original])).exitCode).toBe(0);
    expect((await runCLI(["session", "export", listed])).exitCode).not.toBe(0);
  }, 20_000);
});
