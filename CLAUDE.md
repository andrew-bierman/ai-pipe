---
description: Use Bun instead of Node.js, npm, pnpm, or vite.
globs: "*.ts, *.tsx, *.html, *.css, *.js, *.jsx, package.json"
alwaysApply: false
---

Default to using Bun instead of Node.js.

- Use `bun <file>` instead of `node <file>` or `ts-node <file>`
- Use `bun test` instead of `jest` or `vitest`
- Use `bun build <file.html|file.ts|file.css>` instead of `webpack` or `esbuild`
- Use `bun install` instead of `npm install` or `yarn install` or `pnpm install`
- Use `bun run <script>` instead of `npm run <script>` or `yarn run <script>` or `pnpm run <script>`
- Use `bunx <package> <command>` instead of `npx <package> <command>`
- Don't use dotenv. The published CLI deliberately disables Bun's `.env` and `bunfig.toml` autoloading, so keep the flags in the `src/index.ts` shebang and the compile commands.

## APIs

- `Bun.serve()` supports WebSockets, HTTPS, and routes. Don't use `express`.
- `bun:sqlite` for SQLite. Don't use `better-sqlite3`.
- `Bun.redis` for Redis. Don't use `ioredis`.
- `Bun.sql` for Postgres. Don't use `pg` or `postgres.js`.
- `WebSocket` is built-in. Don't use `ws`.
- Prefer `Bun.file` over `node:fs`'s readFile/writeFile
- Bun.$`ls` instead of execa.

## Testing

Use `bun test` to run tests.

```ts#index.test.ts
import { test, expect } from "bun:test";

test("hello world", () => {
  expect(1).toBe(1);
});
```

## Frontend

Use HTML imports with `Bun.serve()`. Don't use `vite`. HTML imports fully support React, CSS, Tailwind.

Server:

```ts#index.ts
import index from "./index.html"

Bun.serve({
  routes: {
    "/": index,
    "/api/users/:id": {
      GET: (req) => {
        return new Response(JSON.stringify({ id: req.params.id }));
      },
    },
  },
  // optional websocket support
  websocket: {
    open: (ws) => {
      ws.send("Hello, world!");
    },
    message: (ws, message) => {
      ws.send(message);
    },
    close: (ws) => {
      // handle close
    }
  },
  development: {
    hmr: true,
    console: true,
  }
})
```

HTML files can import .tsx, .jsx or .js files directly and Bun's bundler will transpile & bundle automatically. `<link>` tags can point to stylesheets and Bun's CSS bundler will bundle.

```html#index.html
<html>
  <body>
    <h1>Hello, world!</h1>
    <script type="module" src="./frontend.tsx"></script>
  </body>
</html>
```

With the following `frontend.tsx`:

```tsx#frontend.tsx
import React from "react";
import { createRoot } from "react-dom/client";

// import .css files directly and it works
import './index.css';

const root = createRoot(document.body);

export default function Frontend() {
  return <h1>Hello, world!</h1>;
}

root.render(<Frontend />);
```

Then, run index.ts

```sh
bun --hot ./index.ts
```

For more information, read the Bun API docs in `node_modules/bun-types/docs/**.mdx`.

## Commit Messages

Use [gitmoji](https://gitmoji.dev/) prefixes in all commit messages. Choose the emoji that best describes the change:

- ✨ `:sparkles:` — New feature
- 🐛 `:bug:` — Bug fix
- ♻️ `:recycle:` — Refactor
- 📝 `:memo:` — Documentation
- ✅ `:white_check_mark:` — Add or update tests
- 🔧 `:wrench:` — Configuration files
- ⬆️ `:arrow_up:` — Upgrade dependencies
- 🔥 `:fire:` — Remove code or files
- 🚀 `:rocket:` — Deploy / performance
- 💄 `:lipstick:` — UI / style
- 🏗️ `:building_construction:` — Architectural changes
- 📦 `:package:` — Package / build system
- 🙈 `:see_no_evil:` — Ignore files

Example: `✨ Add OpenRouter provider support`

## Repository CI & Workflow Conventions

- **Toolchain**: Node `24.22.1` + Bun (`>=1.4.4`). Install dependencies with `bun install --frozen-lockfile` and verify changes with `bun run typecheck`, `bun run lint:check` (Biome), and `bun test`.
- **Version-bump gate**: PRs modifying `src/`, `package.json`, `bun.lock`, `.github/workflows/release.yml`, or `scripts/release-version.ts` must bump `package.json` (`bun scripts/release-version.ts require-bump "$BASE_SHA"`). Docs-only PRs (such as `ROADMAP.md` and `CLAUDE.md`) are exempt.
- **Branching**: Always branch PRs from `origin/main` rather than local `main` in Gas City rig checkouts so `.beads/` and `.gc/` state stay untouched and recent upstream commits are included.
