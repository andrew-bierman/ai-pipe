import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  deleteSession,
  exportSessionJson,
  exportSessionMarkdown,
  importSession,
  listSessions,
} from "../session.ts";

// ── Test helpers ──────────────────────────────────────────────────────

let tempDir: string;
let historyDir: string;

beforeEach(async () => {
  tempDir = await mkdtemp(join(tmpdir(), "session-test-"));
  historyDir = join(tempDir, "history");
  await Bun.write(join(historyDir, ".keep"), "");
});

afterEach(async () => {
  await rm(tempDir, { recursive: true, force: true });
});

/**
 * Write a session file directly into the temp history directory.
 */
async function writeSession(
  name: string,
  messages: Array<{ role: string; content: string }>,
): Promise<void> {
  const path = join(historyDir, `${name}.json`);
  await Bun.write(path, JSON.stringify(messages, null, 2));
}

function defaultHistoryPath(name: string): string {
  const home = process.env.HOME ?? process.env.USERPROFILE ?? "";
  return join(home, ".ai-pipe", "history", `${name}.json`);
}

// ── exportSessionJson ─────────────────────────────────────────────────

describe("exportSessionJson", () => {
  test("throws for non-existent session", async () => {
    await expect(
      exportSessionJson(`nonexistent-${Date.now()}`),
    ).rejects.toThrow("not found");
  });

  test("throws for missing session", async () => {
    await expect(
      exportSessionJson(`missing-session-${Date.now()}`),
    ).rejects.toThrow("not found");
  });

  test("throws for corrupt JSON session file instead of returning empty", async () => {
    const sessionName = `corrupt-json-${Date.now()}`;
    const path = defaultHistoryPath(sessionName);
    await Bun.write(path, "not valid json {");
    try {
      await expect(exportSessionJson(sessionName)).rejects.toThrow(
        /Invalid session history file.*JSON syntax error/,
      );
    } finally {
      await rm(path, { force: true });
    }
  });

  test("throws for schema-invalid session file instead of returning empty", async () => {
    const sessionName = `corrupt-schema-${Date.now()}`;
    const path = defaultHistoryPath(sessionName);
    await Bun.write(
      path,
      JSON.stringify([{ role: "unknown_role", content: "test" }]),
    );
    try {
      await expect(exportSessionJson(sessionName)).rejects.toThrow(
        /Invalid session history file/,
      );
    } finally {
      await rm(path, { force: true });
    }
  });
});

// ── exportSessionMarkdown ─────────────────────────────────────────────

describe("exportSessionMarkdown", () => {
  test("throws for missing session", async () => {
    await expect(
      exportSessionMarkdown(`missing-session-${Date.now()}`),
    ).rejects.toThrow("not found");
  });

  test("throws for corrupt session file instead of returning empty markdown", async () => {
    const sessionName = `corrupt-md-${Date.now()}`;
    const path = defaultHistoryPath(sessionName);
    await Bun.write(path, "not valid json {");
    try {
      await expect(exportSessionMarkdown(sessionName)).rejects.toThrow(
        /Invalid session history file.*JSON syntax error/,
      );
    } finally {
      await rm(path, { force: true });
    }
  });
});

// ── importSession ─────────────────────────────────────────────────────

describe("importSession", () => {
  test("saves valid JSON content", async () => {
    const sessionName = `import-test-${Date.now()}`;
    const messages = [
      { role: "user", content: "Hello" },
      { role: "assistant", content: "Hi!" },
    ];
    const content = JSON.stringify(messages);

    // importSession writes to the default history dir; this will create
    // the file at ~/.ai-pipe/history/<name>.json. We just verify it
    // does not throw.
    await importSession(sessionName, content);

    // Verify by exporting it back
    const exported = await exportSessionJson(sessionName);
    const parsed = JSON.parse(exported);
    expect(parsed).toEqual(messages);

    // Clean up: delete the session we just created
    await deleteSession(sessionName);
  });

  test("throws on invalid JSON", async () => {
    await expect(
      importSession("bad-json", "not valid json {{{"),
    ).rejects.toThrow("Invalid JSON content");
  });

  test("throws on valid JSON but invalid schema", async () => {
    const invalidContent = JSON.stringify([
      { role: "unknown_role", content: "test" },
    ]);
    await expect(importSession("bad-schema", invalidContent)).rejects.toThrow(
      "Invalid session format",
    );
  });

  test("throws on non-array JSON", async () => {
    const invalidContent = JSON.stringify({ role: "user", content: "test" });
    await expect(
      importSession("bad-structure", invalidContent),
    ).rejects.toThrow("Invalid session format");
  });

  test("requires --force to overwrite an existing session", async () => {
    const sessionName = `import-overwrite-${Date.now()}`;
    const original = [{ role: "user", content: "original" }];
    const replacement = [{ role: "user", content: "replacement" }];
    await importSession(sessionName, JSON.stringify(original));
    try {
      await expect(
        importSession(sessionName, JSON.stringify(replacement)),
      ).rejects.toThrow(/already exists.*--force/);
      expect(JSON.parse(await exportSessionJson(sessionName))).toEqual(
        original,
      );

      await importSession(sessionName, JSON.stringify(replacement), {
        force: true,
      });
      expect(JSON.parse(await exportSessionJson(sessionName))).toEqual(
        replacement,
      );
    } finally {
      await deleteSession(sessionName);
    }
  });

  test("leaves no temp files behind after importing", async () => {
    const sessionName = `import-atomic-${Date.now()}`;
    const home = process.env.HOME ?? process.env.USERPROFILE ?? "";
    const dir = join(home, ".ai-pipe", "history");
    await importSession(
      sessionName,
      JSON.stringify([{ role: "user", content: "atomic" }]),
    );
    try {
      const entries = await readdir(dir);
      expect(
        entries.filter((entry) => entry.includes(`${sessionName}.json.tmp-`)),
      ).toEqual([]);
    } finally {
      await deleteSession(sessionName);
    }
  });
});

// ── deleteSession ─────────────────────────────────────────────────────

describe("deleteSession", () => {
  test("throws for non-existent session", async () => {
    await expect(deleteSession(`nonexistent-${Date.now()}`)).rejects.toThrow(
      "not found",
    );
  });

  test("deletes an existing session", async () => {
    const sessionName = `delete-test-${Date.now()}`;
    // Create a session first
    const messages = [{ role: "user", content: "to be deleted" }];
    await importSession(sessionName, JSON.stringify(messages));

    // Delete it
    await deleteSession(sessionName);

    // Verify it's gone by trying to export (should throw)
    await expect(exportSessionJson(sessionName)).rejects.toThrow("not found");
  });
});

// ── listSessions ──────────────────────────────────────────────────────

describe("listSessions", () => {
  test("returns session names without .json extension", async () => {
    await writeSession("chat-one", [{ role: "user", content: "Hi" }]);
    await writeSession("chat-two", [{ role: "user", content: "Hey" }]);

    const sessions = await listSessions(tempDir);
    expect(sessions).toContain("chat-one");
    expect(sessions).toContain("chat-two");
    expect(sessions.length).toBe(2);
  });

  test("returns empty array when directory does not exist", async () => {
    const sessions = await listSessions("/tmp/nonexistent-dir-12345");
    expect(sessions).toEqual([]);
  });

  test("returns sorted session names", async () => {
    await writeSession("zebra", [{ role: "user", content: "Z" }]);
    await writeSession("alpha", [{ role: "user", content: "A" }]);
    await writeSession("middle", [{ role: "user", content: "M" }]);

    const sessions = await listSessions(tempDir);
    expect(sessions).toEqual(["alpha", "middle", "zebra"]);
  });

  test("ignores non-json files", async () => {
    await writeSession("real-session", [{ role: "user", content: "Hi" }]);
    await Bun.write(join(historyDir, "notes.txt"), "some notes");
    await Bun.write(join(historyDir, ".keep"), "");

    const sessions = await listSessions(tempDir);
    expect(sessions).toEqual(["real-session"]);
  });
});
