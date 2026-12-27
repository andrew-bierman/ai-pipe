import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "../..");
const CLI = join(ROOT, "src/index.ts");
const TIMEOUT = 20_000;

type Reply =
  | { text: string }
  | { status: number; message: string }
  | { text: string; error: string }
  | { text: string; stall: true };

let home: string;
let reply: (request: number) => Reply;
let requests: Array<{ messages: Array<{ role: string; content: string }> }>;
let server: ReturnType<typeof Bun.serve>;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "ai-pipe-chat-e2e-"));
  requests = [];
  reply = () => ({ text: "answer" });
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    async fetch(request) {
      requests.push((await request.json()) as (typeof requests)[number]);
      const result = reply(requests.length);
      if ("status" in result) {
        return Response.json(
          { error: { message: result.message } },
          { status: result.status },
        );
      }
      const event = (data: unknown) => `data: ${JSON.stringify(data)}\n\n`;
      const chunk = (delta: object, finish_reason: string | null) =>
        event({
          id: "r",
          object: "chat.completion.chunk",
          created: 0,
          model: "m",
          choices: [{ index: 0, delta, finish_reason }],
        });
      return new Response(
        new ReadableStream({
          start(controller) {
            const write = (text: string) =>
              controller.enqueue(new TextEncoder().encode(text));
            write(chunk({ content: result.text }, null));
            if ("stall" in result) return;
            if ("error" in result) {
              write(event({ error: { message: result.error } }));
            } else {
              write(chunk({}, "stop"));
            }
            write("data: [DONE]\n\n");
            controller.close();
          },
        }),
        { headers: { "Content-Type": "text/event-stream" } },
      );
    },
  });
});

afterEach(async () => {
  server.stop(true);
  await rm(home, { recursive: true, force: true });
});

const env = () => ({
  HOME: home,
  USERPROFILE: home,
  PATH: process.env.PATH,
  TERM: "xterm-256color",
  LM_STUDIO_BASE_URL: new URL("/v1", server.url).href,
});

const chatArgs = (...args: string[]) => [
  process.execPath,
  CLI,
  "--no-update-check",
  "--chat",
  "--retries",
  "0",
  "-m",
  "lmstudio/m",
  ...args,
];

async function runChat(input: string, args: string[] = []) {
  const child = Bun.spawn(chatArgs(...args), {
    cwd: home,
    env: env(),
    stdin: new Blob([input]),
    stdout: "pipe",
    stderr: "pipe",
    timeout: 15_000,
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { stdout, stderr, exitCode };
}

/** A chat on a priced model where each turn costs $2.50. */
function pricedChat(
  finish: string,
  budget: number,
  inputTokens: number | null,
) {
  return [
    process.execPath,
    "-e",
    `
    import { MockLanguageModelV3, simulateReadableStream } from "ai/test";
    import { startChat } from "./src/chat.ts";
    const model = new MockLanguageModelV3({
      doStream: async () => ({
        stream: simulateReadableStream({ chunks: [
          { type: "text-start", id: "1" },
          { type: "text-delta", id: "1", delta: "reply" },
          { type: "text-end", id: "1" },
          {
            type: "finish",
            finishReason: { unified: "${finish}", raw: "${finish}" },
            usage: {
              inputTokens: { total: ${inputTokens ?? undefined} },
              outputTokens: { total: ${inputTokens === null ? undefined : 0} },
            },
          },
        ] }),
      }),
    });
    await startChat({
      model, modelString: "openai/gpt-4o", markdown: false, showCost: true,
      budget: ${budget},
    });
    `,
  ];
}

async function runPriced({
  finish,
  budget,
  input,
  inputTokens = 1_000_000,
}: {
  finish: string;
  budget: number;
  input: string;
  inputTokens?: number | null;
}) {
  const child = Bun.spawn(pricedChat(finish, budget, inputTokens), {
    cwd: ROOT,
    env: env(),
    stdin: new Blob([input]),
    stdout: "pipe",
    stderr: "pipe",
    timeout: 15_000,
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { stdout, stderr, exitCode };
}

test(
  "chat reports API errors like a single prompt does",
  async () => {
    reply = () => ({ status: 500, message: "boom\nsecond line" });
    const result = await runChat("hi\n");
    expect(result.stderr).toContain("Error: API returned 500: boom\n");
    expect(result.stderr).not.toContain("second line");
    expect(result.exitCode).toBe(1);
  },
  TIMEOUT,
);

test(
  "a mid-stream error keeps its message and the failed turn leaves the history",
  async () => {
    reply = (request) =>
      request === 2
        ? { text: "part", error: "overloaded" }
        : { text: `answer ${request}` };
    const result = await runChat("one\ntwo\nthree\n");
    expect(result.stderr).toContain("Error: overloaded");
    expect(result.stderr).not.toContain("[object Object]");
    expect(result.stdout).toBe("answer 1\npart\nanswer 3\n");
    expect(result.exitCode).toBe(1);
    expect(requests[2]?.messages.map(({ content }) => content)).toEqual([
      "one",
      "answer 1",
      "three",
    ]);
  },
  TIMEOUT,
);

test(
  "a failed /model in piped input sets a failure status and chat goes on",
  async () => {
    const result = await runChat("/model nope/x\nhi\n");
    expect(result.stderr).toContain("nope");
    expect(result.stdout).toBe("answer\n");
    expect(result.exitCode).toBe(1);
  },
  TIMEOUT,
);

test.each([
  ["SIGTERM", 143],
  ["SIGINT", 130],
] as const)(
  "%s during a piped reply ends the chat with status %d",
  async (signal, status) => {
    reply = () => ({ text: "part", stall: true });
    const child = Bun.spawn(chatArgs(), {
      cwd: home,
      env: env(),
      stdin: new Blob(["hi\nnext\n"]),
      stdout: "pipe",
      stderr: "pipe",
      timeout: 15_000,
      killSignal: "SIGKILL",
    });
    const reader = child.stdout.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toBe("part");
    child.kill(signal);
    expect(await child.exited).toBe(status);
    // The rest of the input is not sent.
    expect(requests).toHaveLength(1);
  },
  TIMEOUT,
);

test(
  "a signal discards an unfinished prompt instead of sending it",
  async () => {
    const child = Bun.spawn(chatArgs(), {
      cwd: home,
      env: env(),
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      timeout: 15_000,
      killSignal: "SIGKILL",
    });
    // The first answer shows that chat has read this whole chunk of input.
    child.stdin.write("hi\ndraft\\\n");
    child.stdin.flush();
    const reader = child.stdout.getReader();
    let stdout = "";
    while (!stdout.includes("answer\n")) {
      const { value, done } = await reader.read();
      if (done) break;
      stdout += new TextDecoder().decode(value);
    }
    child.kill("SIGTERM");
    expect(await child.exited).toBe(143);
    expect(requests).toHaveLength(1);
  },
  TIMEOUT,
);

test(
  "a closed output pipe ends chat quietly",
  async () => {
    reply = () => ({ text: "x".repeat(200_000) });
    const child = Bun.spawn(
      [
        "bash",
        "-c",
        'set -o pipefail; "$@" | head -c 3',
        "bash",
        ...chatArgs(),
      ],
      {
        cwd: home,
        env: env(),
        stdin: new Blob(["one\ntwo\nthree\n"]),
        stdout: "pipe",
        stderr: "pipe",
        timeout: 15_000,
      },
    );
    const [stdout, stderr] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect(stdout).toBe("xxx");
    expect(stderr).toBe("ai-pipe chat · lmstudio/m · /help\n");
    expect(await child.exited).toBe(0);
  },
  TIMEOUT,
);

test.skipIf(!existsSync("/dev/full"))(
  "a failed write ends chat with one error",
  async () => {
    const child = Bun.spawn(chatArgs(), {
      cwd: home,
      env: env(),
      stdin: new Blob(["one\ntwo\n"]),
      stdout: Bun.file("/dev/full"),
      stderr: "pipe",
      timeout: 15_000,
    });
    const stderr = await new Response(child.stderr).text();
    expect(stderr.match(/Could not write output/g)).toHaveLength(1);
    expect(await child.exited).toBe(1);
  },
  TIMEOUT,
);

test(
  "failed turns count toward the cost and the budget",
  async () => {
    const result = await runPriced({
      finish: "error",
      budget: 3,
      input: "one\ntwo\nthree\n",
    });
    expect(result.stdout).toBe("reply\nreply\n");
    expect(result.stderr).toContain("session $2.5000");
    expect(result.stderr).toContain("session $5.0000");
    expect(result.exitCode).toBe(1);
  },
  TIMEOUT,
);

test(
  "missing token usage is not reported as a free or in-budget turn",
  async () => {
    const result = await runPriced({
      finish: "stop",
      budget: 1,
      input: "one\n",
      inputTokens: null,
    });
    expect(result.stdout).toBe("reply\n");
    expect(result.stderr).toContain("did not report token usage");
    expect(result.stderr).toContain("budget cannot be enforced");
    expect(result.stderr).not.toContain("$0.0000 (0 tokens)");
  },
  TIMEOUT,
);

test(
  "piped chat stops at the budget instead of reading a prompt as the answer",
  async () => {
    const stopped = await runPriced({
      finish: "stop",
      budget: 0.01,
      input: "one\ny\nthree\n",
    });
    expect(stopped.stdout).toBe("reply\n");
    expect(stopped.stderr).toContain("passed the budget of $0.01");
    expect(stopped.stderr).not.toContain("[y/N]");
    expect(stopped.exitCode).toBe(1);

    const finished = await runPriced({
      finish: "stop",
      budget: 0.01,
      input: "one\n",
    });
    expect(finished.stderr).not.toContain("Error:");
    expect(finished.exitCode).toBe(0);
  },
  TIMEOUT,
);

test(
  "Enter accepts the default answer to the budget question",
  async () => {
    let output = "";
    const waiting: Array<{ text: string; done: () => void }> = [];
    const decoder = new TextDecoder();
    const terminal = new Bun.Terminal({
      cols: 80,
      rows: 24,
      data(_, chunk) {
        output += Bun.stripANSI(decoder.decode(chunk, { stream: true }));
        for (const { text, done } of waiting) if (output.includes(text)) done();
      },
    });
    const waitFor = (text: string) =>
      new Promise<void>((done) => {
        if (output.includes(text)) done();
        else waiting.push({ text, done });
      });
    const child = Bun.spawn(pricedChat("stop", 0.01, 1_000_000), {
      cwd: ROOT,
      env: env(),
      terminal,
      timeout: 8_000,
      // Chat exits with status 0 on SIGTERM, which would hide a hang.
      killSignal: "SIGKILL",
    });
    try {
      await waitFor("/help");
      terminal.write("\r");
      terminal.write("one\r");
      await waitFor("[y/N]");
      terminal.write("\r");
      expect(await child.exited).toBe(0);
    } finally {
      child.kill();
      terminal.close();
    }
  },
  TIMEOUT,
);
