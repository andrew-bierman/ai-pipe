import { chmod, mkdir, readdir, stat, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";

import { writeFileAtomic } from "./atomic-write.ts";
import type { GenerationSettings } from "./config.ts";
import { APP } from "./constants.ts";

let cacheDirOverride: string | undefined;

/** Override the cache directory (pass undefined to restore the default). */
export function setCacheDir(dir: string | undefined): void {
  cacheDirOverride = dir;
}

/** Resolve the active cache directory. */
export function getCacheDir(): string {
  const home = Bun.env.HOME || Bun.env.USERPROFILE || homedir();
  return cacheDirOverride ?? join(home, APP.configDirName, "cache");
}

/** Cache TTL is currently fixed at 1 hour. */
const DEFAULT_TTL_MS = 60 * 60 * 1000; // 1 hour

/** Schema for cached response data stored on disk */
export const CachedResponseSchema = z.object({
  text: z.string(),
  // Loose, so that a cache hit reports the same token details.
  usage: z.looseObject({
    inputTokens: z.number().optional(),
    outputTokens: z.number().optional(),
    totalTokens: z.number().optional(),
  }),
  finishReason: z.string(),
  timestamp: z.number(),
  model: z.string(),
  // Optional: entries written by older versions do not have these.
  sources: z
    .array(z.looseObject({ type: z.literal("source"), sourceType: z.string() }))
    .optional(),
  reasoningText: z.string().optional(),
  providerMetadata: z.record(z.string(), z.unknown()).optional(),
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
  /** Native file attachments and how they are sliced, hashed into the key. */
  attachments?: readonly unknown[];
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
    ...(params.attachments?.length
      ? {
          attachmentHash: new Bun.CryptoHasher("sha256")
            .update(JSON.stringify(params.attachments))
            .digest("hex"),
        }
      : {}),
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

    // Check TTL expiration. A negative age means the clock was set back since
    // the entry was written, and it would otherwise stay fresh until then.
    const age = Date.now() - entry.timestamp;
    if (age < 0 || age >= ttlMs) {
      return null;
    }

    return entry;
  } catch {
    return null;
  }
}

/** Best-effort removal of cached files. Returns how many were deleted. */
async function removeCacheFiles(
  shouldRemove: (path: string) => Promise<boolean>,
): Promise<number> {
  const cacheDir = getCacheDir();
  let names: string[];
  try {
    names = await readdir(cacheDir);
  } catch {
    return 0; // No cache directory yet
  }
  let removed = 0;
  for (const name of names) {
    // Interrupted atomic writes leave "<key>.json.tmp-<suffix>" behind.
    if (!/\.json(\.tmp-.*)?$/.test(name)) continue;
    const path = join(cacheDir, name);
    try {
      if (!(await shouldRemove(path))) continue;
      await unlink(path);
      removed++;
    } catch {
      // Already gone, or not removable
    }
  }
  return removed;
}

/**
 * Remove cache files last written longer ago than the TTL.
 *
 * @returns The number of files removed.
 */
export async function pruneExpiredCache(
  ttlMs: number = DEFAULT_TTL_MS,
): Promise<number> {
  const cutoff = Date.now() - ttlMs;
  return removeCacheFiles(async (path) => (await stat(path)).mtimeMs <= cutoff);
}

/**
 * Store a response in the cache under the given key, then drop expired entries.
 *
 * Cached responses are private: the directory is 0o700 and files are 0o600.
 */
export async function setCachedResponse(
  key: string,
  response: Omit<CachedResponse, "timestamp">,
): Promise<void> {
  const cacheDir = getCacheDir();
  await mkdir(cacheDir, { recursive: true, mode: 0o700 });
  try {
    // Older versions created the directory with default permissions.
    await chmod(cacheDir, 0o700);
  } catch {
    // Best effort — may fail on some platforms
  }

  const entry: CachedResponse = {
    ...response,
    timestamp: Date.now(),
  };

  await writeFileAtomic(
    join(cacheDir, `${key}.json`),
    JSON.stringify(entry, null, 2),
  );
  await pruneExpiredCache();
}

/**
 * Remove all cached response files from the cache directory.
 *
 * @returns The number of files removed.
 */
export async function clearCache(): Promise<number> {
  return removeCacheFiles(async () => true);
}
