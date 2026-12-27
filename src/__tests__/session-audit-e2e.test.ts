import { afterEach, beforeEach, expect, test } from "bun:test";
import { lstat, mkdir, mkdtemp, readdir, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CLI = join(import.meta.dir, "..", "index.ts");
const TIMEOUT = 30_000;
const MODEL = [
  "--no-update-check",
  "--no-stream",
  "--retries",
  "0",
  "-m",
  "lmstudio/test",
];

let home: string;
let history: string;
let server: Bun.Server<undefined>;
let requests: Array<{ messages: unknown[] }>;
/** Runs before each reply, so a test can hold several requests open. */
let beforeReply: () => Promise<void> | void;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "ai-pipe-session-audit-"));
  history = join(home, ".ai-pipe", "history");
  requests = [];
  beforeReply = () => {};
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    async fetch(request) {
      requests.push((await request.json()) as (typeof requests)[number]);
      await beforeReply();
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

async function runCli(args: string[], stdin = "") {
  const child = Bun.spawn([process.execPath, CLI, ...args], {
    cwd: home,
    env: {
      HOME: home,
      USERPROFILE: home,
      PATH: process.env.PATH,
      LM_STUDIO_BASE_URL: new URL("/v1", server.url).href,
    },
    stdin: new Blob([stdin]),
    stdout: "pipe",
    stderr: "pipe",
    timeout: 25_000,
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { stdout, stderr, exitCode };
}

const ask = (session: string, prompt: string) =>
  runCli([...MODEL, "-C", session, prompt]);

test(
  "processes finishing one session together never lose a turn reported as saved",
  async () => {
    const count = 6;
    const allWaiting = Promise.withResolvers<void>();
    beforeReply = () => {
      if (requests.length === count) allWaiting.resolve();
      return allWaiting.promise;
    };
    const results = await Promise.all(
      Array.from({ length: count }, (_, index) => ask("race", `turn ${index}`)),
    );
    const failed = results.filter(({ exitCode }) => exitCode !== 0);
    for (const { stderr } of failed) {
      expect(stderr).toContain("was changed by another process");
    }
    expect(failed).toHaveLength(count - 1);
    expect(await Bun.file(join(history, "race.json")).json()).toHaveLength(2);
  },
  TIMEOUT,
);

test(
  "sessions with long names are saved and continued",
  async () => {
    for (const length of [225, 250, 300]) {
      const name = "x".repeat(length);
      requests = [];
      for (const prompt of ["one", "two"]) {
        const result = await ask(name, prompt);
        expect(result.stderr).toBe("");
        expect(result.exitCode).toBe(0);
      }
      expect(requests[1]?.messages).toHaveLength(3);
    }
    const entries = await readdir(history);
    expect(entries.filter((name) => name.includes(".tmp-"))).toEqual([]);
    // Names that already fit keep their file.
    expect(entries).toContain(`${"x".repeat(250)}.json`);
  },
  TIMEOUT,
);

test.skipIf(process.platform === "win32")(
  "symlinked session and config files are updated in place",
  async () => {
    const synced = join(home, "synced");
    await mkdir(synced);
    await mkdir(history, { recursive: true });
    const links = [
      [join(synced, "s.json"), join(history, "s.json"), "[]"],
      [
        join(synced, "config.json"),
        join(home, ".ai-pipe", "config.json"),
        '{"model":"lmstudio/test"}',
      ],
    ] as const;
    for (const [target, link, content] of links) {
      await Bun.write(target, content);
      await symlink(target, link);
    }

    expect((await ask("s", "hi")).exitCode).toBe(0);
    const set = await runCli(["config", "set", "temperature", "0.5"]);
    expect(set.exitCode).toBe(0);

    for (const [, link] of links) {
      expect((await lstat(link)).isSymbolicLink()).toBe(true);
    }
    expect(await Bun.file(links[0][0]).json()).toHaveLength(2);
    expect(await Bun.file(links[1][0]).json()).toMatchObject({
      temperature: 0.5,
    });
  },
  TIMEOUT,
);

test(
  "import rejects messages that can never be sent",
  async () => {
    const image = { type: "image", image: "data:image/png;base64,AAAA" };
    const text = { type: "text", text: "hi" };
    for (const message of [
      { role: "system", content: [text] },
      { role: "assistant", content: [image] },
    ]) {
      const result = await runCli(
        ["session", "import", "bad"],
        JSON.stringify([message]),
      );
      expect(result.stderr).toContain("Invalid session format");
      expect(result.exitCode).toBe(1);
    }

    const valid = [
      { role: "system", content: "be brief" },
      { role: "user", content: [text, image] },
      { role: "assistant", content: [text] },
    ];
    const imported = await runCli(
      ["session", "import", "good"],
      JSON.stringify(valid),
    );
    expect(imported.exitCode).toBe(0);
    expect((await ask("good", "next")).exitCode).toBe(0);
    expect(requests[0]?.messages).toHaveLength(4);
  },
  TIMEOUT,
);

test.each([
  ["delete", ["delete", "my", "chat"]],
  ["export", ["export", "my", "chat"]],
  ["import", ["import", "other", "my.json", "chat"]],
])(
  "session %s rejects extra words instead of using part of the name",
  async (_action, args) => {
    const saved = '[{"role":"user","content":"hi"}]';
    await Bun.write(join(history, "my.json"), saved);
    await Bun.write(join(home, "my.json"), saved);
    const result = await runCli(["session", ...args]);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("Unexpected argument: chat.");
    expect(result.exitCode).toBe(1);
    expect(await Bun.file(join(history, "my.json")).text()).toBe(saved);
    expect(await Bun.file(join(history, "other.json")).exists()).toBe(false);
  },
  TIMEOUT,
);
