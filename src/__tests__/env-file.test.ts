import { expect, test } from "bun:test";
import { mkdir, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

import { loadEnvFile } from "../env-file.ts";

async function withEnvFile(
  content: string,
  run: (path: string) => Promise<void>,
) {
  const dir = join(homedir(), ".cache", "ai-pipe-env-file-test");
  await mkdir(dir, { recursive: true });
  const path = join(dir, `${crypto.randomUUID()}.env`);
  await Bun.write(path, content);
  try {
    await run(path);
  } finally {
    await rm(path, { force: true });
  }
}

test("keeps variables that are already set", async () => {
  await withEnvFile("A=file\nB=file\n", async (path) => {
    const env: Record<string, string | undefined> = { A: "shell" };
    await loadEnvFile(path, env);
    expect(env).toEqual({ A: "shell", B: "file" });
  });
});

test("fills in variables that are set but blank", async () => {
  await withEnvFile("KEY=file\nOTHER=file\n", async (path) => {
    const env: Record<string, string | undefined> = { KEY: "", OTHER: "  " };
    await loadEnvFile(path, env);
    expect(env).toEqual({ KEY: "file", OTHER: "file" });
  });
});
