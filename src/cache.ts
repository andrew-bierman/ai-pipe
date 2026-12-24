import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import type { GenerationSettings } from "./config.ts";
import { APP } from "./constants.ts";

let cacheDirOverride: string | undefined;

/** Override the cache directory (pass undefined to restore the default). */
export function setCacheDir(dir: string | undefined): void {
  cacheDirOverride = dir;
}

/** Resolve the active cache directory. */
export function getCacheDir(): string {
  return cacheDirOverride ?? join(homedir(), APP.configDirName, "cache");
}

/** Cache TTL is currently fixed at 1 hour. */
const DEFAULT_TTL_MS = 60 * 60 * 1000; // 1 hour

/** Schema for cached response data stored on disk */
export const CachedResponseSchema = z.object({
  text: z.string(),
  usage: z.object({
    inputTokens: z.number().optional(),
    outputTokens: z.number().optional(),
    totalTokens: z.number().optional(),
  }),
  finishReason: z.string(),
  timestamp: z.number(),
  model: z.string(),
});

export type CachedResponse = z.infer<typeof CachedResponseSchema>;

/** Parameters used to build a cache key */
export interface CacheKeyParams {
  model: string;
  endpoint?: string;
  endpointKey?: string;
  system: string | undefined;
  prompt: string;
  temperature: number | undefined;
  maxOutputTokens: number | undefined;
  generation?: GenerationSettings;
  /** Attached image data URLs (or `{ url }` objects), hashed into the cache key. */
  images?: { url: string }[] | string[];
}

/** Hash ordered image data URLs so cache keys differ by image content. */
function hashImages(images: CacheKeyParams["images"]): string | undefined {
  if (!images || images.length === 0) return undefined;
  const urls = images.map((image) =>
    typeof image === "string" ? image : image.url,
  );
  return new Bun.CryptoHasher("sha256")
    .update(JSON.stringify(urls))
    .digest("hex");
}

/**
 * Build a deterministic cache key from the request parameters.
 * Uses SHA-256 via Bun.CryptoHasher for a consistent hash.
 */
export function buildCacheKey(params: CacheKeyParams): string {
  const hasher = new Bun.CryptoHasher("sha256");
  const imageHash = hashImages(params.images);
  const keyPayload = {
    model: params.model,
    endpoint: params.endpoint,
    endpointKey: params.endpointKey,
    system: params.system ?? null,
    prompt: params.prompt,
    temperature: params.temperature ?? null,
    maxOutputTokens: params.maxOutputTokens ?? null,
    generation:
      params.generation && Object.keys(params.generation).length
        ? params.generation
        : undefined,
    ...(imageHash ? { imageHash } : {}),
  };
  hasher.update(JSON.stringify(keyPayload));
  return hasher.digest("hex");
}

/**
 * Retrieve a cached response for the given cache key.
 * Returns null if the cache file does not exist or if the entry has expired.
 */
export async function getCachedResponse(
  key: string,
  ttlMs: number = DEFAULT_TTL_MS,
): Promise<CachedResponse | null> {
  const filePath = join(getCacheDir(), `${key}.json`);
  const file = Bun.file(filePath);

  if (!(await file.exists())) {
    return null;
  }

  try {
    const raw = await file.json();
    const result = CachedResponseSchema.safeParse(raw);

    if (!result.success) {
      return null;
    }

    const entry = result.data;

    // Check TTL expiration
    if (Date.now() - entry.timestamp >= ttlMs) {
      return null;
    }

    return entry;
  } catch {
    return null;
  }
}

/**
 * Store a response in the cache under the given key.
 */
export async function setCachedResponse(
  key: string,
  response: Omit<CachedResponse, "timestamp">,
): Promise<void> {
  const cacheDir = getCacheDir();
  await mkdir(cacheDir, { recursive: true });

  const entry: CachedResponse = {
    ...response,
    timestamp: Date.now(),
  };

  const filePath = join(cacheDir, `${key}.json`);
  await Bun.write(filePath, JSON.stringify(entry, null, 2));
}

/**
 * Remove all cached response files from the cache directory.
 */
export async function clearCache(): Promise<number> {
  try {
    const cacheDir = getCacheDir();
    const glob = new Bun.Glob("*.json");
    const files = await Array.fromAsync(glob.scan(cacheDir));

    let removed = 0;
    for (const file of files) {
      const filePath = join(cacheDir, file);
      const { unlink } = await import("node:fs/promises");
      await unlink(filePath);
      removed++;
    }

    return removed;
  } catch {
    return 0;
  }
}
