# ai-pipe Roadmap

## Completed ✅
- Image input (#29)
- Roles (#33)
- Conversation history (#34)
- DeepInfra provider (#44)
- Cost tracking (#50)
- Response caching (#53)
- Tool use / --tools flag (#54)
- MCP support
- Provider-specific defaults
- Better error messages
- Streaming improvements
- SDK settings and live model discovery (#118, v1.1.9)
- Shared Beads issue tracking setup (`f02af66`)
- Destination generation defaults in chat (#121, v1.1.10)
- Apple Intelligence and opt-in MCP agent loops (#120, v1.1.11)
- Decompose `src/index.ts` CLI monolith into focused `src/` modules and standardize error handling with typed `CliError` (#155)
- `--verbose` config/provider diagnostics
- Consistent `--help` for all subcommands (`init`, `models`, `config`, `session`, `cache`)
- `docs/architecture.md` documenting module boundaries, lifecycle, and security invariants

## Backlog 📋
- Enforce `bun run lint:check` (Biome) in CI (`.github/workflows/ci.yml`)
- Generate/sync shell completions (`src/completions.ts`) from Citty/Zod CLI metadata
- Verify and document `v1.1.x` go-live release and distribution checklist

## Notes
- Main branch: `main`
- Development: Feature branches + PR workflow
- All changes via PR
