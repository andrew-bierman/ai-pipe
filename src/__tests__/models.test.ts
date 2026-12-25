import { expect, spyOn, test } from "bun:test";
import { APPLE_MODEL_ID, hasAppleFm } from "../apple.ts";
import { detectLocalModels, GEMMA4_PRESETS, listModels } from "../models.ts";

test("maps Gemma 4 presets to published Ollama tags", () => {
  expect(GEMMA4_PRESETS).toEqual({
    "gemma4-e2b": "ollama/gemma4:e2b",
    "gemma4-e4b": "ollama/gemma4:e4b",
    "gemma4-12b": "ollama/gemma4:12b",
    "gemma4-26b-moe": "ollama/gemma4:26b",
    "gemma4-31b": "ollama/gemma4:31b",
  });
});

test("discovers native Ollama and compatible models with per-provider settings", async () => {
  const ollamaHost = process.env.OLLAMA_HOST;
  const localBaseURL = process.env.AI_PIPE_LOCAL_BASE_URL;
  const lmStudioBaseURL = process.env.LM_STUDIO_BASE_URL;
  const lmStudioApiKey = process.env.LM_STUDIO_API_KEY;
  const requested: Array<[string, string | null]> = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const path = new URL(request.url).pathname;
      requested.push([path, request.headers.get("authorization")]);
      if (path === "/api/tags") {
        return Response.json({ models: [{ name: "gemma:local" }] });
      }
      if (path === "/v1/models") {
        return Response.json({
          data: [
            { id: "owner/model" },
            { id: "another" },
            { id: "owner/model" },
          ],
        });
      }
      return new Response(null, { status: 404 });
    },
  });

  try {
    delete process.env.OLLAMA_HOST;
    delete process.env.AI_PIPE_LOCAL_BASE_URL;
    delete process.env.LM_STUDIO_API_KEY;
    process.env.LM_STUDIO_BASE_URL = new URL("v1/", server.url).href;
    const config = {
      apiKeys: { ollama: server.url.host, lmstudio: "local-token" },
      customProviders: {
        "lab-server": { baseURL: new URL("v1", server.url).href },
      },
    };
    expect(await listModels("ollama", config)).toEqual(["ollama/gemma:local"]);
    expect(await listModels("lmstudio", config)).toEqual([
      "lmstudio/another",
      "lmstudio/owner/model",
    ]);
    expect(await listModels("lab-server", config)).toEqual([
      "lab-server/another",
      "lab-server/owner/model",
    ]);
    expect(requested).toEqual([
      ["/api/tags", null],
      ["/v1/models", "Bearer local-token"],
      ["/v1/models", null],
    ]);
    const expectedLocal = [
      "lab-server/another",
      "lab-server/owner/model",
      "lmstudio/another",
      "lmstudio/owner/model",
      "ollama/gemma:local",
    ];
    if (hasAppleFm()) expectedLocal.unshift(`apple/${APPLE_MODEL_ID}`);
    expect(
      await detectLocalModels({
        ...config,
        customProviders: {
          ...config.customProviders,
          unreachable: { baseURL: new URL("missing", server.url).href },
        },
      }),
    ).toEqual(expectedLocal);
  } finally {
    if (localBaseURL === undefined) delete process.env.AI_PIPE_LOCAL_BASE_URL;
    else process.env.AI_PIPE_LOCAL_BASE_URL = localBaseURL;
    if (ollamaHost === undefined) delete process.env.OLLAMA_HOST;
    else process.env.OLLAMA_HOST = ollamaHost;
    if (lmStudioBaseURL === undefined) delete process.env.LM_STUDIO_BASE_URL;
    else process.env.LM_STUDIO_BASE_URL = lmStudioBaseURL;
    if (lmStudioApiKey === undefined) delete process.env.LM_STUDIO_API_KEY;
    else process.env.LM_STUDIO_API_KEY = lmStudioApiKey;
    await server.stop(true);
  }
});

test("OpenAI discovery uses the live endpoint and configured credentials", async () => {
  const { OPENAI_BASE_URL, OPENAI_API_KEY } = process.env;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      if (
        new URL(request.url).pathname !== "/v1/models" ||
        request.headers.get("authorization") !== "Bearer catalog-test-key"
      )
        return new Response(null, { status: 401 });
      return Response.json({ data: [{ id: "new-model" }] });
    },
  });
  try {
    process.env.OPENAI_BASE_URL = new URL("v1/", server.url).href;
    delete process.env.OPENAI_API_KEY;
    expect(
      await listModels("openai", { apiKeys: { openai: "catalog-test-key" } }),
    ).toEqual(["openai/new-model"]);
    // A blank variable must not hide the configured key.
    process.env.OPENAI_API_KEY = "  ";
    expect(
      await listModels("openai", { apiKeys: { openai: "catalog-test-key" } }),
    ).toEqual(["openai/new-model"]);
  } finally {
    if (OPENAI_BASE_URL === undefined) delete process.env.OPENAI_BASE_URL;
    else process.env.OPENAI_BASE_URL = OPENAI_BASE_URL;
    if (OPENAI_API_KEY === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = OPENAI_API_KEY;
    await server.stop(true);
  }
});

test.each([
  [
    "malformed JSON",
    () => new Response("nope"),
    /^Could not fetch models from lab: .*JSON/,
  ],
  [
    "an unexpected shape",
    () => Response.json([{ id: "x" }]),
    'Provider "lab" returned an invalid model list.',
  ],
  [
    "no reply",
    () => new Promise<Response>(() => {}),
    "Could not fetch models from lab: request timed out",
  ],
])("model discovery reports %s", async (problem, reply, message) => {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: reply });
  const realTimeout = AbortSignal.timeout;
  const timeout = spyOn(AbortSignal, "timeout").mockImplementation(() =>
    realTimeout.call(AbortSignal, problem === "no reply" ? 50 : 5_000),
  );
  try {
    await expect(
      listModels("lab", {
        customProviders: { lab: { baseURL: server.url.href } },
      }),
    ).rejects.toThrow(message);
    expect(timeout).toHaveBeenCalledWith(5_000);
  } finally {
    timeout.mockRestore();
    await server.stop(true);
  }
});
