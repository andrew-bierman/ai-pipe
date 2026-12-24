import { chmod, mkdir, rename, unlink, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

let tempFileCounter = 0;

export interface AtomicWriteOptions {
  /** File permissions, applied before the atomic rename. Defaults to 0o600. */
  mode?: number;
  /** Permissions for missing parent directories. Defaults to 0o700. */
  dirMode?: number;
}

/**
 * Write a text file atomically by writing to a sibling temporary file and
 * renaming it into place. A failed write never truncates or replaces the
 * destination file.
 */
export async function writeFileAtomic(
  filePath: string,
  data: string,
  options?: AtomicWriteOptions,
): Promise<void> {
  const dir = dirname(filePath);
  await mkdir(dir, {
    recursive: true,
    mode: options?.dirMode ?? 0o700,
  });

  const suffix = `${process.pid}-${Date.now()}-${++tempFileCounter}`;
  const tempPath = `${filePath}.tmp-${suffix}`;

  try {
    // Owner-only from creation, so private data is never briefly readable.
    await writeFile(tempPath, data, { mode: 0o600, flag: "wx" });
    if (options?.mode !== undefined && options.mode !== 0o600) {
      await chmod(tempPath, options.mode);
    }
    await rename(tempPath, filePath);
  } catch (err) {
    try {
      await unlink(tempPath);
    } catch {
      // Best effort cleanup of the temporary file.
    }
    throw err;
  }
}
