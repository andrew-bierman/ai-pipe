import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { writeFileAtomic } from "../atomic-write.ts";

let tempDir: string;

beforeEach(async () => {
  tempDir = await mkdtemp(join(tmpdir(), "atomic-write-test-"));
});

afterEach(async () => {
  await rm(tempDir, { recursive: true, force: true });
});

describe("writeFileAtomic", () => {
  test("writes a new file and leaves no temp files behind", async () => {
    const target = join(tempDir, "nested", "file.json");
    await writeFileAtomic(target, '{"ok":true}\n');

    expect(await Bun.file(target).text()).toBe('{"ok":true}\n');
    expect(await readdir(join(tempDir, "nested"))).toEqual(["file.json"]);
  });

  test("replaces an existing file atomically", async () => {
    const target = join(tempDir, "file.json");
    await writeFile(target, "old");
    await writeFileAtomic(target, "new");

    expect(await Bun.file(target).text()).toBe("new");
    expect(await readdir(tempDir)).toEqual(["file.json"]);
  });

  test("creates the missing file that a symlink points to", async () => {
    // As with dotfiles: the directory is a link too, and the file link is
    // relative to where that directory really is.
    await mkdir(join(tempDir, "dotfiles", "app"), { recursive: true });
    await symlink(join(tempDir, "dotfiles", "app"), join(tempDir, "config"));
    const link = join(tempDir, "config", "file.json");
    await symlink("../real.json", link);
    await writeFileAtomic(link, "data");

    expect((await lstat(link)).isSymbolicLink()).toBe(true);
    expect(await Bun.file(join(tempDir, "dotfiles", "real.json")).text()).toBe(
      "data",
    );
  });

  test("cleans up the temp file and preserves the target when rename fails", async () => {
    const target = join(tempDir, "occupied");
    await mkdir(target);
    await writeFile(join(target, "keep.txt"), "keep");

    await expect(writeFileAtomic(target, "data")).rejects.toThrow();

    expect((await stat(target)).isDirectory()).toBe(true);
    expect(await Bun.file(join(target, "keep.txt")).text()).toBe("keep");
    const entries = await readdir(tempDir);
    expect(entries.filter((entry) => entry.includes(".tmp-"))).toEqual([]);
  });

  test("defaults to owner-only files and directories", async () => {
    const target = join(tempDir, "private", "file.json");
    await writeFileAtomic(target, "data");

    expect((await stat(target)).mode & 0o777).toBe(0o600);
    expect((await stat(join(tempDir, "private"))).mode & 0o777).toBe(0o700);
  });

  test("applies the requested file mode", async () => {
    const target = join(tempDir, "secret.json");
    await writeFileAtomic(target, "secret", { mode: 0o640 });

    const info = await stat(target);
    expect(info.mode & 0o777).toBe(0o640);
  });
});
