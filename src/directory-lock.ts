import { Database } from "bun:sqlite";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";

const LOCK_TIMEOUT_MS = 5_000;

/**
 * Run a check and the write that depends on it while no other process does the
 * same in this directory. SQLite holds an operating system lock, so a crash
 * cannot leave a stale one behind. The database itself stays empty.
 *
 * @param label - What the directory holds, for the error when it stays locked.
 */
export async function withDirectoryLock<T>(
  dir: string,
  label: string,
  action: () => Promise<T>,
): Promise<T> {
  let lock: Database | undefined;
  try {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    lock = new Database(join(dir, ".lock"), { create: true });
  } catch {
    // The write itself reports a directory that is not writable.
  }
  try {
    const deadline = Date.now() + LOCK_TIMEOUT_MS;
    while (lock) {
      try {
        lock.run("BEGIN IMMEDIATE");
        break;
      } catch (err) {
        // Some network file systems have no locks. Saving must still work there.
        if ((err as { code?: string }).code !== "SQLITE_BUSY") break;
        if (Date.now() >= deadline) {
          throw new Error(
            `Another process is blocking the ${label}. Nothing was saved.`,
          );
        }
        await Bun.sleep(5);
      }
    }
    return await action();
  } finally {
    lock?.close();
  }
}
