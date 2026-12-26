# Release & Distribution Runbook

End-to-end guide for cutting, verifying, and recovering `ai-pipe` releases across npm, GitHub Packages, and GitHub Releases.

## 1. Release Pipeline Overview

`ai-pipe` is distributed simultaneously as a Bun/Node CLI package and as four standalone compiled binaries. The pipeline spans four files:

- [`.github/workflows/ci.yml`](../.github/workflows/ci.yml) — PR and `main` push validation (`Test` and `Build` jobs)
- [`.github/workflows/release.yml`](../.github/workflows/release.yml) — Automated release and publishing (`prepare`, `test`, `build`, `publish-npm`, `publish-github`, `create-release`)
- [`scripts/release-version.ts`](../scripts/release-version.ts) — Stable SemVer (`X.Y.Z`) check: `current` prints the version in `package.json`
- [`package.json`](../package.json) — Canonical package version, binary entry points (`ai`, `ai-pipe`), and build/check scripts

### Distribution Targets

| Target | Registry / Channel | Package / Asset Name |
| --- | --- | --- |
| npm | `https://registry.npmjs.org` | `ai-pipe` |
| GitHub Packages | `https://npm.pkg.github.com` | `@andrew-bierman/ai-pipe` |
| GitHub Release (`vX.Y.Z`) | GitHub Releases | 4 compiled binaries (below) and `SHA256SUMS` |

### 4-Target Binary Matrix

`release.yml` (`build` job) and `package.json` (`build:all`) compile standalone executables from `src/index.ts`:

| Bun Target | Output Binary (`dist/`) | `package.json` Script |
| --- | --- | --- |
| `bun-linux-x64` | `ai-pipe-linux-x64` | `bun run build:linux` |
| `bun-linux-arm64` | `ai-pipe-linux-arm64` | `bun run build:linux-arm` |
| `bun-darwin-arm64` | `ai-pipe-darwin-arm64` | `bun run build:mac` |
| `bun-darwin-x64` | `ai-pipe-darwin-x64` | `bun run build:mac-x64` |

## 2. Verified Audit Findings & Caveats

Keep these verified workflow behaviors in mind when preparing or debugging a release:

- **Binary outfile naming mismatch (`ci.yml` vs `release.yml` / `package.json`)**: `ci.yml` compiles binaries to `dist/ai-linux-x64`, `dist/ai-linux-arm64`, `dist/ai-darwin-arm64`, and `dist/ai-darwin-x64` (`dist/ai-*`), whereas `release.yml` and `package.json` compile to `dist/ai-pipe-*`.
- **Shared checks**: `ci.yml` and `release.yml` both run `bun run lint:check`, `bun run typecheck`, and `bun test`, then run the compiled Linux x64 binary with `--version`.
- **Working directory isolation**: Binaries are compiled with `--no-compile-autoload-dotenv` and `--no-compile-autoload-bunfig`. The npm package gets the same protection from the shebang in `src/index.ts`, which passes `--no-env-file --config=/dev/null` to Bun.
- **Pinned actions**: Workflow actions are pinned to commit SHAs with the major version in a comment. Update both together.
- **Registry authentication differences**:
  - `publish-npm` uses **npm OIDC Trusted Publishing** (`permissions: id-token: write`, `actions/setup-node@v6` with `registry-url: https://registry.npmjs.org` and `package-manager-cache: false`) and runs `npm publish --access public`, skipping a version that is already on npm.
  - `publish-github` uses `GITHUB_TOKEN` (`permissions: packages: write`, `NPM_CONFIG_TOKEN: ${{ secrets.GITHUB_TOKEN }}`), rewrites the package name in-place via `bun pm pkg set name="@andrew-bierman/ai-pipe"`, and runs `bun publish --tolerate-republish --registry https://npm.pkg.github.com`.
- **Version tags**: `version.yml` tags a merge to `main` once CI passed on it. A feature raises the minor number, and any other change that ships raises the patch; docs, tests and CI commits release nothing. The commit subjects decide: see the [table](https://github.com/andrew-bierman/.github#versionyml). A breaking change stops the workflow until someone sets `start` in [`.github/version.json`](../.github/version.json). `package.json` reads `0.0.0` on branches and the real number in the tag.
- **Concurrency and trigger behavior**: `release.yml` uses `concurrency: { group: ai-pipe-release, queue: max }`. It only starts by hand, and `prepare` refuses anything but a version tag that matches `package.json`.

## 3. Pre-Release Preflight Checklist

Run these checks locally from a clean checkout of the tag before publishing it:

1. Check out the tag and make sure your working tree is clean:
   ```sh
   git fetch --tags && git switch --detach vX.Y.Z && git status -sb
   ```
2. Install exact dependencies:
   ```sh
   bun install --frozen-lockfile
   ```
3. Run lint, typecheck, and tests:
   ```sh
   bun run lint:check
   bun run typecheck
   bun test
   ```
4. Verify the current version in `package.json`:
   ```sh
   bun scripts/release-version.ts current
   ```
5. *(Optional)* Smoke-test cross-platform binary compilation locally:
   ```sh
   bun run build:all
   ```

## 4. Cutting a Release

1. **Merge the change to `main`.** Once CI passes on the merge commit, `version.yml` pushes the tag `vX.Y.Z`. Nothing is published yet.
2. **Publish the tag** when you want it on the registries:
   ```sh
   gh workflow run release.yml --ref vX.Y.Z
   ```
   This runs the full 6-job release pipeline. The GitHub Release is created only after both package registries succeed. A tag that nobody publishes is harmless: the next one contains its changes.

## 5. Post-Release Verification

After the publish run, verify every stage of the release:

1. **Confirm all 6 `release.yml` jobs succeeded** in GitHub Actions:
   - `prepare` (`Check release version`)
   - `test` (`Test release source`)
   - `build` (`Build release binary` — all 4 matrix targets)
   - `publish-npm` (`Publish to npm`)
   - `publish-github` (`Publish to GitHub Packages`)
   - `create-release` (`Create GitHub Release`)
2. **Verify npm**:
   ```sh
   npm view ai-pipe version
   ```
3. **Verify GitHub Packages**:
   Confirm `@andrew-bierman/ai-pipe` shows version `X.Y.Z` on `https://npm.pkg.github.com` / the repository Packages page.
4. **Verify GitHub Release `vX.Y.Z` assets**:
   Confirm tag `vX.Y.Z` exists and the release includes all 5 assets:
   - `ai-pipe-linux-x64`
   - `ai-pipe-linux-arm64`
   - `ai-pipe-darwin-arm64`
   - `ai-pipe-darwin-x64`
   - `SHA256SUMS` (check downloads with `sha256sum --check --ignore-missing SHA256SUMS`)
5. **CLI smoke test**:
   ```sh
   bunx ai-pipe@X.Y.Z --version
   ```
   Or download the matching platform binary from GitHub Release `vX.Y.Z`, mark it executable (`chmod +x`), and run `--version` / `--help`.

## 6. Retry & Recovery Playbook

If a release run fails partway through, inspect which job failed before retrying:

- **Tag guard**:
  `prepare` runs only on a tag that matches `package.json`. To retry, rerun the failed jobs or start the workflow on the same tag again.
- **GitHub Packages idempotency (`--tolerate-republish`)**:
  `publish-github` passes `--tolerate-republish` to `bun publish`, so re-running `publish-github` for a version already published to GitHub Packages succeeds cleanly.
- **npm immutability (`registry.npmjs.org`)**:
  npm does not allow an already-published version to be replaced. `publish-npm` checks the registry first and succeeds without publishing when `X.Y.Z` is already there, so it is safe to re-run the workflow for the same commit or tag after any job fails. To ship different contents, cut a new patch version.
