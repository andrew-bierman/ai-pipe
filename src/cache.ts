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

/** Sort object keys recursively so equivalent JSON-like values serialize alike. */
function canonicalizeValue(
  value: unknown,
  seen: WeakSet<object> = new WeakSet(),
): unknown {
  if (value !== null && typeof value === "object") {
    const toJSON = (value as { toJSON?: unknown }).toJSON;
    if (typeof toJSON === "function") {
      const replaced = (toJSON as () => unknown).call(value);
      if (replaced !== value) return canonicalizeValue(replaced, seen);
    }
  }
  if (value === null || typeof value !== "object") return value;
  if (seen.has(value)) {
    throw new TypeError("Converting circular structure to JSON");
  }
  seen.add(value);
  if (Array.isArray(value)) {
    const items = value.map((item) => canonicalizeValue(item, seen));
    seen.delete(value);
    return items;
  }
  const record = value as Record<string, unknown>;
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(record).sort()) {
    const item = record[key];
    if (
      item !== undefined &&
      typeof item !== "function" &&
      typeof item !== "symbol"
    ) {
      sorted[key] = canonicalizeValue(item, seen);
    }
  }
  seen.delete(value);
  return sorted;
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalizeValue(value));
}

/** Hash ordered image data URLs so cache keys differ by image content. */
function hashImages(images: CacheKeyParams["images"]): string | undefined {
  if (!images || images.length === 0) return undefined;
  const urls = images.map((image) =>
    typeof image === "string" ? image : image.url,
  );
  return new Bun.CryptoHasher("sha256")
    .update(canonicalJson(urls))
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
        ? canonicalizeValue(params.generation)
        : undefined,
    ...(imageHash ? { imageHash } : {}),
    ...(params.attachments?.length
      ? {
          attachmentHash: new Bun.CryptoHasher("sha256")
            .update(canonicalJson(params.attachments))
            .digest("hex"),
        }
      : {}),
  };
  // Canonicalize nested values without reordering the top-level payload, so
  // keys without nested options keep matching entries written before sorting.
  hasher.update(JSON.stringify(keyPayload));
  return hasher.digest("hex");
}

function isExpiredTimestamp(
  timestamp: number,
  now: number,
  ttlMs: number,
): boolean {
  const age = now - timestamp;
  // A negative age means the clock was set back since the entry was written,
  // and it would otherwise stay fresh until then.
  return age < 0 || age >= ttlMs;
}

async function readCachedEntry(path: string): Promise<CachedResponse | null> {
  try {
    const result = CachedResponseSchema.safeParse(await Bun.file(path).json());
    return result.success ? result.data : null;
  } catch {
    return null;
  }
}

/**
 * Retrieve a cached response for the given cache key.
 * Returns null if the cache file does not exist or if the entry has expired.
 */
export async function getCachedResponse(
  key: string,
  ttlMs: number = DEFAULT_TTL_MS,
): Promise<CachedResponse | null> {
  const entry = await readCachedEntry(join(getCacheDir(), `${key}.json`));
  if (!entry || isExpiredTimestamp(entry.timestamp, Date.now(), ttlMs)) {
    return null;
  }
  return entry;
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
 * Remove cache entries that are expired, future-dated, or corrupt, along with
 * stale temporary files.
 *
 * @returns The number of files removed.
 */
export async function pruneExpiredCache(
  ttlMs: number = DEFAULT_TTL_MS,
): Promise<number> {
  const now = Date.now();
  const cutoff = now - ttlMs;
  return removeCacheFiles(async (path) => {
    const info = await stat(path).catch(() => null);
    if (!info) return false;
    if (!path.endsWith(".json")) return info.mtimeMs <= cutoff;
    if (info.mtimeMs <= cutoff) return true;
    const entry = await readCachedEntry(path);
    if (!entry) return true;
    return isExpiredTimestamp(entry.timestamp, now, ttlMs);
  });
}

/** Read-only cache usage summary. */
export interface CacheStats {
  entries: number; // Valid entries within the TTL.
  expired: number; // Readable expired or future-dated entries.
  corrupt: number; // Unreadable, invalid JSON, or schema-invalid files.
  tempFiles: number; // Leftover temporary files from interrupted writes.
  sizeBytes: number; // Total bytes used by cache entries and temp files.
}

/** Inspect the cache without deleting or modifying any files. */
export async function getCacheStats(
  ttlMs: number = DEFAULT_TTL_MS,
): Promise<CacheStats> {
  const stats: CacheStats = {
    entries: 0,
    expired: 0,
    corrupt: 0,
    tempFiles: 0,
    sizeBytes: 0,
  };
  const cacheDir = getCacheDir();
  let names: string[];
  try {
    names = await readdir(cacheDir);
  } catch {
    return stats;
  }
  const now = Date.now();
  for (const name of names) {
    if (!/\.json(\.tmp-.*)?$/.test(name)) continue;
    const path = join(cacheDir, name);
    try {
      stats.sizeBytes += (await stat(path)).size;
    } catch {
      continue;
    }
    if (!name.endsWith(".json")) {
      stats.tempFiles++;
      continue;
    }
    const entry = await readCachedEntry(path);
    if (!entry) {
      stats.corrupt++;
    } else if (isExpiredTimestamp(entry.timestamp, now, ttlMs)) {
      stats.expired++;
    } else {
      stats.entries++;
    }
  }
  return stats;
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
