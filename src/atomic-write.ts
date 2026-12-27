import {
  chmod,
  mkdir,
  readlink,
  realpath,
  rename,
  unlink,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";

/** Leaves room for the temp suffix in a 255-byte filename. */
const MAX_TEMP_BASE_LENGTH = 200;

let tempFileCounter = 0;

export interface AtomicWriteOptions {
  /** File permissions, applied before the atomic rename. Defaults to 0o600. */
  mode?: number;
  /** Permissions for missing parent directories. Defaults to 0o700. */
  dirMode?: number;
}

/** Follow symlinks to the file to write, which does not have to exist yet. */
async function resolveTarget(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch (err) {
    // Other failures, such as a cycle of links, have no target to follow.
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") return path;
  }
  const link = await readlink(path).catch(() => undefined);
  if (link === undefined) return path;
  return resolveTarget(resolve(await realpath(dirname(path)), link));
}

/**
 * Write a text file atomically by writing to a sibling temporary file and
 * renaming it into place. A failed write never truncates or replaces the
 * destination file. A symlink is kept, and the file it points to is replaced.
 */
export async function writeFileAtomic(
  filePath: string,
  data: string,
  options?: AtomicWriteOptions,
): Promise<void> {
  const target = await resolveTarget(filePath);
  const dir = dirname(target);
  await mkdir(dir, {
    recursive: true,
    mode: options?.dirMode ?? 0o700,
  });

  const suffix = `${process.pid}-${Date.now()}-${++tempFileCounter}`;
  const base = basename(target).slice(0, MAX_TEMP_BASE_LENGTH);
  const tempPath = join(dir, `${base}.tmp-${suffix}`);

  try {
    // Owner-only from creation, so private data is never briefly readable.
    await writeFile(tempPath, data, { mode: 0o600, flag: "wx" });
    if (options?.mode !== undefined && options.mode !== 0o600) {
      await chmod(tempPath, options.mode);
    }
    await rename(tempPath, target);
  } catch (err) {
    try {
      await unlink(tempPath);
    } catch {
      // Best effort cleanup of the temporary file.
    }
    throw err;
  }
}
