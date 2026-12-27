import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

// Starting a process can take longer than the default 5 seconds on a busy machine.
setDefaultTimeout(30_000);

const SCRIPT_PATH = resolve(
  import.meta.dir,
  "../../scripts/release-version.ts",
);
const tempDirs: string[] = [];

function createTempDir(): string {
  const baseTmp = process.env.TMPDIR || tmpdir();
  mkdirSync(baseTmp, { recursive: true });
  const dir = mkdtempSync(join(baseTmp, "release-version-test-"));
  tempDirs.push(dir);
  return dir;
}

function writePackageJson(dir: string, version: string): void {
  writeFileSync(
    join(dir, "package.json"),
    `${JSON.stringify({ name: "test-pkg", version }, null, 2)}\n`,
  );
}

function initPackage(version: string): { dir: string } {
  const dir = createTempDir();
  writePackageJson(dir, version);
  return { dir };
}

function runScript(
  cwd: string,
  args: string[],
): { exitCode: number; stdout: string; stderr: string } {
  const result = Bun.spawnSync([process.execPath, SCRIPT_PATH, ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    exitCode: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("scripts/release-version.ts", () => {
  describe("current mode", () => {
    test("outputs valid X.Y.Z version", () => {
      const { dir } = initPackage("1.1.9");
      const res = runScript(dir, ["current"]);
      expect(res.exitCode).toBe(0);
      expect(res.stdout.trim()).toBe("1.1.9");
    });

    test.each([
      ["prerelease", "1.1.9-rc.1"],
      ["v-prefixed", "v1.1.9"],
      ["leading-zero", "01.1.9"],
    ])("rejects %s version (%s)", (_label, invalidVersion) => {
      const { dir } = initPackage(invalidVersion);
      const res = runScript(dir, ["current"]);
      expect(res.exitCode).not.toBe(0);
      expect(res.stderr).toContain("stable SemVer");
    });
  });

  test.each([
    ["unknown", ["invalid-mode"]],
    ["missing", []],
  ])("exits non-zero for %s mode", (_label, args) => {
    const { dir } = initPackage("1.1.9");
    const res = runScript(dir, args);
    expect(res.exitCode).not.toBe(0);
  });
});
