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

function git(cwd: string, args: string[]): string {
  const result = Bun.spawnSync(["git", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (result.exitCode !== 0) {
    throw new Error(
      `git ${args.join(" ")} failed (${result.exitCode}): ${result.stderr.toString()}`,
    );
  }
  return result.stdout.toString().trim();
}

function writePackageJson(dir: string, version: string): void {
  writeFileSync(
    join(dir, "package.json"),
    `${JSON.stringify({ name: "test-pkg", version }, null, 2)}\n`,
  );
}

function initRepo(baseVersion?: string): { dir: string; baseSha: string } {
  const dir = createTempDir();
  git(dir, ["init"]);
  git(dir, ["config", "user.name", "Test User"]);
  git(dir, ["config", "user.email", "test@example.com"]);

  if (baseVersion !== undefined) {
    writePackageJson(dir, baseVersion);
    git(dir, ["add", "package.json"]);
  } else {
    writeFileSync(join(dir, "README.md"), "# temp\n");
    git(dir, ["add", "README.md"]);
  }

  git(dir, ["commit", "-m", "initial commit"]);
  const baseSha = git(dir, ["rev-parse", "HEAD"]);
  return { dir, baseSha };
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
      const { dir } = initRepo("1.1.9");
      const res = runScript(dir, ["current"]);
      expect(res.exitCode).toBe(0);
      expect(res.stdout.trim()).toBe("1.1.9");
    });

    test.each([
      ["prerelease", "1.1.9-rc.1"],
      ["v-prefixed", "v1.1.9"],
      ["leading-zero", "01.1.9"],
    ])("rejects %s version (%s)", (_label, invalidVersion) => {
      const { dir } = initRepo(invalidVersion);
      const res = runScript(dir, ["current"]);
      expect(res.exitCode).not.toBe(0);
      expect(res.stderr).toContain("stable SemVer");
    });
  });

  describe("require-bump mode", () => {
    test.each([
      ["patch", "1.1.9", "1.1.10"],
      ["minor", "1.1.9", "1.2.0"],
      ["major", "1.1.9", "2.0.0"],
    ])("succeeds on %s bump (%s -> %s)", (_label, baseVer, nextVer) => {
      const { dir, baseSha } = initRepo(baseVer);
      writePackageJson(dir, nextVer);
      const res = runScript(dir, ["require-bump", baseSha]);
      expect(res.exitCode).toBe(0);
      expect(res.stdout.trim()).toBe(nextVer);
    });

    test.each([
      ["unchanged", "1.1.9", "1.1.9"],
      ["patch downgrade", "1.1.10", "1.1.9"],
      ["major-to-minor downgrade", "2.0.0", "1.9.9"],
    ])(
      "exits non-zero on %s version (%s -> %s)",
      (_label, baseVer, nextVer) => {
        const { dir, baseSha } = initRepo(baseVer);
        writePackageJson(dir, nextVer);
        const res = runScript(dir, ["require-bump", baseSha]);
        expect(res.exitCode).not.toBe(0);
      },
    );

    test("exits non-zero when base SHA is missing", () => {
      const { dir } = initRepo("1.1.9");
      const res = runScript(dir, ["require-bump"]);
      expect(res.exitCode).not.toBe(0);
    });

    test("exits non-zero when base SHA is not 40-char hex", () => {
      const { dir } = initRepo("1.1.9");
      const res = runScript(dir, ["require-bump", "HEAD"]);
      expect(res.exitCode).not.toBe(0);
    });

    test("exits non-zero for unknown mode", () => {
      const { dir, baseSha } = initRepo("1.1.9");
      const res = runScript(dir, ["invalid-mode", baseSha]);
      expect(res.exitCode).not.toBe(0);
    });

    test("exits non-zero when package.json is missing at base commit", () => {
      const { dir, baseSha } = initRepo();
      writePackageJson(dir, "1.0.0");
      const res = runScript(dir, ["require-bump", baseSha]);
      expect(res.exitCode).not.toBe(0);
    });
  });

  describe("changed mode", () => {
    test("exits 0 with empty stdout when version is unchanged", () => {
      const { dir, baseSha } = initRepo("1.1.9");
      const res = runScript(dir, ["changed", baseSha]);
      expect(res.exitCode).toBe(0);
      expect(res.stdout).toBe("");
    });

    test("exits 0 and prints new version when bumped", () => {
      const { dir, baseSha } = initRepo("1.1.9");
      writePackageJson(dir, "1.1.10");
      const res = runScript(dir, ["changed", baseSha]);
      expect(res.exitCode).toBe(0);
      expect(res.stdout.trim()).toBe("1.1.10");
    });

    test("exits non-zero on version downgrade", () => {
      const { dir, baseSha } = initRepo("1.1.10");
      writePackageJson(dir, "1.1.9");
      const res = runScript(dir, ["changed", baseSha]);
      expect(res.exitCode).not.toBe(0);
    });

    test("exits non-zero on invalid SemVer", () => {
      const { dir, baseSha } = initRepo("1.1.9");
      writePackageJson(dir, "1.1.10-rc.1");
      const res = runScript(dir, ["changed", baseSha]);
      expect(res.exitCode).not.toBe(0);
    });
  });
});
