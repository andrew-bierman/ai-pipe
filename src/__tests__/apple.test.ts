import { expect, test } from "bun:test";
import {
  appleResponseRequest,
  appleWarnings,
  createAppleModel,
  hasAppleFm,
} from "../apple.ts";
import { listModels } from "../models.ts";
import { resolveModel } from "../provider.ts";

test("pins Apple's on-device system model and keeps user text on stdin", () => {
  expect(
    appleResponseRequest({
      prompt: [
        { role: "system", content: "Keep replies short." },
        { role: "user", content: [{ type: "text", text: "--model pcc" }] },
      ],
    }),
  ).toEqual({
    args: [
      "respond",
      "--model",
      "system",
      "--no-stream",
      "--instructions",
      "Keep replies short.",
    ],
    input: "--model pcc",
  });
});

test("preserves prior chat turns as ordered text", () => {
  const { input, args } = appleResponseRequest({
    temperature: 0,
    prompt: [
      { role: "user", content: [{ type: "text", text: "Say a color." }] },
      { role: "assistant", content: [{ type: "text", text: "Red." }] },
      { role: "user", content: [{ type: "text", text: "Say another." }] },
    ],
  });
  expect(args).toContain("--greedy");
  expect(input).toBe(
    "user: Say a color.\n\nassistant: Red.\n\nuser: Say another.",
  );
});

test("rejects unsupported requests before running fm", () => {
  expect(() => createAppleModel("pcc")).toThrow(
    "supports only apple/on-device",
  );
  expect(() =>
    appleResponseRequest({ prompt: [], responseFormat: { type: "json" } }),
  ).toThrow("does not support JSON schemas");
});

test("warns about settings fm ignores instead of failing the request", () => {
  const prompt = [
    { role: "user" as const, content: [{ type: "text" as const, text: "Hi" }] },
  ];
  expect(appleResponseRequest({ prompt, maxOutputTokens: 1000 })).toEqual(
    appleResponseRequest({ prompt }),
  );
  expect(appleWarnings({ maxOutputTokens: 1000, temperature: 0.7 })).toEqual([
    { type: "unsupported", feature: "nonzero temperature" },
    { type: "unsupported", feature: "maxOutputTokens" },
  ]);
  expect(appleWarnings({ temperature: 0 })).toEqual([]);
});

test("warns about every sampling setting fm cannot honor", () => {
  expect(
    appleWarnings({
      topP: 0.9,
      topK: 40,
      presencePenalty: 0.1,
      frequencyPenalty: 0.2,
      seed: 0,
      stopSequences: ["END"],
    }).map((warning) => (warning as { feature: string }).feature),
  ).toEqual([
    "topP",
    "topK",
    "presencePenalty",
    "frequencyPenalty",
    "seed",
    "stopSequences",
  ]);
  expect(appleWarnings({ stopSequences: [] })).toEqual([]);
});

test("Apple discovery and model resolution share the built-in binary requirement", async () => {
  if (hasAppleFm()) {
    expect(await listModels("apple", {})).toEqual(["apple/on-device"]);
    expect(resolveModel("apple/on-device").modelId).toBe("on-device");
  } else {
    await expect(listModels("apple", {})).rejects.toThrow("requires macOS 27");
    expect(() => resolveModel("apple/on-device")).toThrow("requires macOS 27");
  }
});
