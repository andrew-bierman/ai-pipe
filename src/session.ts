import { Database } from "bun:sqlite";
import { chmod, mkdir, readdir, unlink } from "node:fs/promises";
import { join } from "node:path";
import type { ModelMessage } from "ai";
import { z } from "zod";

import { writeFileAtomic } from "./atomic-write.ts";
import { APP } from "./constants.ts";

const HOME_DIR = Bun.env.HOME ?? Bun.env.USERPROFILE ?? "";
const HISTORY_DIR = join(HOME_DIR, APP.configDirName, "history");

const MAX_SANITIZED_LENGTH = 200;
/** The longest name that fits a 255-byte filename together with ".json". */
const MAX_NAME_LENGTH = 250;
const HASH_LENGTH = 12;

/**
 * Sanitize a session name by replacing invalid characters with underscores.
 *
 * Only alphanumeric characters, hyphens, and underscores are preserved.
 * All other characters are replaced with "_" to prevent directory traversal
 * and filesystem issues. A changed name also gets a hash of the original, so
 * that names such as "a.b" and "a/b" stay separate sessions. A name too long
 * for a filename is shortened the same way. Sanitizing the result again
 * returns it unchanged.
 *
 * @param session - The raw session name to sanitize.
 * @returns A sanitized session name safe for use as a filename.
 */
export function sanitizeSessionName(session: string): string {
  const replaced = session.replace(/[^A-Za-z0-9_-]/g, "_");
  if (replaced === session && session.length <= MAX_NAME_LENGTH) return session;
  const hash = new Bun.CryptoHasher("sha256")
    .update(session)
    .digest("hex")
    .slice(0, HASH_LENGTH);
  const base = replaced.slice(0, MAX_SANITIZED_LENGTH - HASH_LENGTH - 1);
  return `${base}-${hash}`;
}

const HistoryTextPartSchema = z.object({
  type: z.literal("text"),
  text: z.string(),
});

/** Zod schema for one multimodal content part in conversation history. */
export const HistoryContentPartSchema = z.discriminatedUnion("type", [
  HistoryTextPartSchema,
  z.object({
    type: z.literal("image"),
    image: z.string(),
    mediaType: z.string().optional(),
  }),
]);

/**
 * Zod schema for a single conversation history message. Each role allows only
 * the content that the AI SDK accepts for it.
 */
export const HistoryMessageSchema = z.discriminatedUnion("role", [
  z.object({
    role: z.literal("user"),
    content: z.union([z.string(), z.array(HistoryContentPartSchema)]),
  }),
  z.object({
    role: z.literal("assistant"),
    content: z.union([z.string(), z.array(HistoryTextPartSchema)]),
  }),
  z.object({ role: z.literal("system"), content: z.string() }),
]);

/** A single message in the conversation history. */
export type HistoryMessage = z.infer<typeof HistoryMessageSchema>;

/** Zod schema for validating a full conversation history (array of messages). */
export const HistorySchema = z.array(HistoryMessageSchema);

function getHistoryPath(session: string): string {
  return join(HISTORY_DIR, `${session}.json`);
}

/**
 * Point to the history that older versions saved without a hash. It is not
 * loaded automatically, because several names may have shared that file.
 */
async function noticeLegacySession(session: string): Promise<void> {
  const legacy = session.match(/^(.*_.*)-[0-9a-f]{12}$/)?.[1];
  if (!legacy || !(await Bun.file(getHistoryPath(legacy)).exists())) return;
  console.error(
    `Notice: Earlier history for this name is in session "${legacy}". Use that name to continue it.`,
  );
}

/** Read a session file, or return undefined when it does not exist. */
async function readSessionFile(path: string): Promise<string | undefined> {
  const file = Bun.file(path);
  if (!(await file.exists())) return undefined;
  try {
    return await file.text();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`Could not read session history file ${path}: ${message}`);
  }
}

function parseHistory(path: string, content: string): HistoryMessage[] {
  let raw: unknown;
  try {
    raw = JSON.parse(content);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Invalid session history file ${path}: JSON syntax error: ${message}`,
    );
  }
  const result = HistorySchema.safeParse(raw);
  if (!result.success) {
    const details = result.error.issues
      .map((issue) => {
        const field = issue.path.length > 0 ? issue.path.join(".") : "(root)";
        return `${field}: ${issue.message}`;
      })
      .join("; ");
    throw new Error(`Invalid session history file ${path}: ${details}`);
  }
  return result.data;
}

/** Older versions saved empty replies, which some providers reject. */
function isEmptyReply(message: HistoryMessage): boolean {
  return message.role === "assistant" && message.content.length === 0;
}

function toModelMessages(path: string, content: string): ModelMessage[] {
  return parseHistory(path, content).filter(
    (message) => !isEmptyReply(message),
  ) as ModelMessage[];
}

async function writeSessionFile(path: string, content: string): Promise<void> {
  await writeFileAtomic(path, content);
  // Older versions created this directory readable by other users.
  await chmod(HISTORY_DIR, 0o700).catch(() => {});
}

const LOCK_TIMEOUT_MS = 5_000;

/**
 * Run a check and the write that depends on it while no other process does the
 * same. SQLite holds an operating system lock, so a crash cannot leave a stale
 * one behind. The database itself stays empty.
 */
async function withHistoryLock<T>(action: () => Promise<T>): Promise<T> {
  let lock: Database | undefined;
  try {
    await mkdir(HISTORY_DIR, { recursive: true, mode: 0o700 });
    lock = new Database(join(HISTORY_DIR, ".lock"), { create: true });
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
            "Another process is blocking the session history. Nothing was saved.",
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

/** A session loaded for one request. */
export interface OpenSession {
  messages: ModelMessage[];
  /**
   * Replace the saved history. Throws without writing when another process
   * changed the session after it was opened.
   */
  save: (messages: ModelMessage[]) => Promise<void>;
}

/** Load a session and remember its contents, so `save` can detect changes. */
export async function openSession(session: string): Promise<OpenSession> {
  const path = getHistoryPath(session);
  let expected = await readSessionFile(path);
  if (expected === undefined) await noticeLegacySession(session);
  return {
    messages: expected === undefined ? [] : toModelMessages(path, expected),
    async save(messages) {
      const content = JSON.stringify(messages, null, 2);
      await withHistoryLock(async () => {
        if ((await readSessionFile(path)) !== expected) {
          throw new Error(
            `Session "${session}" was changed by another process. This turn was not saved.`,
          );
        }
        await writeSessionFile(path, content);
      });
      expected = content;
    },
  };
}

/**
 * Load conversation history for a named session from disk.
 *
 * Returns an empty array for a new session. Throws when the file exists but
 * cannot be read or is invalid, so callers never overwrite a corrupt session.
 *
 * @param session - The sanitized session name.
 */
export async function loadHistory(session: string): Promise<ModelMessage[]> {
  return (await openSession(session)).messages;
}

/**
 * Save conversation history without checking for concurrent changes. Use
 * {@link openSession} when the messages were loaded from the same session.
 *
 * @param session - The sanitized session name.
 * @param messages - The full conversation history to persist.
 */
export async function saveHistory(
  session: string,
  messages: ModelMessage[],
): Promise<void> {
  await writeSessionFile(
    getHistoryPath(session),
    JSON.stringify(messages, null, 2),
  );
}

async function readSessionMessages(
  sessionName: string,
): Promise<HistoryMessage[]> {
  const path = getHistoryPath(sessionName);
  const content = await readSessionFile(path);
  if (content === undefined) {
    await noticeLegacySession(sessionName);
    throw new Error(`Session "${sessionName}" not found`);
  }
  return parseHistory(path, content);
}

/**
 * Export a session as pretty-printed JSON. Throws if it does not exist.
 *
 * @param sessionName - The name of the session to export.
 */
export async function exportSessionJson(sessionName: string): Promise<string> {
  const messages = await readSessionMessages(sessionName);
  return JSON.stringify(messages, null, 2);
}

/** Render message content as Markdown text, summarizing image parts. */
function formatHistoryContent(message: HistoryMessage): string {
  if (typeof message.content === "string") return message.content;
  return message.content
    .map((part) => (part.type === "text" ? part.text : "[Image attachment]"))
    .join("\n");
}

/**
 * Export a session to Markdown format.
 *
 * Each message becomes a heading (## User / ## Assistant / ## System)
 * followed by its content. Throws if the session does not exist.
 *
 * @param sessionName - The name of the session to export.
 * @returns A Markdown-formatted string of the conversation.
 */
export async function exportSessionMarkdown(
  sessionName: string,
): Promise<string> {
  const messages = await readSessionMessages(sessionName);

  const lines: string[] = [];
  lines.push(`# Session: ${sessionName}`);
  lines.push("");

  for (const message of messages) {
    const roleLabel =
      message.role.charAt(0).toUpperCase() + message.role.slice(1);
    lines.push(`## ${roleLabel}`);
    lines.push("");
    lines.push(formatHistoryContent(message));
    lines.push("");
  }

  return lines.join("\n");
}

/**
 * Import a session from JSON content.
 *
 * Validates the JSON string against HistorySchema before writing.
 * Throws an error if the content is not valid JSON or does not
 * match the expected message format.
 *
 * @param sessionName - The name to save the session as.
 * @param content - A JSON string containing an array of messages.
 * @throws If the content is not valid JSON or fails schema validation.
 */
export interface ImportSessionOptions {
  /** Allow replacing an existing session file. */
  force?: boolean;
}

export async function importSession(
  sessionName: string,
  content: string,
  options: ImportSessionOptions = {},
): Promise<void> {
  let raw: unknown;
  try {
    raw = JSON.parse(content);
  } catch {
    throw new Error("Invalid JSON content");
  }

  const result = HistorySchema.safeParse(raw);
  if (!result.success) {
    throw new Error(
      `Invalid session format: ${result.error.issues.map((i) => i.message).join(", ")}`,
    );
  }

  const path = getHistoryPath(sessionName);
  await withHistoryLock(async () => {
    if (!options.force && (await Bun.file(path).exists())) {
      throw new Error(
        `Session "${sessionName}" already exists. Use --force to overwrite.`,
      );
    }
    await writeSessionFile(path, JSON.stringify(result.data, null, 2));
  });
}

/**
 * Delete a session file from the history directory.
 *
 * @param sessionName - The name of the session to delete.
 * @throws If the session file does not exist.
 */
export async function deleteSession(sessionName: string): Promise<void> {
  const path = getHistoryPath(sessionName);
  const file = Bun.file(path);
  if (!(await file.exists())) {
    await noticeLegacySession(sessionName);
    throw new Error(`Session "${sessionName}" not found`);
  }
  await unlink(path);
}

/**
 * List all saved sessions.
 *
 * Reads the history directory and returns session names (without
 * the .json extension). Returns an empty array if the directory
 * does not exist.
 *
 * @param configDir - Optional override for the config directory (used in tests).
 * @returns An array of session name strings, sorted alphabetically.
 */
export async function listSessions(configDir?: string): Promise<string[]> {
  const dir = configDir ? join(configDir, "history") : HISTORY_DIR;

  try {
    const entries = await readdir(dir);
    return entries
      .filter((f) => f.endsWith(".json"))
      .map((f) => f.replace(/\.json$/, ""))
      .sort();
  } catch {
    // Directory doesn't exist or can't be read
    return [];
  }
}
