import { describe, expect, test } from "bun:test";
import { buildJsonOutput } from "../execute.ts";

describe("buildJsonOutput --raw", () => {
  const sampleResult = {
    text: "OK",
    usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 },
    finishReason: "stop",
    reasoningText: "Simple greeting.",
    providerMetadata: { bifrost: { note: "test" } },
    response: {
      id: "msg_123",
      modelId: "claude-sonnet-5",
      headers: { "x-request-id": "req_abc" },
      body: { id: "msg_123", extra_fields: { latency: 42 } },
    },
  };

  test("omits raw response block by default", () => {
    const out = buildJsonOutput(sampleResult, {
      modelString: "bifrost/ghostcli/claude-sonnet-5",
    });
    expect(out.text).toBe("OK");
    expect(out.reasoning).toBe("Simple greeting.");
    expect(out.response).toBeUndefined();
  });

  test("includes raw response id, modelId, headers, and body when raw=true", () => {
    const out = buildJsonOutput(sampleResult, {
      modelString: "bifrost/ghostcli/claude-sonnet-5",
      raw: true,
    });
    expect(out.response).toEqual({
      id: "msg_123",
      modelId: "claude-sonnet-5",
      headers: { "x-request-id": "req_abc" },
      body: { id: "msg_123", extra_fields: { latency: 42 } },
    });
  });
});
