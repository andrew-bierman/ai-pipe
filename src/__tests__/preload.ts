import { afterAll } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Modules read HOME at import time, so this must run as a bunfig preload.
// It keeps the suite away from the developer's real ~/.ai-pipe.
const testHome = mkdtempSync(join(tmpdir(), "ai-pipe-test-home-"));
process.env.HOME = testHome;
process.env.USERPROFILE = testHome;

afterAll(() => rmSync(testHome, { recursive: true, force: true }));
