import { describe, expect, mock, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AfterResponseContext,
  type BeforeRequestContext,
  type Plugin,
  PluginConfigSchema,
  PluginManager,
} from "../plugins.ts";

// ── PluginConfigSchema ─────────────────────────────────────────────

describe("PluginConfigSchema", () => {
  test("validates correct config", () => {
    const config = [
      { path: "./my-plugin.ts", enabled: true },
      { path: "./other-plugin.js", enabled: false, options: { key: "value" } },
    ];
    const result = PluginConfigSchema.safeParse(config);
    expect(result.success).toBe(true);
  });

  test("defaults enabled to true when omitted", () => {
    const config = [{ path: "./my-plugin.ts" }];
    const result = PluginConfigSchema.safeParse(config);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data[0]?.enabled).toBe(true);
    }
  });

  test("rejects invalid config (missing path)", () => {
    const config = [{ enabled: true }];
    const result = PluginConfigSchema.safeParse(config);
    expect(result.success).toBe(false);
  });

  test("rejects non-array config", () => {
    const config = { path: "./my-plugin.ts", enabled: true };
    const result = PluginConfigSchema.safeParse(config);
    expect(result.success).toBe(false);
  });

  test("validates empty array", () => {
    const result = PluginConfigSchema.safeParse([]);
    expect(result.success).toBe(true);
  });
});

// ── PluginManager ──────────────────────────────────────────────────

describe("PluginManager", () => {
  test("starts with no loaded plugins", () => {
    const manager = new PluginManager();
    expect(manager.getLoadedPlugins()).toEqual([]);
  });

  test("addPlugin adds a plugin", () => {
    const manager = new PluginManager();
    manager.addPlugin({ name: "test-plugin" });
    expect(manager.getLoadedPlugins()).toEqual(["test-plugin"]);
  });

  test("getLoadedPlugins returns names with version", () => {
    const manager = new PluginManager();
    manager.addPlugin({ name: "alpha", version: "1.0.0" });
    manager.addPlugin({ name: "beta" });
    manager.addPlugin({ name: "gamma", version: "2.3.1" });
    expect(manager.getLoadedPlugins()).toEqual([
      "alpha v1.0.0",
      "beta",
      "gamma v2.3.1",
    ]);
  });

  test("plugin without hooks is valid (name-only plugin)", () => {
    const manager = new PluginManager();
    const plugin: Plugin = { name: "noop-plugin" };
    manager.addPlugin(plugin);
    expect(manager.getLoadedPlugins()).toEqual(["noop-plugin"]);
  });
});

// ── PluginManager.beforeRequest ────────────────────────────────────

describe("PluginManager.beforeRequest", () => {
  test("returns original prompt when no plugins have beforeRequest", async () => {
    const manager = new PluginManager();
    manager.addPlugin({ name: "noop" });
    const result = await manager.beforeRequest({
      prompt: "hello",
      model: "openai/gpt-4o",
    });
    expect(result).toBe("hello");
  });

  test("transforms prompt with a single plugin", async () => {
    const manager = new PluginManager();
    manager.addPlugin({
      name: "prefix-plugin",
      beforeRequest: ({ prompt }) => `[PREFIX] ${prompt}`,
    });
    const result = await manager.beforeRequest({
      prompt: "hello",
      model: "openai/gpt-4o",
    });
    expect(result).toBe("[PREFIX] hello");
  });

  test("chains multiple plugins in order", async () => {
    const manager = new PluginManager();
    manager.addPlugin({
      name: "first",
      beforeRequest: ({ prompt }) => `[1:${prompt}]`,
    });
    manager.addPlugin({
      name: "second",
      beforeRequest: ({ prompt }) => `[2:${prompt}]`,
    });
    const result = await manager.beforeRequest({
      prompt: "hello",
      model: "openai/gpt-4o",
    });
    expect(result).toBe("[2:[1:hello]]");
  });

  test("passes model and system in context", async () => {
    const manager = new PluginManager();
    let capturedContext: BeforeRequestContext | undefined;
    manager.addPlugin({
      name: "spy",
      beforeRequest: (ctx) => {
        capturedContext = ctx;
        return ctx.prompt;
      },
    });
    await manager.beforeRequest({
      prompt: "test",
      model: "anthropic/claude-sonnet-4-5",
      system: "Be helpful",
    });
    expect(capturedContext?.model).toBe("anthropic/claude-sonnet-4-5");
    expect(capturedContext?.system).toBe("Be helpful");
  });

  test("supports async beforeRequest hooks", async () => {
    const manager = new PluginManager();
    manager.addPlugin({
      name: "async-plugin",
      beforeRequest: async ({ prompt }) => {
        await new Promise((resolve) => setTimeout(resolve, 1));
        return `async:${prompt}`;
      },
    });
    const result = await manager.beforeRequest({
      prompt: "hello",
      model: "openai/gpt-4o",
    });
    expect(result).toBe("async:hello");
  });
});

// ── PluginManager.afterResponse ────────────────────────────────────

describe("PluginManager.afterResponse", () => {
  test("returns original text when no plugins have afterResponse", async () => {
    const manager = new PluginManager();
    manager.addPlugin({ name: "noop" });
    const result = await manager.afterResponse({
      text: "world",
      model: "openai/gpt-4o",
    });
    expect(result).toBe("world");
  });

  test("transforms text with a single plugin", async () => {
    const manager = new PluginManager();
    manager.addPlugin({
      name: "upper",
      afterResponse: ({ text }) => text.toUpperCase(),
    });
    const result = await manager.afterResponse({
      text: "hello world",
      model: "openai/gpt-4o",
    });
    expect(result).toBe("HELLO WORLD");
  });

  test("chains multiple plugins in order", async () => {
    const manager = new PluginManager();
    manager.addPlugin({
      name: "wrap",
      afterResponse: ({ text }) => `<${text}>`,
    });
    manager.addPlugin({
      name: "upper",
      afterResponse: ({ text }) => text.toUpperCase(),
    });
    const result = await manager.afterResponse({
      text: "hello",
      model: "openai/gpt-4o",
    });
    expect(result).toBe("<HELLO>");
  });

  test("passes model and usage in context", async () => {
    const manager = new PluginManager();
    let capturedContext: AfterResponseContext | undefined;
    manager.addPlugin({
      name: "spy",
      afterResponse: (ctx) => {
        capturedContext = ctx;
        return ctx.text;
      },
    });
    await manager.afterResponse({
      text: "test",
      model: "openai/gpt-4o",
      usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
    });
    expect(capturedContext?.model).toBe("openai/gpt-4o");
    expect(capturedContext?.usage?.inputTokens).toBe(10);
    expect(capturedContext?.usage?.outputTokens).toBe(5);
    expect(capturedContext?.usage?.totalTokens).toBe(15);
  });

  test("supports async afterResponse hooks", async () => {
    const manager = new PluginManager();
    manager.addPlugin({
      name: "async-plugin",
      afterResponse: async ({ text }) => {
        await new Promise((resolve) => setTimeout(resolve, 1));
        return `async:${text}`;
      },
    });
    const result = await manager.afterResponse({
      text: "hello",
      model: "openai/gpt-4o",
    });
    expect(result).toBe("async:hello");
  });
});

// ── PluginManager.cleanup ──────────────────────────────────────────

describe("PluginManager.cleanup", () => {
  test("calls cleanup on all plugins", async () => {
    const manager = new PluginManager();
    const cleanupFn1 = mock(() => {});
    const cleanupFn2 = mock(() => {});
    manager.addPlugin({ name: "a", cleanup: cleanupFn1 });
    manager.addPlugin({ name: "b", cleanup: cleanupFn2 });
    await manager.cleanup();
    expect(cleanupFn1).toHaveBeenCalledTimes(1);
    expect(cleanupFn2).toHaveBeenCalledTimes(1);
  });

  test("does not fail when plugins have no cleanup hook", async () => {
    const manager = new PluginManager();
    manager.addPlugin({ name: "noop" });
    await manager.cleanup(); // should not throw
  });

  test("supports async cleanup hooks", async () => {
    const manager = new PluginManager();
    let cleaned = false;
    manager.addPlugin({
      name: "async-cleanup",
      cleanup: async () => {
        await new Promise((resolve) => setTimeout(resolve, 1));
        cleaned = true;
      },
    });
    await manager.cleanup();
    expect(cleaned).toBe(true);
  });
});

// ── PluginManager.loadPlugins ──────────────────────────────────────

describe("PluginManager.loadPlugins", () => {
  test("throws when config file does not exist", async () => {
    const manager = new PluginManager();
    await expect(
      manager.loadPlugins("/nonexistent/plugins.json"),
    ).rejects.toThrow("Plugin config not found");
  });
});

describe("PluginManager.loadPlugins with files", () => {
  async function load(files: Record<string, string>) {
    const root = await mkdtemp(join(tmpdir(), "ai-pipe-plugin-load-"));
    const configPath = join(root, "plugins.json");
    const manager = new PluginManager();
    try {
      for (const [name, content] of Object.entries(files)) {
        await Bun.write(join(root, name), content);
      }
      const error = await manager.loadPlugins(configPath).then(
        () => undefined,
        (err: Error) => err,
      );
      return { manager, configPath, error };
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
  const CONFIG = '[{ "path": "./plugin.ts" }]';

  test("calls init on enabled plugins only", async () => {
    const plugin = (name: string) =>
      `let ready = "no"; export default { name: "${name}", init: async () => { ready = "yes"; }, beforeRequest: ({ prompt }) => prompt + " ${name}:" + ready };`;
    const { manager, error } = await load({
      "plugins.json":
        '[{ "path": "./on.ts" }, { "path": "./off.ts", "enabled": false }]',
      "on.ts": plugin("on"),
      "off.ts": plugin("off"),
    });
    expect(error).toBeUndefined();
    expect(await manager.beforeRequest({ prompt: "hi", model: "m" })).toBe(
      "hi on:yes",
    );
  });

  test("names the plugin when init throws", async () => {
    const { manager, error } = await load({
      "plugins.json": CONFIG,
      "plugin.ts":
        'export default { name: "db", init() { throw new Error("no socket"); } };',
    });
    expect(error?.message).toBe('Plugin "db" failed in init: no socket');
    expect(error?.cause).toEqual(new Error("no socket"));
    expect(manager.getLoadedPlugins()).toEqual([]);
  });

  test("rejects a hook that is not a function", async () => {
    const { error } = await load({
      "plugins.json": CONFIG,
      "plugin.ts": 'export default { name: "db", beforeRequest: "x" };',
    });
    expect(error?.message).toBe(
      'Plugin "db" beforeRequest must be a function.',
    );
  });

  test.each([
    ["invalid JSON", "{ nope", "Invalid JSON in plugin config"],
    ["a missing path", '[{ "enabled": true }]', "Invalid plugin config"],
    ["a non-array", "{}", "Invalid plugin config"],
  ])("reports %s on one line with the path", async (_label, config, prefix) => {
    const { configPath, error } = await load({ "plugins.json": config });
    expect(error?.message).toStartWith(`${prefix} ${configPath}: `);
    expect(error?.message).not.toContain("\n");
  });
});

describe("PluginManager hook results and failures", () => {
  const request = { prompt: "hello", model: "m" };
  const response = { text: "hello", model: "m" };

  test("a hook that returns nothing keeps the previous value", async () => {
    const manager = new PluginManager();
    manager.addPlugin({
      name: "upper",
      beforeRequest: ({ prompt }) => prompt.toUpperCase(),
      afterResponse: ({ text }) => text.toUpperCase(),
    });
    manager.addPlugin({
      name: "log",
      beforeRequest: () => {},
      afterResponse: async () => {},
    });
    manager.addPlugin({
      name: "null",
      beforeRequest: () => null,
      afterResponse: () => null,
    });
    expect(await manager.beforeRequest(request)).toBe("HELLO");
    expect(await manager.afterResponse(response)).toBe("HELLO");
  });

  test("an empty string is still a valid result", async () => {
    const manager = new PluginManager();
    manager.addPlugin({ name: "mute", afterResponse: () => "" });
    expect(await manager.afterResponse(response)).toBe("");
  });

  test("any other result names the plugin and hook", async () => {
    const manager = new PluginManager();
    manager.addPlugin({
      name: "bad",
      beforeRequest: () => 42,
      afterResponse: () => ({}),
    } as unknown as Plugin);
    await expect(manager.beforeRequest(request)).rejects.toThrow(
      'Plugin "bad" beforeRequest must return a string or nothing, not number.',
    );
    await expect(manager.afterResponse(response)).rejects.toThrow(
      'Plugin "bad" afterResponse must return a string or nothing, not object.',
    );
  });

  test("a throwing hook names the plugin and keeps the cause", async () => {
    const cause = new Error("boom");
    const fail = () => {
      throw cause;
    };
    const manager = new PluginManager();
    manager.addPlugin({
      name: "bad",
      beforeRequest: fail,
      afterResponse: fail,
    });
    for (const [hook, run] of [
      ["beforeRequest", () => manager.beforeRequest(request)],
      ["afterResponse", () => manager.afterResponse(response)],
    ] as const) {
      const error: Error = await run().then(
        () => expect.unreachable(),
        (err) => err,
      );
      expect(error.message).toBe(`Plugin "bad" failed in ${hook}: boom`);
      expect(error.cause).toBe(cause);
    }
  });

  test("a throwing cleanup warns and later plugins still clean up", async () => {
    const warn = spyOn(console, "error").mockImplementation(() => {});
    try {
      const manager = new PluginManager();
      const cleanup = mock(() => {});
      manager.addPlugin({
        name: "bad",
        cleanup: async () => {
          throw new Error("boom");
        },
      });
      manager.addPlugin({ name: "good", cleanup });
      await manager.cleanup();
      expect(cleanup).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls).toEqual([
        ['Warning: Plugin "bad" failed in cleanup: boom'],
      ]);
    } finally {
      warn.mockRestore();
    }
  });
});

// ── Integration: full lifecycle ────────────────────────────────────

describe("Plugin lifecycle", () => {
  test("full lifecycle: init -> beforeRequest -> afterResponse -> cleanup", async () => {
    const callOrder: string[] = [];
    const plugin: Plugin = {
      name: "lifecycle-plugin",
      version: "1.0.0",
      init: () => {
        callOrder.push("init");
      },
      beforeRequest: ({ prompt }) => {
        callOrder.push("beforeRequest");
        return `modified:${prompt}`;
      },
      afterResponse: ({ text }) => {
        callOrder.push("afterResponse");
        return `result:${text}`;
      },
      cleanup: () => {
        callOrder.push("cleanup");
      },
    };

    const manager = new PluginManager();
    // Simulate what loadPlugins does: call init, then add
    if (plugin.init) plugin.init();
    manager.addPlugin(plugin);

    const prompt = await manager.beforeRequest({
      prompt: "test",
      model: "openai/gpt-4o",
    });
    expect(prompt).toBe("modified:test");

    const text = await manager.afterResponse({
      text: "response",
      model: "openai/gpt-4o",
    });
    expect(text).toBe("result:response");

    await manager.cleanup();

    expect(callOrder).toEqual([
      "init",
      "beforeRequest",
      "afterResponse",
      "cleanup",
    ]);
    expect(manager.getLoadedPlugins()).toEqual(["lifecycle-plugin v1.0.0"]);
  });
});

// ── Plugin loading paths and hook context ─────────────────────────

describe("PluginManager options and hook detection", () => {
  test("passes per-plugin options and detects afterResponse hooks", async () => {
    const manager = new PluginManager();
    manager.addPlugin({ name: "noop" });
    expect(manager.hasAfterResponseHook()).toBe(false);

    let captured: AfterResponseContext | undefined;
    manager.addPlugin(
      {
        name: "spy",
        afterResponse: (ctx) => {
          captured = ctx;
          return ctx.text;
        },
      },
      { label: "from-add-plugin" },
    );
    expect(manager.hasAfterResponseHook()).toBe(true);

    await manager.afterResponse({
      text: "hello",
      model: "openai/gpt-4o",
      usage: { inputTokens: 10, outputTokens: 3, totalTokens: 13 },
    });
    expect(captured?.options).toEqual({ label: "from-add-plugin" });
    expect(captured?.usage?.totalTokens).toBe(13);
  });

  test("resolves relative plugin paths from the config file directory", async () => {
    const root = await mkdtemp(join(tmpdir(), "ai-pipe-plugin-paths-"));
    try {
      await mkdir(join(root, "configs"), { recursive: true });
      await Bun.write(
        join(root, "relative-plugin.ts"),
        'export default {\n  name: "relative-plugin",\n  beforeRequest: ({ prompt }) => "relative:" + prompt,\n};\n',
      );
      const configPath = join(root, "configs", "plugins.json");
      await Bun.write(
        configPath,
        JSON.stringify([{ path: "../relative-plugin.ts" }]),
      );

      const manager = new PluginManager();
      await manager.loadPlugins(configPath);
      expect(manager.getLoadedPlugins()).toEqual(["relative-plugin"]);
      expect(
        await manager.beforeRequest({
          prompt: "hello",
          model: "openai/gpt-4o",
        }),
      ).toBe("relative:hello");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

// ── CLI integration ────────────────────────────────────────────────

const CLI = join(import.meta.dir, "..", "index.ts");
const MODEL = "community/example-model";
const COMPLETION = {
  id: "chatcmpl-local",
  created: 1,
  model: MODEL,
};

async function runCli(
  args: string[],
  env: Record<string, string>,
  testHome: string,
) {
  const proc = Bun.spawn(
    [process.execPath, CLI, "--config", testHome, "--no-update-check", ...args],
    {
      cwd: testHome,
      env: {
        HOME: testHome,
        USERPROFILE: testHome,
        OPENAI_API_KEY: "cloud-key-must-stay-private",
        ...env,
      },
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
}

function serveChat(respond: () => Response) {
  const requests: unknown[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      if (
        request.method !== "POST" ||
        new URL(request.url).pathname !== "/v1/chat/completions"
      ) {
        return new Response("Unknown endpoint", { status: 404 });
      }
      requests.push(await request.json());
      return respond();
    },
  });
  return { server, requests };
}

function chatCompletion(content = "raw answer") {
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

test("buffers streaming output and passes plugin options to afterResponse", async () => {
  const testHome = await mkdtemp(join(tmpdir(), "ai-pipe-plugin-stream-"));
  const chunks = [
    { delta: { role: "assistant", content: "raw " }, finish_reason: null },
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
  const { server, requests } = serveChat(
    () =>
      new Response(
        `${events.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`,
        { headers: { "content-type": "text/event-stream" } },
      ),
  );
  try {
    await mkdir(join(testHome, "configs"), { recursive: true });
    await Bun.write(
      join(testHome, "stream-plugin.ts"),
      'export default {\n  name: "stream-plugin",\n  afterResponse: ({ text, options }) => "[" + (options?.label ?? "none") + "]" + text.toUpperCase(),\n};\n',
    );
    await Bun.write(
      join(testHome, "configs", "plugins.json"),
      JSON.stringify([
        { path: "../stream-plugin.ts", options: { label: "wrapped" } },
      ]),
    );
    const result = await runCli(
      ["-m", `lmstudio/${MODEL}`, "--plugins", "configs/plugins.json", "Hello"],
      { LM_STUDIO_BASE_URL: new URL("/v1", server.url).href },
      testHome,
    );
    expect(result).toEqual({
      stdout: "[wrapped]RAW STREAM\n",
      stderr: "",
      exitCode: 0,
    });
    expect(requests).toHaveLength(1);
  } finally {
    await server.stop(true);
    await rm(testHome, { recursive: true, force: true });
  }
}, 10_000);

test("applies options and usage from a cached afterResponse", async () => {
  const testHome = await mkdtemp(join(tmpdir(), "ai-pipe-plugin-cache-"));
  const { server, requests } = serveChat(() => chatCompletion("raw answer"));
  try {
    await Bun.write(
      join(testHome, "cache-plugin.ts"),
      'export default {\n  name: "cache-plugin",\n  afterResponse: ({ text, options, usage }) => (options?.marker ?? "none") + ":" + text.toUpperCase() + ":" + (usage?.totalTokens ?? "none"),\n};\n',
    );
    await Bun.write(
      join(testHome, "plugins.json"),
      JSON.stringify([{ path: "./cache-plugin.ts", options: { marker: "X" } }]),
    );
    const args = [
      "-m",
      `lmstudio/${MODEL}`,
      "--no-stream",
      "--plugins",
      "plugins.json",
      "Hello",
    ];
    const env = { LM_STUDIO_BASE_URL: new URL("/v1", server.url).href };
    expect(await runCli(args, env, testHome)).toEqual({
      stdout: "X:RAW ANSWER:13\n",
      stderr: "",
      exitCode: 0,
    });
    expect(await runCli(args, env, testHome)).toEqual({
      stdout: "X:RAW ANSWER:13\n",
      stderr: "",
      exitCode: 0,
    });
    expect(requests).toHaveLength(1);
  } finally {
    await server.stop(true);
    await rm(testHome, { recursive: true, force: true });
  }
}, 10_000);

test("fails loudly when an explicit --plugins file is missing", async () => {
  const testHome = await mkdtemp(join(tmpdir(), "ai-pipe-plugin-missing-"));
  const { server, requests } = serveChat(() => chatCompletion());
  try {
    const result = await runCli(
      ["-m", `lmstudio/${MODEL}`, "--plugins", "missing-plugins.json", "Hello"],
      { LM_STUDIO_BASE_URL: new URL("/v1", server.url).href },
      testHome,
    );
    expect(result.exitCode).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("Could not load plugins");
    expect(result.stderr).toContain("Plugin config not found");
    expect(requests).toHaveLength(0);
  } finally {
    await server.stop(true);
    await rm(testHome, { recursive: true, force: true });
  }
}, 10_000);
