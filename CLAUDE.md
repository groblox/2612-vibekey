# CLAUDE.md — 2612-vibekey

## Overview

VibeKey: a LiberKey-inspired portable launcher + GitHub auto-updating package hub (Node.js + TypeScript, zero-build vanilla-JS UI, one runtime dependency: `yauzl`). See README.md.

- `src/core/` — engine: `paths` (portable-root + path safety), `manifest` (types + validation), `github` (API client, ETag cache), `extract` (Zip Slip-safe zip), `engine` (install/update/rollback/remove/health), `inspect` (add-github detection), `launch`.
- `src/server/server.ts` — local HTTP API + static hosting (127.0.0.1:4490). `src/cli.ts` — `vibekey` CLI. `ui/` — the launcher UI (no build step).
- `Catalog/starter.json` — 23 verified real GitHub projects (per-OS builds under `platforms`). Never add an entry without verifying it (`gh api repos/<o>/<r>/releases/latest`) and running `npm run test:live`.

## Commands

- `npm run check` — typecheck + build + full test suite (includes the Playwright UI smoke test; run `npx playwright install chromium` once).
- `npm run test:live` — read-only checks of the starter catalog against the real GitHub API.
- `npm start` / `VibeKey.cmd` (Windows) / `VibeKey.command` (macOS) — build and open the UI.
- `npm run test:install` — really install every catalog entry for this OS into a temp folder (~1 GB).

## Rules

- Everything must stay portable: relative paths under `VIBEKEY_ROOT`, no registry, no writes outside the root. Validate any path that comes from a manifest or an archive with `assertRelativeSafe` / `resolveInside`.
- Tests use temporary roots and a mocked GitHub (`tests/helpers/mockgithub.ts`); never hit the network from the default suite.

## Workflow

- Work on feature branches and open PRs referencing `Closes #<issue>`.
- Run the test suite before opening a PR.
