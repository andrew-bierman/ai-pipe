import { chmod, mkdir, rename, unlink } from "node:fs/promises";
import { dirname } from "node:path";

let tempFileCounter = 0;

export interface AtomicWriteOptions {
  /** File permissions to apply before the atomic rename. */
  mode?: number;
  /** Directory permissions used when creating missing parent directories. */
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
    await Bun.write(tempPath, data);
    if (options?.mode !== undefined) {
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
