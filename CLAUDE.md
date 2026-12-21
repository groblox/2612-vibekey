# CLAUDE.md — 2612-vibekey

## Overview

VibeKey: a LiberKey-inspired portable launcher + GitHub auto-updating package hub (Node.js + TypeScript, zero-build vanilla-JS UI, one runtime dependency: `yauzl`). See README.md; read HANDOFF.md for the current state and known problems, docs/ARCHITECTURE.md and docs/MANIFESTS.md for internals.

- `src/core/` — engine: `paths` (portable-root + path safety), `manifest` (types + validation), `github` (API client, ETag cache), `extract` (Zip Slip-safe zip, tar, dmg, msi), `engine` (install/update/rollback/remove/health), `inspect` (add-github detection), `launch`, `portowner` (which program holds a port), `catalog`, `gitguard`, `staticserve`, `installer` + `contain` (the `github-installer` type), `models` (large files found on the computer or downloaded), `voice` (speech to text), `convert` (files into other formats), `picture` (what is in a picture), `viewapp` (shared by the pages that run a model).
- `src/server/server.ts` — local HTTP API + static hosting (127.0.0.1:4490). `src/cli.ts` — `vibekey` CLI. `src/standalone.ts` — start of the packaged program. `ui/` — the launcher UI (no build step).
- `Catalog/starter.json` — 36 verified real projects (per-OS builds under `platforms`); `Catalog/mine.json` — the owner's own tools. Never add an entry without verifying it (`gh api repos/<o>/<r>/releases/latest`) and running `npm run test:live`.

## Commands

- `npm run check` — typecheck + build + full test suite (includes the Playwright UI smoke test; run `npx playwright install chromium` once).
- `npm run test:live` — read-only checks of the starter catalog against the real GitHub API.
- `npm start` / `VibeKey.cmd` (Windows) / `VibeKey.command` (macOS) — build and open the UI.
- `npm run test:install` — really install every catalog entry for this OS into a temp folder (a large download; installers and `mine.json` only when named).
- `npm run package` / `npm run test:package` — build the one-file product for this OS into `release/`, and try it in an empty folder.

## Rules

- Everything must stay portable: relative paths under `VIBEKEY_ROOT`, no registry, no writes outside the root. Validate any path that comes from a manifest or an archive with `assertRelativeSafe` / `resolveInside`.
- Tests use temporary roots and a mocked GitHub (`tests/helpers/mockgithub.ts`); never hit the network from the default suite.

## Workflow

- Work on feature branches and open PRs referencing `Closes #<issue>`.
- Run the test suite before opening a PR.
- GitHub Actions must cost nothing: the owner does not pay for it. The repository is public (since 2026-12-16), so standard runners are free; larger runners are not. Each pull request runs the `check` job (typecheck, build, tests) on Windows and macOS (since #40); a push to a branch with no open PR runs nothing. Test on this computer first. Real installs and the downloads are started by hand. A `v*` tag starts a full release run. If the repository is ever made private again, the monthly allowance is small and Mac minutes use it up ten times as fast, so ask the owner before a run.
