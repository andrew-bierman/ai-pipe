import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { mkdir, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

import { withDirectoryLock } from "../directory-lock.ts";

/** Answers to the wizard's yes/no questions, in order. */
let confirms: boolean[];
/** Runs at the last question, after the wizard has read the existing files. */
let beforeWrite: () => Promise<void> | void;

mock.module("@clack/prompts", () => ({
  intro: () => {},
  outro: () => {},
  note: () => {},
  cancel: () => {},
  isCancel: () => false,
  log: { info: () => {}, error: () => {} },
  spinner: () => ({ start: () => {}, stop: () => {} }),
  confirm: async () => confirms.shift(),
  multiselect: async () => ["groq"],
  password: async () => "new-key",
  select: async () => "groq",
  text: async ({ message }: { message: string }) => {
    if (message.startsWith("Model ID")) return "new-model";
    await beforeWrite();
    return "0.5";
  },
}));

const { runInit } = await import("../init.ts");

const dir = join(process.env.HOME ?? homedir(), ".ai-pipe");
// The preload in bunfig.toml sets this. Without it, these tests would replace
// the developer's own configuration.
if (!dir.startsWith(tmpdir())) throw new Error(`Unsafe test HOME: ${dir}`);
const configPath = join(dir, "config.json");
const keysPath = join(dir, "apiKeys.json");
const groqKey = process.env.GROQ_API_KEY;

beforeEach(async () => {
  delete process.env.GROQ_API_KEY;
  beforeWrite = () => {};
  await mkdir(dir, { recursive: true });
  await Bun.write(configPath, '{"model":"openai/old","system":"old"}');
  await Bun.write(keysPath, '{"openai":"old-key"}');
});

afterEach(async () => {
  if (groqKey !== undefined) process.env.GROQ_API_KEY = groqKey;
  await rm(configPath, { force: true });
  await rm(keysPath, { force: true });
});

test("choosing to overwrite drops the existing settings and keys", async () => {
  confirms = [true];
  await runInit();
  expect(await Bun.file(configPath).json()).toEqual({
    model: "groq/new-model",
    temperature: 0.5,
  });
  expect(await Bun.file(keysPath).json()).toEqual({ groq: "new-key" });
});

test("choosing to merge keeps them", async () => {
  confirms = [false, true];
  await runInit();
  expect(await Bun.file(configPath).json()).toEqual({
    model: "groq/new-model",
    system: "old",
    temperature: 0.5,
  });
  expect(await Bun.file(keysPath).json()).toEqual({
    openai: "old-key",
    groq: "new-key",
  });
});

test("merging keeps a change that another command makes meanwhile", async () => {
  confirms = [false, true];
  let other: Promise<void> | undefined;
  beforeWrite = async () => {
    const { promise: locked, resolve } = Promise.withResolvers<void>();
    other = withDirectoryLock(dir, "config directory", async () => {
      resolve();
      await Bun.sleep(100);
      await Bun.write(configPath, '{"system":"changed","maxOutputTokens":9}');
    });
    await locked;
  };
  await runInit();
  await other;
  expect(await Bun.file(configPath).json()).toEqual({
    model: "groq/new-model",
    system: "changed",
    maxOutputTokens: 9,
    temperature: 0.5,
  });
});
