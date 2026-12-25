import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CLI = join(import.meta.dir, "..", "index.ts");
const MODEL = "community/example-model";
const COMPLETION = {
  id: "chatcmpl-local",
  created: 1,
  model: MODEL,
};

async function runCli(
  args: string[],
  env: Record<string, string> = {},
  {
    stdin = "",
    testHome,
    config,
  }: { stdin?: string; testHome?: string; config?: object } = {},
) {
  const configDir =
    testHome ?? (await mkdtemp(join(tmpdir(), "ai-pipe-local-")));
  try {
    if (config) {
      await Bun.write(join(configDir, "config.json"), JSON.stringify(config));
    }
    const proc = Bun.spawn(
      [
        process.execPath,
        CLI,
        "--config",
        configDir,
        "--no-update-check",
        ...args,
      ],
      {
        cwd: configDir,
        env: {
          HOME: configDir,
          USERPROFILE: configDir,
          OPENAI_API_KEY: "cloud-key-must-stay-private",
          ...env,
        },
        stdin: new Blob([stdin]),
        stdout: "pipe",
        stderr: "pipe",
        signal: AbortSignal.timeout(4_000),
      },
    );
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { stdout, stderr, exitCode };
  } finally {
    if (testHome === undefined) {
      await rm(configDir, { recursive: true, force: true });
    }
  }
}

function serveModel(path: string, respond: () => Response, models?: string[]) {
  const requests: { authorization: string | null; body: unknown }[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      if (
        models &&
        request.method === "GET" &&
        new URL(request.url).pathname === "/v1/models"
      ) {
        return Response.json({ data: models.map((id) => ({ id })) });
      }
      if (new URL(request.url).pathname !== path || request.method !== "POST") {
        return new Response("Unknown endpoint", { status: 404 });
      }
      requests.push({
        authorization: request.headers.get("authorization"),
        body: await request.json(),
      });
      return respond();
    },
  });
  return { server, requests };
}

function chatCompletion(content = "A local answer") {
  return Response.json({
    ...COMPLETION,
    object: "chat.completion",
    choices: [
      {
        index: 0,
        message: { role: "assistant", content },
        finish_reason: "stop",
      },
    ],
    usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 },
  });
}

test("LM Studio streams an answer for piped input without sending the OpenAI key", async () => {
  const { server, requests } = serveModel("/v1/chat/completions", () => {
    const chunks = [
      { delta: { role: "assistant", content: "Local " }, finish_reason: null },
      { delta: { content: "stream" }, finish_reason: null },
      { delta: {}, finish_reason: "stop" },
    ].map((choice) => ({
      ...COMPLETION,
      object: "chat.completion.chunk",
      choices: [{ index: 0, ...choice }],
    }));
    const events = [
      ...chunks,
      {
        ...COMPLETION,
        choices: [],
        usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 },
      },
    ];
    return new Response(
      `${events.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`,
      { headers: { "content-type": "text/event-stream" } },
    );
  });
  try {
    const result = await runCli(
      ["-m", `lmstudio/${MODEL}`, "Summarize this"],
      { LM_STUDIO_BASE_URL: new URL("/v1/", server.url).href },
      { stdin: "Piped source text" },
    );
    expect(result).toEqual({
      stdout: "Local stream\n",
      stderr: "",
      exitCode: 0,
    });
    expect(requests).toEqual([
      {
        authorization: null,
        body: expect.objectContaining({
          model: MODEL,
          stream: true,
          messages: [
            expect.objectContaining({
              role: "user",
              content: expect.stringContaining("Piped source text"),
            }),
          ],
        }),
      },
    ]);

    const stats = await runCli(
      ["-m", `lmstudio/${MODEL}`, "--stats", "Summarize this"],
      { LM_STUDIO_BASE_URL: new URL("/v1", server.url).href },
    );
    expect(stats.exitCode).toBe(0);
    expect(stats.stdout).toBe("Local stream\n");
    expect(stats.stderr).toContain("to first text");
    expect(stats.stderr).toContain("3 output tokens");
    expect(stats.stderr).toMatch(/\d+\.\d tok\/s end-to-end/);
    expect(requests[1]?.body).toMatchObject({
      stream_options: { include_usage: true },
    });
  } finally {
    await server.stop(true);
  }
});

test("a custom local endpoint returns JSON using its own key", async () => {
  const { server, requests } = serveModel(
    "/inference/v1/chat/completions",
    chatCompletion,
  );
  try {
    const result = await runCli(["-m", `local/${MODEL}`, "--json", "Hello"], {
      AI_PIPE_LOCAL_BASE_URL: new URL("/inference/v1", server.url).href,
      AI_PIPE_LOCAL_API_KEY: "local-key",
      LM_STUDIO_API_KEY: "other-local-key",
    });
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      model: `local/${MODEL}`,
      text: "A local answer",
      finishReason: "stop",
      usage: { inputTokens: 10, outputTokens: 3, totalTokens: 13 },
    });
    expect(requests).toEqual([
      {
        authorization: "Bearer local-key",
        body: expect.objectContaining({ model: MODEL }),
      },
    ]);
    const body = requests[0]?.body as { stream?: boolean };
    expect(body.stream).toBeUndefined();
  } finally {
    await server.stop(true);
  }
});

test("cached local responses stay with their endpoint and use the configured key", async () => {
  const testHome = await mkdtemp(join(tmpdir(), "ai-pipe-cache-"));
  const first = serveModel("/v1/chat/completions", () =>
    chatCompletion("First endpoint"),
  );
  const second = serveModel("/v1/chat/completions", () =>
    chatCompletion("Second endpoint"),
  );
  try {
    await Bun.write(
      join(testHome, "apiKeys.json"),
      JSON.stringify({ lmstudio: "configured-studio-key" }),
    );
    const args = ["-m", `lmstudio/${MODEL}`, "--no-stream", "Same prompt"];
    const firstEnv = {
      LM_STUDIO_BASE_URL: new URL("/v1", first.server.url).href,
    };
    const secondEnv = {
      LM_STUDIO_BASE_URL: new URL("/v1", second.server.url).href,
    };

    expect(await runCli(args, firstEnv, { testHome })).toEqual({
      stdout: "First endpoint\n",
      stderr: "",
      exitCode: 0,
    });
    expect(await runCli(args, secondEnv, { testHome })).toEqual({
      stdout: "Second endpoint\n",
      stderr: "",
      exitCode: 0,
    });
    expect(await runCli(args, firstEnv, { testHome })).toEqual({
      stdout: "First endpoint\n",
      stderr: "",
      exitCode: 0,
    });
    for (const { requests } of [first, second]) {
      expect(requests).toHaveLength(1);
      expect(requests[0]?.authorization).toBe("Bearer configured-studio-key");
    }
  } finally {
    await first.server.stop(true);
    await second.server.stop(true);
    await rm(testHome, { recursive: true, force: true });
  }
}, 15_000);

test("Ollama uses its native chat API through OLLAMA_HOST", async () => {
  const { server, requests } = serveModel("/api/chat", () =>
    Response.json({
      model: "test-model",
      created_at: "2026-01-01T00:00:00Z",
      message: { role: "assistant", content: "Hello from Ollama" },
      done: true,
      done_reason: "stop",
      prompt_eval_count: 2,
      eval_count: 3,
    }),
  );
  try {
    const result = await runCli(
      ["-m", "ollama/test-model", "--no-stream", "Hello"],
      {
        OLLAMA_HOST: server.url.origin,
      },
    );
    expect(result).toEqual({
      stdout: "Hello from Ollama\n",
      stderr: "",
      exitCode: 0,
    });
    expect(requests).toEqual([
      {
        authorization: null,
        body: expect.objectContaining({ model: "test-model", stream: false }),
      },
    ]);
  } finally {
    await server.stop(true);
  }
});

test("local prompts need an explicit endpoint", async () => {
  const { stdout, stderr, exitCode } = await runCli([
    "-m",
    `local/${MODEL}`,
    "Hello",
  ]);
  expect(stdout).toBe("");
  expect(stderr).toContain("AI_PIPE_LOCAL_BASE_URL");
  expect(exitCode).toBe(1);
});

test("a local server error exits nonzero without writing to stdout", async () => {
  const { server, requests } = serveModel("/v1/chat/completions", () =>
    Response.json(
      { error: { message: "The requested model is not loaded" } },
      { status: 404 },
    ),
  );
  try {
    const { stdout, stderr, exitCode } = await runCli(
      ["-m", `lmstudio/${MODEL}`, "--no-stream", "Hello"],
      {
        LM_STUDIO_BASE_URL: new URL("/v1", server.url).href,
        LM_STUDIO_API_KEY: "studio-key",
        AI_PIPE_LOCAL_API_KEY: "other-local-key",
      },
    );
    expect(stdout).toBe("");
    expect(stderr).toContain("The requested model is not loaded");
    expect(exitCode).toBe(1);
    expect(requests).toHaveLength(1);
    expect(requests[0]?.authorization).toBe("Bearer studio-key");
  } finally {
    await server.stop(true);
  }
});

test("configured providers are listed and can be compared by alias and model ID", async () => {
  const edge = serveModel("/api/v1/chat/completions", () =>
    chatCompletion("Edge answer"),
  );
  const desk = serveModel("/v1/chat/completions", () =>
    chatCompletion("Desk answer"),
  );
  try {
    const config = {
      customProviders: {
        edge: {
          baseURL: new URL("/api/v1", edge.server.url).href,
          apiKeyEnv: "EDGE_TOKEN",
        },
        desk: { baseURL: new URL("/v1", desk.server.url).href },
      },
      aliases: { fast: `edge/${MODEL}` },
      model: "fast",
    };
    const listed = await runCli(["--providers"], {}, { config });
    expect(listed.exitCode).toBe(0);
    expect(listed.stdout).toMatch(/\bedge\b/);
    expect(listed.stdout).toMatch(/\bdesk\b/);

    const result = await runCli(
      ["--diff", `fast,desk/${MODEL}`, "--json", "Compare these models"],
      { EDGE_TOKEN: "edge-only-token" },
      { config },
    );
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("");
    expect(JSON.parse(result.stdout)).toMatchObject([
      { model: `edge/${MODEL}`, text: "Edge answer" },
      { model: `desk/${MODEL}`, text: "Desk answer" },
    ]);
    const chatBody = expect.objectContaining({ model: MODEL });
    expect(edge.requests).toEqual([
      { authorization: "Bearer edge-only-token", body: chatBody },
    ]);
    expect(desk.requests).toEqual([{ authorization: null, body: chatBody }]);

    const usingDefault = await runCli(
      ["--no-stream", "Use the configured default"],
      { EDGE_TOKEN: "edge-only-token" },
      { config },
    );
    expect(usingDefault).toEqual({
      stdout: "Edge answer\n",
      stderr: "",
      exitCode: 0,
    });
  } finally {
    await edge.server.stop(true);
    await desk.server.stop(true);
  }
}, 10_000);

test("a configured provider reports a missing key before contacting the endpoint", async () => {
  const { server, requests } = serveModel(
    "/v1/chat/completions",
    chatCompletion,
  );
  try {
    const { stdout, stderr, exitCode } = await runCli(
      ["-m", `edge/${MODEL}`, "--no-stream", "Hello"],
      {},
      {
        config: {
          customProviders: {
            edge: {
              baseURL: new URL("/v1", server.url).href,
              apiKeyEnv: "EDGE_TOKEN",
            },
          },
        },
      },
    );
    expect(stdout).toBe("");
    expect(stderr).toContain("EDGE_TOKEN");
    expect(exitCode).toBe(1);
    expect(requests).toHaveLength(0);
  } finally {
    await server.stop(true);
  }
});

test("a custom provider cannot replace a built-in provider name", async () => {
  const { stdout, stderr, exitCode } = await runCli(
    ["--providers"],
    {},
    {
      config: {
        customProviders: { openai: { baseURL: "http://localhost/v1" } },
      },
    },
  );
  expect(stdout).toBe("");
  expect(stderr).toContain("customProviders");
  expect(exitCode).toBe(1);
});

test("piped chat switches models and retries without duplicating context", async () => {
  const { server, requests } = serveModel("/v1/chat/completions", () => {
    const chunk = {
      ...COMPLETION,
      choices: [
        { index: 0, delta: { content: "Answer" }, finish_reason: "stop" },
      ],
    };
    return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
      headers: { "content-type": "text/event-stream" },
    });
  });
  try {
    const result = await runCli(
      ["--chat", "-m", `lmstudio/${MODEL}`],
      { LM_STUDIO_BASE_URL: new URL("/v1", server.url).href },
      {
        config: { aliases: { next: "lmstudio/another/model" } },
        stdin:
          "First\n/model unknown/missing\n/model next\n/settings\n/retry\n/clear\nSecond\n/bye\n",
      },
    );
    // The unknown model is reported and fails the script, but chat goes on.
    expect(result.exitCode).toBe(1);
    expect(result.stdout).toBe("Answer\nAnswer\nAnswer\n");
    expect(result.stderr).toContain('Unknown provider "unknown"');
    expect(result.stderr).toContain("Model: lmstudio/another/model");
    expect(result.stderr).toContain("maxRetries: SDK default");
    const firstPrompt = [{ role: "user", content: "First" }];
    expect(requests.map(({ body }) => body)).toEqual([
      expect.objectContaining({ model: MODEL, messages: firstPrompt }),
      expect.objectContaining({
        model: "another/model",
        messages: firstPrompt,
      }),
      expect.objectContaining({
        model: "another/model",
        messages: [{ role: "user", content: "Second" }],
      }),
    ]);
  } finally {
    await server.stop(true);
  }
});

test.each([
  {
    mode: "provider defaults",
    flags: [],
    temperature: 0,
    maxTokens: 73,
    retries: 2,
    fallback: { temperature: 0.9, maxTokens: 100, retries: "SDK default" },
  },
  {
    mode: "CLI overrides",
    flags: [
      "--temperature",
      "0.3",
      "--maxOutputTokens",
      "19",
      "--retries",
      "0",
    ],
    temperature: 0.3,
    maxTokens: 19,
    retries: 0,
    fallback: { temperature: 0.3, maxTokens: 19, retries: 0 },
  },
])(
  "chat switches generation settings with $mode",
  async ({ flags, temperature, maxTokens, retries, fallback }) => {
    const { server, requests } = serveModel("/v1/chat/completions", () => {
      const chunk = {
        ...COMPLETION,
        choices: [
          { index: 0, delta: { content: "Answer" }, finish_reason: "stop" },
        ],
      };
      return new Response(
        `data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`,
        {
          headers: { "content-type": "text/event-stream" },
        },
      );
    });
    try {
      const baseURL = new URL("/v1", server.url).href;
      const result = await runCli(
        ["--chat", "-m", `lmstudio/${MODEL}`, ...flags],
        { LM_STUDIO_BASE_URL: baseURL },
        {
          config: {
            temperature: 0.9,
            maxOutputTokens: 100,
            generation: { frequencyPenalty: 0.2, seed: 10 },
            customProviders: { edge: { baseURL }, plain: { baseURL } },
            aliases: { next: "edge/second" },
            providers: {
              lmstudio: {
                temperature: 0.6,
                maxOutputTokens: 42,
                generation: { seed: 25, presencePenalty: 0.8 },
              },
              edge: {
                temperature: 0,
                maxOutputTokens: 73,
                generation: {
                  topP: 0.4,
                  topK: 12,
                  stopSequences: ["end"],
                  seed: 40,
                  maxRetries: 2,
                  timeout: { totalMs: 2000 },
                  providerOptions: { edge: { user: "destination" } },
                },
              },
            },
          },
          stdin:
            "/model next\n/settings\nFirst\n/model edge/third\n/settings\nSecond\n/model plain/fourth\n/settings\nThird\n/bye\n",
        },
      );
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe("Answer\nAnswer\nAnswer\n");
      for (const model of ["edge/second", "edge/third"]) {
        const settings = result.stderr
          .split(`model: ${model}\n`)[1]
          ?.split("Model: ")[0];
        expect(settings).toContain(
          `temperature: ${temperature}\nmaxOutputTokens: ${maxTokens}\nmaxRetries: ${retries}\n`,
        );
        expect(settings?.trim().split("\n")).toEqual(
          expect.arrayContaining([
            "topP: 0.4",
            "topK: 12",
            "frequencyPenalty: 0.2",
            'stopSequences: ["end"]',
            "seed: 40",
            'timeout: {"totalMs":2000}',
            "provider options: edge",
          ]),
        );
        expect(settings).not.toContain("presencePenalty");
      }
      const fallbackSettings = result.stderr.split("model: plain/fourth\n")[1];
      expect(fallbackSettings).toContain(
        `temperature: ${fallback.temperature}\nmaxOutputTokens: ${fallback.maxTokens}\nmaxRetries: ${fallback.retries}\n`,
      );
      expect(fallbackSettings).toContain("seed: 10");
      expect(fallbackSettings).not.toMatch(/topP:|provider options:/);

      expect(requests.map(({ body }) => body)).toEqual([
        ...["second", "third"].map((model) =>
          expect.objectContaining({
            model,
            temperature,
            max_tokens: maxTokens,
            top_p: 0.4,
            frequency_penalty: 0.2,
            stop: ["end"],
            seed: 40,
            user: "destination",
          }),
        ),
        expect.objectContaining({
          model: "fourth",
          temperature: fallback.temperature,
          max_tokens: fallback.maxTokens,
          frequency_penalty: 0.2,
          seed: 10,
        }),
      ]);
      expect(requests[2]?.body).not.toHaveProperty("top_p");
      expect(requests[2]?.body).not.toHaveProperty("user");
      for (const { body } of requests) {
        expect(body).not.toHaveProperty("presence_penalty");
      }
    } finally {
      await server.stop(true);
    }
  },
);

test("redirected Markdown renders a split fence once without terminal controls", async () => {
  const { server } = serveModel("/v1/chat/completions", () => {
    const chunks = ["``", "`sh\necho '**literal**'\n", "```"].map(
      (content, index) => ({
        ...COMPLETION,
        choices: [
          {
            index: 0,
            delta: { content },
            finish_reason: index === 2 ? "stop" : null,
          },
        ],
      }),
    );
    return new Response(
      `${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`,
      { headers: { "content-type": "text/event-stream" } },
    );
  });
  try {
    const result = await runCli(
      ["-m", `lmstudio/${MODEL}`, "--markdown", "Show a shell example"],
      { LM_STUDIO_BASE_URL: new URL("/v1", server.url).href },
    );
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    expect(result.stdout.match(/echo/g)).toHaveLength(1);
    expect(result.stdout).toContain("echo '**literal**'");
    expect(result.stdout).not.toContain("\x1b");
  } finally {
    await server.stop(true);
  }
});

test("TTY chat preserves multiline paste and renders Markdown at narrow widths", async () => {
  const markdown = [
    "# Example",
    "",
    "```sh",
    "echo literal ".repeat(12),
    "```",
  ].join("\n");
  const { server, requests } = serveModel("/v1/chat/completions", () => {
    const chunk = {
      ...COMPLETION,
      choices: [
        { index: 0, delta: { content: markdown }, finish_reason: "stop" },
      ],
    };
    return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
      headers: { "content-type": "text/event-stream" },
    });
  }, ["catalog/suggested"]);

  const configDir = await mkdtemp(join(tmpdir(), "ai-pipe-tty-"));
  let output = "";
  const decoder = new TextDecoder();
  const terminal = new Bun.Terminal({
    cols: 56,
    rows: 22,
    data(_, chunk) {
      output += decoder.decode(chunk, { stream: true });
    },
  });
  const proc = Bun.spawn(
    [process.execPath, CLI, "--chat", "--stats", "-m", `lmstudio/${MODEL}`],
    {
      cwd: configDir,
      env: {
        HOME: configDir,
        TERM: "xterm-256color",
        LM_STUDIO_BASE_URL: new URL("/v1", server.url).href,
      },
      terminal,
    },
  );
  async function waitFor(text: string) {
    const deadline = performance.now() + 3_000;
    while (!Bun.stripANSI(output).includes(text)) {
      if (performance.now() >= deadline || proc.exitCode !== null) {
        throw new Error(
          `Expected terminal output "${text}": ${Bun.stripANSI(output)}`,
        );
      }
      await Bun.sleep(15);
    }
  }
  try {
    await waitFor("/help");
    terminal.write("/model ");
    terminal.write("\t");
    await waitFor("lmstudio/catalog/suggested");
    terminal.write("\r");
    await waitFor("/model lmstudio/catalog/suggested");
    terminal.write("\r");
    await waitFor("lmstudio/catalog/suggested  ·  /help");
    terminal.write("\x1b[200~first line\nsecond line\x1b[201~\r");
    await waitFor("to first text");
    expect(Bun.stripANSI(output)).toContain("Example");
    expect(Bun.stripANSI(output)).not.toContain("# Example");
    expect(Bun.stripANSI(output)).toContain("echo literal");
    expect(requests[0]?.body).toMatchObject({
      model: "catalog/suggested",
      messages: [{ role: "user", content: "first line\nsecond line" }],
    });
    terminal.write("/bye\r");
    expect(await proc.exited).toBe(0);
  } finally {
    if (proc.exitCode === null) proc.kill();
    await proc.exited;
    terminal.close();
    await server.stop(true);
    await rm(configDir, { recursive: true, force: true });
  }
}, 10_000);

test("generation settings reach the SDK and CLI retries override config", async () => {
  const { server, requests } = serveModel("/v1/chat/completions", () =>
    requests.length % 2 === 1
      ? Response.json(
          { error: { message: "Try again" } },
          {
            status: 429,
            headers: { "retry-after-ms": "1" },
          },
        )
      : chatCompletion(),
  );
  try {
    const env = { LM_STUDIO_BASE_URL: new URL("/v1", server.url).href };
    const config = {
      generation: {
        topP: 0.8,
        maxRetries: 1,
        providerOptions: { lmstudio: { user: "global" } },
      },
      providers: {
        lmstudio: {
          generation: {
            seed: 42,
            providerOptions: { lmstudio: { user: "provider" } },
          },
        },
      },
    };
    const args = ["-m", `lmstudio/${MODEL}`, "--no-stream", "Hello"];
    const success = await runCli(args, env, { config });
    expect(success).toEqual({
      stdout: "A local answer\n",
      stderr: "",
      exitCode: 0,
    });
    expect(requests).toHaveLength(2);
    expect(requests[1]?.body).toMatchObject({
      top_p: 0.8,
      seed: 42,
      user: "provider",
    });

    const failure = await runCli(["--retries", "0", ...args], env, { config });
    expect(failure.exitCode).toBe(1);
    expect(failure.stdout).toBe("");
    expect(failure.stderr).toContain("Rate limited");
    expect(requests).toHaveLength(3);
  } finally {
    await server.stop(true);
  }
});

test("an agent executes only its authorized MCP tool and prints the final answer", async () => {
  const testHome = await mkdtemp(join(tmpdir(), "ai-pipe-agent-"));
  const mcpPath = join(testHome, "server.ts");
  const configPath = join(testHome, "mcp.json");
  const lookup = { name: "lookup", inputSchema: { type: "object" } };
  const { server, requests } = serveModel("/v1/chat/completions", () =>
    requests.length === 2
      ? chatCompletion("The limit is 10 MB.")
      : Response.json({
          ...COMPLETION,
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                content: "I will check.",
                tool_calls: [
                  {
                    id: "lookup-1",
                    type: "function",
                    function: { name: "docs__lookup", arguments: "{}" },
                  },
                ],
              },
              finish_reason: "tool_calls",
            },
          ],
          usage: { prompt_tokens: 7, completion_tokens: 2, total_tokens: 9 },
        }),
  );
  try {
    await Bun.write(
      mcpPath,
      `
      for await (const line of console) {
        const { id, method, params } = JSON.parse(line);
        if (id === undefined) continue;
        const result = {
          initialize: {
            protocolVersion: "2024-11-05",
            capabilities: { tools: {} },
            serverInfo: { name: "fixture", version: "1.0.0" },
          },
          "tools/list": {
            tools: [${JSON.stringify(lookup)}, { ...${JSON.stringify(lookup)}, name: "private__lookup" }],
          },
          "tools/call": {
            content: [{ type: "text", text: params?.name === "lookup" ? "10 MB" : "Unexpected tool" }],
          },
        }[method];
        console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
      }
    `,
    );
    await Bun.write(
      configPath,
      JSON.stringify({
        servers: { docs: { command: process.execPath, args: [mcpPath] } },
      }),
    );
    const result = await runCli(
      [
        "-m",
        `lmstudio/${MODEL}`,
        "--json",
        "--agent",
        "--mcp",
        configPath,
        "--agent-tools",
        "docs__lookup",
        "--agent-steps",
        "2",
        "Find the upload limit",
      ],
      { LM_STUDIO_BASE_URL: new URL("/v1", server.url).href },
      { testHome },
    );
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      text: "The limit is 10 MB.",
      usage: { inputTokens: 17, outputTokens: 5, totalTokens: 22 },
    });
    expect(requests).toHaveLength(2);
    expect(requests[0]?.body).toMatchObject({
      tools: [{ function: { name: "docs__lookup" } }],
    });
    expect(requests[1]?.body).toMatchObject({
      messages: expect.arrayContaining([
        expect.objectContaining({
          role: "tool",
          content: expect.stringContaining("10 MB"),
        }),
      ]),
    });
    const mcpServer = { command: process.execPath, args: [mcpPath] };
    await Bun.write(
      configPath,
      JSON.stringify({
        servers: { docs: mcpServer, docs__private: mcpServer },
      }),
    );
    const ambiguous = await runCli(
      [
        "-m",
        `lmstudio/${MODEL}`,
        "--agent",
        "--mcp",
        configPath,
        "--agent-tools",
        "docs__private__lookup",
        "Find the upload limit",
      ],
      { LM_STUDIO_BASE_URL: new URL("/v1", server.url).href },
      { testHome },
    );
    expect(ambiguous.exitCode).toBe(1);
    expect(ambiguous.stdout).toBe("");
    expect(ambiguous.stderr).toContain(
      'Ambiguous MCP tool name "docs__private__lookup"',
    );
    expect(requests).toHaveLength(2);
  } finally {
    await server.stop(true);
    await rm(testHome, { recursive: true, force: true });
  }
});

test("an agent requires explicit tool execution authorization", async () => {
  const result = await runCli(["--agent", "--mcp", "unused.json", "Hello"]);
  expect(result.exitCode).toBe(1);
  expect(result.stdout).toBe("");
  expect(result.stderr).toContain("--agent-tools allowlist");
});

test("prompt mode sends attached images in the request body and keys cache by image", async () => {
  const testHome = await mkdtemp(join(tmpdir(), "ai-pipe-image-"));
  const firstBytes = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3];
  const secondBytes = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 4, 5, 6];
  const firstImage = join(testHome, "first.png");
  const secondImage = join(testHome, "second.png");
  await Bun.write(firstImage, new Uint8Array(firstBytes));
  await Bun.write(secondImage, new Uint8Array(secondBytes));
  let count = 0;
  const { server, requests } = serveModel("/v1/chat/completions", () =>
    chatCompletion(`Image answer ${++count}`),
  );
  const env = { LM_STUDIO_BASE_URL: new URL("/v1", server.url).href };
  const baseArgs = ["-m", `lmstudio/${MODEL}`, "--no-stream", "Describe"];
  try {
    expect(
      await runCli([...baseArgs, "-i", firstImage], env, { testHome }),
    ).toEqual({
      stdout: "Image answer 1\n",
      stderr: "",
      exitCode: 0,
    });
    expect(
      await runCli([...baseArgs, "-i", secondImage], env, { testHome }),
    ).toEqual({
      stdout: "Image answer 2\n",
      stderr: "",
      exitCode: 0,
    });
    expect(
      await runCli([...baseArgs, "-i", firstImage], env, { testHome }),
    ).toEqual({
      stdout: "Image answer 1\n",
      stderr: "",
      exitCode: 0,
    });

    expect(requests).toHaveLength(2);
    expect(requests[0]?.body).toMatchObject({
      model: MODEL,
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "Describe" },
            {
              type: "image_url",
              image_url: {
                url: `data:image/png;base64,${Buffer.from(firstBytes).toString("base64")}`,
              },
            },
          ],
        },
      ],
    });
    expect(requests[1]?.body).toMatchObject({
      model: MODEL,
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "Describe" },
            {
              type: "image_url",
              image_url: {
                url: `data:image/png;base64,${Buffer.from(secondBytes).toString("base64")}`,
              },
            },
          ],
        },
      ],
    });
  } finally {
    await server.stop(true);
    await rm(testHome, { recursive: true, force: true });
  }
});

test("session mode sends attached images and persists multimodal history", async () => {
  const testHome = await mkdtemp(join(tmpdir(), "ai-pipe-image-session-"));
  const bytes = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 7, 8, 9];
  const image = join(testHome, "session.png");
  await Bun.write(image, new Uint8Array(bytes));
  let count = 0;
  const { server, requests } = serveModel("/v1/chat/completions", () =>
    chatCompletion(`Session answer ${++count}`),
  );
  const env = { LM_STUDIO_BASE_URL: new URL("/v1", server.url).href };
  const imageUrl = `data:image/png;base64,${Buffer.from(bytes).toString("base64")}`;
  try {
    expect(
      await runCli(
        [
          "-m",
          `lmstudio/${MODEL}`,
          "--no-stream",
          "-C",
          "vision",
          "-i",
          image,
          "Describe this",
        ],
        env,
        { testHome },
      ),
    ).toEqual({
      stdout: "Session answer 1\n",
      stderr: "",
      exitCode: 0,
    });
    expect(
      await runCli(
        ["-m", `lmstudio/${MODEL}`, "--no-stream", "-C", "vision", "Follow up"],
        env,
        { testHome },
      ),
    ).toEqual({
      stdout: "Session answer 2\n",
      stderr: "",
      exitCode: 0,
    });

    expect(requests).toHaveLength(2);
    expect(requests[0]?.body).toMatchObject({
      model: MODEL,
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "Describe this" },
            { type: "image_url", image_url: { url: imageUrl } },
          ],
        },
      ],
    });
    expect(requests[1]?.body).toMatchObject({
      model: MODEL,
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "Describe this" },
            { type: "image_url", image_url: { url: imageUrl } },
          ],
        },
        { role: "assistant", content: "Session answer 1" },
        { role: "user", content: "Follow up" },
      ],
    });
  } finally {
    await server.stop(true);
    await rm(testHome, { recursive: true, force: true });
  }
});

test("image attachments are rejected with --chat, --chain, and --diff", async () => {
  const testHome = await mkdtemp(join(tmpdir(), "ai-pipe-image-modes-"));
  const image = join(testHome, "sample.png");
  await Bun.write(image, new Uint8Array([0x89, 0x50, 0x4e, 0x47]));
  try {
    for (const [modeArgs, modeName] of [
      [["--chat"], "--chat"],
      [["--chain", "chain.json"], "--chain"],
      [["--diff", "before.txt"], "--diff"],
    ] as const) {
      const result = await runCli(
        ["-m", `lmstudio/${MODEL}`, "-i", image, ...modeArgs, "Hello"],
        {},
        { testHome },
      );
      expect(result.exitCode).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain(
        `${modeName} does not support --image (-i)`,
      );
    }
  } finally {
    await rm(testHome, { recursive: true, force: true });
  }
});

test("--tools sends AI SDK v6 inputSchema parameters and surfaces toolCalls in --json", async () => {
  const testHome = await mkdtemp(join(tmpdir(), "ai-pipe-tools-"));
  const toolsPath = join(testHome, "tools.json");
  const parameters = {
    type: "object",
    properties: { location: { type: "string" } },
    required: ["location"],
  };
  await Bun.write(
    toolsPath,
    JSON.stringify({
      tools: [
        {
          name: "getWeather",
          description: "Get the weather for a location",
          parameters,
        },
      ],
    }),
  );
  const { server, requests } = serveModel("/v1/chat/completions", () =>
    Response.json({
      ...COMPLETION,
      object: "chat.completion",
      choices: [
        {
          index: 0,
          message: {
            role: "assistant",
            content: "",
            tool_calls: [
              {
                id: "call_1",
                type: "function",
                function: {
                  name: "getWeather",
                  arguments: JSON.stringify({ location: "Berlin" }),
                },
              },
            ],
          },
          finish_reason: "tool_calls",
        },
      ],
      usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 },
    }),
  );
  const env = { LM_STUDIO_BASE_URL: new URL("/v1/", server.url).href };
  const args = [
    "-m",
    `lmstudio/${MODEL}`,
    "--json",
    "--tools",
    toolsPath,
    "What is the weather in Berlin?",
  ];
  try {
    // Tools disable caching, so both identical runs call the provider and keep
    // toolCalls instead of loading a stale text-only cache entry.
    for (let run = 0; run < 2; run++) {
      const result = await runCli(args, env, { testHome });
      expect(result.stderr).toBe("");
      expect(result.exitCode).toBe(0);
      expect(JSON.parse(result.stdout)).toMatchObject({
        model: `lmstudio/${MODEL}`,
        finishReason: "tool-calls",
        toolCalls: [
          expect.objectContaining({
            toolCallId: "call_1",
            toolName: "getWeather",
            input: { location: "Berlin" },
          }),
        ],
      });
    }
    expect(requests).toHaveLength(2);
    for (const request of requests) {
      expect(request.body).toMatchObject({
        tools: [
          {
            type: "function",
            function: {
              name: "getWeather",
              description: "Get the weather for a location",
              parameters,
            },
          },
        ],
      });
    }
  } finally {
    await server.stop(true);
    await rm(testHome, { recursive: true, force: true });
  }
});

test("--tools fails loudly when the config file is missing or invalid", async () => {
  const testHome = await mkdtemp(join(tmpdir(), "ai-pipe-tools-invalid-"));
  const { server } = serveModel("/v1/chat/completions", () => chatCompletion());
  const env = { LM_STUDIO_BASE_URL: new URL("/v1/", server.url).href };
  try {
    const missing = await runCli(
      [
        "-m",
        `lmstudio/${MODEL}`,
        "--tools",
        join(testHome, "missing.json"),
        "Hello",
      ],
      env,
      { testHome },
    );
    expect(missing.exitCode).toBe(1);
    expect(missing.stdout).toBe("");
    expect(missing.stderr).toContain("Error: Tools config file not found");

    const invalidPath = join(testHome, "invalid.json");
    await Bun.write(invalidPath, "not valid json");
    const invalid = await runCli(
      ["-m", `lmstudio/${MODEL}`, "--tools", invalidPath, "Hello"],
      env,
      { testHome },
    );
    expect(invalid.exitCode).toBe(1);
    expect(invalid.stdout).toBe("");
    expect(invalid.stderr).toContain("Error: Invalid JSON in tools config");

    const badSchemaPath = join(testHome, "bad-schema.json");
    await Bun.write(
      badSchemaPath,
      JSON.stringify({ tools: [{ name: "broken" }] }),
    );
    const badSchema = await runCli(
      ["-m", `lmstudio/${MODEL}`, "--tools", badSchemaPath, "Hello"],
      env,
      { testHome },
    );
    expect(badSchema.exitCode).toBe(1);
    expect(badSchema.stdout).toBe("");
    expect(badSchema.stderr).toContain("Error: Invalid tools config");
  } finally {
    await server.stop(true);
    await rm(testHome, { recursive: true, force: true });
  }
});
