import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  rmSync,
  statSync,
  utimesSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildCacheKey,
  CachedResponseSchema,
  type CacheKeyParams,
  clearCache,
  getCacheDir,
  getCachedResponse,
  getCacheStats,
  pruneExpiredCache,
  setCacheDir,
  setCachedResponse,
} from "../cache.ts";

const testCacheDir = mkdtempSync(join(tmpdir(), "ai-pipe-cache-test-"));

beforeAll(() => {
  setCacheDir(testCacheDir);
});

afterAll(() => {
  setCacheDir(undefined);
  rmSync(testCacheDir, { recursive: true, force: true });
});

describe("cache directory injection", () => {
  test("uses the injected cache directory", () => {
    expect(getCacheDir()).toBe(testCacheDir);
  });

  test("defaults to the isolated test home", () => {
    const previous = getCacheDir();
    try {
      setCacheDir(undefined);
      expect(getCacheDir()).toBe(
        join(process.env.HOME ?? "", ".ai-pipe", "cache"),
      );
      expect(getCacheDir()).toContain("ai-pipe-test-home-");
    } finally {
      setCacheDir(previous);
    }
  });

  test("can switch to another directory and restore it", () => {
    const previous = getCacheDir();
    const alternate = join(testCacheDir, "alternate");
    try {
      setCacheDir(alternate);
      expect(getCacheDir()).toBe(alternate);
    } finally {
      setCacheDir(previous);
    }
  });
});

// ── buildCacheKey ─────────────────────────────────────────────────────

describe("buildCacheKey", () => {
  const baseParams: CacheKeyParams = {
    model: "openai/gpt-4o",
    system: "You are helpful",
    prompt: "Hello world",
    temperature: 0.7,
    maxOutputTokens: 1000,
  };

  test("produces a consistent hash for identical inputs", () => {
    const key1 = buildCacheKey(baseParams);
    const key2 = buildCacheKey(baseParams);
    expect(key1).toBe(key2);
  });

  test("produces a 64-character hex string (SHA-256)", () => {
    const key = buildCacheKey(baseParams);
    expect(key).toMatch(/^[a-f0-9]{64}$/);
  });

  test("different models produce different keys", () => {
    const key1 = buildCacheKey(baseParams);
    const key2 = buildCacheKey({
      ...baseParams,
      model: "anthropic/claude-sonnet-4",
    });
    expect(key1).not.toBe(key2);
  });

  test("different prompts produce different keys", () => {
    const key1 = buildCacheKey(baseParams);
    const key2 = buildCacheKey({ ...baseParams, prompt: "Goodbye world" });
    expect(key1).not.toBe(key2);
  });

  test("different system prompts produce different keys", () => {
    const key1 = buildCacheKey(baseParams);
    const key2 = buildCacheKey({ ...baseParams, system: "You are a pirate" });
    expect(key1).not.toBe(key2);
  });

  test("different temperatures produce different keys", () => {
    const key1 = buildCacheKey(baseParams);
    const key2 = buildCacheKey({ ...baseParams, temperature: 0.0 });
    expect(key1).not.toBe(key2);
  });

  test("different maxOutputTokens produce different keys", () => {
    const key1 = buildCacheKey(baseParams);
    const key2 = buildCacheKey({ ...baseParams, maxOutputTokens: 500 });
    expect(key1).not.toBe(key2);
  });

  test("handles undefined system prompt", () => {
    const key1 = buildCacheKey({ ...baseParams, system: undefined });
    const key2 = buildCacheKey({ ...baseParams, system: undefined });
    expect(key1).toBe(key2);
    // Should be different from one with a system prompt
    const key3 = buildCacheKey(baseParams);
    expect(key1).not.toBe(key3);
  });

  test("handles undefined temperature and maxOutputTokens", () => {
    const key = buildCacheKey({
      ...baseParams,
      temperature: undefined,
      maxOutputTokens: undefined,
    });
    expect(key).toMatch(/^[a-f0-9]{64}$/);
  });

  test("different image content produces different keys", () => {
    const key1 = buildCacheKey({
      ...baseParams,
      images: [{ url: "data:image/png;base64,AAA" }],
    });
    const key2 = buildCacheKey({
      ...baseParams,
      images: [{ url: "data:image/png;base64,BBB" }],
    });
    expect(key1).not.toBe(key2);
  });

  test("same image content produces the same key", () => {
    const key1 = buildCacheKey({
      ...baseParams,
      images: [{ url: "data:image/png;base64,AAA" }],
    });
    const key2 = buildCacheKey({
      ...baseParams,
      images: [{ url: "data:image/png;base64,AAA" }],
    });
    expect(key1).toBe(key2);
  });

  test("image order affects the key and images differ from no images", () => {
    const first = { url: "data:image/png;base64,AAA" };
    const second = { url: "data:image/png;base64,BBB" };
    const withoutImages = buildCacheKey(baseParams);
    const oneImage = buildCacheKey({ ...baseParams, images: [first] });
    const reversed = buildCacheKey({
      ...baseParams,
      images: [second, first],
    });
    const forward = buildCacheKey({
      ...baseParams,
      images: [first, second],
    });
    expect(oneImage).not.toBe(withoutImages);
    expect(forward).not.toBe(reversed);
  });

  test("keeps top-level payload order stable for existing cache entries", () => {
    const expected = new Bun.CryptoHasher("sha256")
      .update(
        JSON.stringify({
          model: baseParams.model,
          system: baseParams.system,
          prompt: baseParams.prompt,
          temperature: baseParams.temperature,
          maxOutputTokens: baseParams.maxOutputTokens,
        }),
      )
      .digest("hex");
    expect(buildCacheKey(baseParams)).toBe(expected);
  });

  test("honors toJSON when canonicalizing nested values", () => {
    const withDate = buildCacheKey({
      ...baseParams,
      attachments: [{ createdAt: new Date("2025-01-01T00:00:00.000Z") }],
    });
    const withString = buildCacheKey({
      ...baseParams,
      attachments: [{ createdAt: "2025-01-01T00:00:00.000Z" }],
    });
    expect(withDate).toBe(withString);
  });

  test("canonicalizes nested generation and attachment objects", () => {
    const generation = {
      providerOptions: { openai: { seed: 1, temperature: 0.5 } },
      timeout: { totalMs: 1000, stepMs: 500 },
    };
    const attachments = [
      { type: "file", metadata: { name: "a.txt", size: 3 } },
    ];
    const forward = buildCacheKey({ ...baseParams, generation, attachments });
    const reordered = buildCacheKey({
      ...baseParams,
      generation: {
        timeout: { stepMs: 500, totalMs: 1000 },
        providerOptions: { openai: { temperature: 0.5, seed: 1 } },
      },
      attachments: [{ metadata: { size: 3, name: "a.txt" }, type: "file" }],
    });
    expect(forward).toBe(reordered);
    expect(forward).not.toBe(
      buildCacheKey({
        ...baseParams,
        generation: { ...generation, timeout: { totalMs: 2000 } },
        attachments,
      }),
    );
    expect(forward).not.toBe(
      buildCacheKey({
        ...baseParams,
        generation,
        attachments: [{ type: "file", metadata: { name: "a.txt", size: 4 } }],
      }),
    );
    expect(
      buildCacheKey({ ...baseParams, attachments: [{ layers: ["a", "b"] }] }),
    ).not.toBe(
      buildCacheKey({ ...baseParams, attachments: [{ layers: ["b", "a"] }] }),
    );
  });
});

// ── CachedResponseSchema ──────────────────────────────────────────────

describe("CachedResponseSchema", () => {
  test("validates a correct cached response", () => {
    const data = {
      text: "Hello!",
      usage: { inputTokens: 10, outputTokens: 20 },
      finishReason: "stop",
      timestamp: Date.now(),
      model: "openai/gpt-4o",
    };
    const result = CachedResponseSchema.safeParse(data);
    expect(result.success).toBe(true);
  });

  test("rejects missing required fields", () => {
    const data = {
      text: "Hello!",
      // missing usage, finishReason, timestamp, model
    };
    const result = CachedResponseSchema.safeParse(data);
    expect(result.success).toBe(false);
  });

  test("accepts minimal usage object", () => {
    const data = {
      text: "Hello!",
      usage: {},
      finishReason: "stop",
      timestamp: Date.now(),
      model: "openai/gpt-4o",
    };
    const result = CachedResponseSchema.safeParse(data);
    expect(result.success).toBe(true);
  });
});

// ── getCachedResponse ────────────────────────────────────────────────

describe("getCachedResponse", () => {
  test("returns null for a missing cache entry", async () => {
    const result = await getCachedResponse("nonexistent-key-12345");
    expect(result).toBeNull();
  });

  test("ignores an entry written in the future, as after a clock change", async () => {
    const key = `test-future-${Date.now()}`;
    await setCachedResponse(key, {
      text: "answer",
      usage: {},
      finishReason: "stop",
      model: "openai/gpt-4o",
    });
    const path = join(getCacheDir(), `${key}.json`);
    const entry = await Bun.file(path).json();
    await Bun.write(
      path,
      JSON.stringify({ ...entry, timestamp: Date.now() + 60_000 }),
    );
    expect(await getCachedResponse(key)).toBeNull();
  });
});

// ── setCachedResponse + getCachedResponse roundtrip ──────────────────

describe("setCachedResponse + getCachedResponse roundtrip", () => {
  const testKey = `test-roundtrip-${Date.now()}`;

  test("stores and retrieves a cached response", async () => {
    const responseData = {
      text: "This is a test response",
      usage: { inputTokens: 15, outputTokens: 25, totalTokens: 40 },
      finishReason: "stop",
      model: "openai/gpt-4o",
    };

    await setCachedResponse(testKey, responseData);
    const cached = await getCachedResponse(testKey);

    expect(cached).not.toBeNull();
    expect(cached?.text).toBe(responseData.text);
    expect(cached?.usage.inputTokens).toBe(15);
    expect(cached?.usage.outputTokens).toBe(25);
    expect(cached?.finishReason).toBe("stop");
    expect(cached?.model).toBe("openai/gpt-4o");
    expect(cached?.timestamp).toBeGreaterThan(0);
  });

  test("keeps sources, reasoning and provider metadata", async () => {
    const details = {
      sources: [
        { type: "source" as const, sourceType: "url", url: "https://e.com" },
      ],
      reasoningText: "because",
      providerMetadata: { mock: { id: "m1" } },
    };
    await setCachedResponse(`${testKey}-details`, {
      text: "answer",
      usage: {},
      finishReason: "stop",
      model: "openai/gpt-4o",
      ...details,
    });
    expect(await getCachedResponse(`${testKey}-details`)).toMatchObject(
      details,
    );
  });
});

// ── TTL expiration ───────────────────────────────────────────────────

describe("TTL expiration", () => {
  const testKey = `test-ttl-${Date.now()}`;

  test("returns null when TTL has expired", async () => {
    const responseData = {
      text: "Expired response",
      usage: { inputTokens: 5, outputTokens: 10 },
      finishReason: "stop",
      model: "openai/gpt-4o",
    };

    await setCachedResponse(testKey, responseData);

    // With a TTL of 0ms, the entry should immediately be considered expired
    const cached = await getCachedResponse(testKey, 0);
    expect(cached).toBeNull();
  });

  test("returns entry when within TTL", async () => {
    const responseData = {
      text: "Fresh response",
      usage: { inputTokens: 5, outputTokens: 10 },
      finishReason: "stop",
      model: "openai/gpt-4o",
    };

    await setCachedResponse(testKey, responseData);

    // With a large TTL, the entry should still be valid
    const cached = await getCachedResponse(testKey, 60 * 60 * 1000);
    expect(cached).not.toBeNull();
    expect(cached?.text).toBe("Fresh response");
  });
});

// ── File hygiene ─────────────────────────────────────────────────────

describe("cache files", () => {
  const response = {
    text: "private",
    usage: {},
    finishReason: "stop",
    model: "test/model",
  };

  test("are owner-only, tightening an existing directory", async () => {
    chmodSync(testCacheDir, 0o755);
    await setCachedResponse("private", response);
    expect(statSync(testCacheDir).mode & 0o777).toBe(0o700);
    expect(statSync(join(testCacheDir, "private.json")).mode & 0o777).toBe(
      0o600,
    );
  });

  test("expired entries and stale temp files are pruned on write", async () => {
    const twoHoursAgo = Date.now() / 1000 - 7200;
    const stale = ["old.json", "old.json.tmp-1-2-3"].map((name) =>
      join(testCacheDir, name),
    );
    const unrelated = join(testCacheDir, "notes.txt");
    for (const path of [...stale, unrelated]) {
      await Bun.write(path, "{}");
      utimesSync(path, twoHoursAgo, twoHoursAgo);
    }
    await setCachedResponse("fresh", response);

    expect(stale.some((path) => existsSync(path))).toBe(false);
    expect(existsSync(unrelated)).toBe(true);
    expect((await getCachedResponse("fresh"))?.text).toBe("private");
  });
});

describe("pruneExpiredCache", () => {
  test("removes expired, future-dated and corrupt entries but keeps fresh ones", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ai-pipe-cache-prune-"));
    const previous = getCacheDir();
    setCacheDir(dir);
    try {
      const response = {
        text: "fresh",
        usage: {},
        finishReason: "stop",
        model: "test/model",
      };
      await setCachedResponse("fresh", response);
      const twoHoursAgo = Date.now() - 2 * 60 * 60 * 1000;
      await Bun.write(
        join(dir, "expired.json"),
        JSON.stringify({ ...response, timestamp: twoHoursAgo }),
      );
      await Bun.write(
        join(dir, "future.json"),
        JSON.stringify({ ...response, timestamp: Date.now() + 60_000 }),
      );
      await Bun.write(join(dir, "corrupt.json"), "{not json");
      await Bun.write(join(dir, "invalid.json"), JSON.stringify({ text: 1 }));

      expect(await pruneExpiredCache()).toBe(4);
      expect(
        ["expired.json", "future.json", "corrupt.json", "invalid.json"].some(
          (name) => existsSync(join(dir, name)),
        ),
      ).toBe(false);
      expect(await getCachedResponse("fresh")).not.toBeNull();
    } finally {
      setCacheDir(previous);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ── getCacheStats ───────────────────────────────────────────────────

describe("getCacheStats", () => {
  test("reports live, expired, corrupt, temp and byte counts without deleting", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ai-pipe-cache-stats-"));
    const previous = getCacheDir();
    setCacheDir(dir);
    try {
      const response = {
        text: "fresh",
        usage: {},
        finishReason: "stop",
        model: "test/model",
      };
      await setCachedResponse("fresh", response);
      await Bun.write(
        join(dir, "expired.json"),
        JSON.stringify({
          ...response,
          timestamp: Date.now() - 2 * 60 * 60 * 1000,
        }),
      );
      await Bun.write(
        join(dir, "future.json"),
        JSON.stringify({ ...response, timestamp: Date.now() + 60_000 }),
      );
      await Bun.write(join(dir, "corrupt.json"), "not json");
      await Bun.write(join(dir, "leftover.json.tmp-1-2-3"), "partial");
      await Bun.write(join(dir, "notes.txt"), "ignore me");

      const stats = await getCacheStats();

      expect(stats.entries).toBe(1);
      expect(stats.expired).toBe(2);
      expect(stats.corrupt).toBe(1);
      expect(stats.tempFiles).toBe(1);
      expect(stats.sizeBytes).toBeGreaterThan(0);
      for (const name of [
        "expired.json",
        "corrupt.json",
        "leftover.json.tmp-1-2-3",
        "notes.txt",
      ]) {
        expect(existsSync(join(dir, name))).toBe(true);
      }
      setCacheDir(join(dir, "missing-subdir"));
      expect(await getCacheStats()).toEqual({
        entries: 0,
        expired: 0,
        corrupt: 0,
        tempFiles: 0,
        sizeBytes: 0,
      });
    } finally {
      setCacheDir(previous);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ── clearCache ───────────────────────────────────────────────────────

describe("clearCache", () => {
  const testKeys = [`test-clear-1-${Date.now()}`, `test-clear-2-${Date.now()}`];

  test("removes cached files and returns count", async () => {
    // Write some test entries
    for (const key of testKeys) {
      await setCachedResponse(key, {
        text: `Response for ${key}`,
        usage: { inputTokens: 1, outputTokens: 1 },
        finishReason: "stop",
        model: "test/model",
      });
    }

    // Verify they exist
    for (const key of testKeys) {
      const cached = await getCachedResponse(key);
      expect(cached).not.toBeNull();
    }

    // Clear all cache
    const removed = await clearCache();
    expect(removed).toBeGreaterThanOrEqual(testKeys.length);

    // Verify they are gone
    for (const key of testKeys) {
      const cached = await getCachedResponse(key);
      expect(cached).toBeNull();
    }
  });

  test("returns 0 when cache directory is empty or missing", async () => {
    // After clearing, calling again should return 0
    const removed = await clearCache();
    expect(removed).toBe(0);
  });
});
