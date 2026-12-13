# Handoff

State of VibeKey as of **2026-12-13**, after PR #11. For whoever picks this up next, person or coding agent.

## Start here

1. [README.md](README.md): what it does and how it is used.
2. [CLAUDE.md](CLAUDE.md): the project's rules. They apply to people too.
3. [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) and [docs/MANIFESTS.md](docs/MANIFESTS.md).

```sh
npm install
npx playwright install chromium
npm run check          # must pass before a pull request
npm run test:live      # must pass after any change to Catalog/starter.json
```

## Where things stand

- `main` holds everything. No pull requests or issues were open before the one that added this file.
- Catalogs: 27 entries in `starter.json`, 2 in `mine.json`, 5 templates in `examples-ben-vibe.json` (off).
- The repository is private.

| Change | PR |
|---|---|
| Launcher, engine, CLI, UI | #1 |
| Git update and rollback never discard local edits | #4 |
| Per-package health checks | #5 |
| macOS support, outage tools | #7 |
| Power Kit view; `github-installer` type (built for Unsloth Studio) | #9 |
| Kiwix, calibre, PhotoRec, TestDisk, My tools; `download` type; llama.cpp in place of Unsloth | #11 |

## Decisions, and why

| Decision | Reason |
|---|---|
| Unsloth Studio removed | It took 6.6 GB before any model, too much for an outage kit. llama.cpp is about 110 MB on Windows |
| `github-installer` code kept | No entry uses it. It is tested, but it is dead weight, and parts are still specific to Unsloth (`contain.ts`, a size warning in `ui/app.js`): delete it if no vendor installer is wanted |
| llama.cpp, Vulkan build on Windows | One small download for any GPU or the CPU; the CUDA builds are several times larger |
| `buildTagAsset` | llama.cpp's stable releases hold only the tag of a build; the builds themselves are pre-releases that change many times a day |
| Kiwix's server, not Kiwix Desktop | Desktop 2.5.1 cannot display current map files ("requires Fetch API") |
| calibre from its MSI via `msiexec /a` | Its portable installer rejects paths as long as ours; an administrative install registers nothing |
| `download` type | Kiwix tools and TestDisk are not on GitHub releases |
| Personal tools in `mine.json` | One repository is private; CI and the live test skip them |
| No UI build step, one runtime dependency | Keeps the folder small and easy to repair offline |

## What has been verified

**Automated:** 299 tests pass with 4 skipped on the development PC; CI runs them on three systems. The live test (78 checks) passed. CI installed every public tool on Apple Silicon, Intel Mac and Windows runners on the last pull request.

**By hand, on one Windows 11 PC:**

- Kiwix: a real country map displayed, with no requests to other hosts.
- llama.cpp: installed, launched and answered a chat request with a tiny test model; its device list showed the graphics card.
- calibre, TestDisk, QPhotoRec, Jardin, thermal printer status: started. Jardin's page rendered.
- Uninstall kept `Data/`.
- Registry, user environment variables and profile folders compared before and after for the #11 tools: no new entries.

**Never verified:**

- Anything on a Mac by a person. CI checks installation, not use.
- Recovering files or repairing a partition.
- Printing on paper through VibeKey's copy of the printer tool.
- Running from a USB drive moved between computers.
- Running the whole kit with the network off.
- Which device llama.cpp actually computed on.
- Whether the tools from before #11 write outside the folder.

## Known problems

Roughly in order of how much they would hurt.

1. **Uninstall deletes `persist` files** (`Engine.remove`). The message says `Data/` was kept, which is true, but Flow Launcher's `UserData/` lives in the app folder and is lost.
2. **A separate root never receives catalog changes** (`ensureRoot` copies only missing files). A new tool or version does not appear until the file is copied by hand.
3. **Launchers run stale builds** after `git pull` (`VibeKey.cmd`, `VibeKey.command` build only when `dist/` is missing).
4. **Uninstalling a running app** fails with a raw `EPERM` from Node. On Windows the terminal window alone is enough to block it.
5. **A busy port is mistaken for the app** (`launch.ts`): if anything answers on `openUrl`, that page is opened.
6. **Pinned downloads age silently.** Nothing reports a newer Kiwix or TestDisk.
7. The card button for a tool with no repository is labelled **GitHub** and opens its website (`githubUrl` in `ui/app.js`).
8. The macOS TestDisk and PhotoRec builds are Intel only and will stop working if Rosetta goes away.
9. `package.json` says MIT but there is no `LICENSE` file.

## Possible next steps

- Fix problems 1–3; each is small.
- Delete or keep the `github-installer` code.
- Run the offline rehearsal in the README on the real drive, on Windows and on a Mac.
- Delete merged branches, and any local git worktrees still on them.

## Working on it

- Branch, open a pull request that says `Closes #<issue>`, and let CI finish. Pull requests also run real installs.
- The default tests never touch the network. Keep it that way.
- Test real installs in a throwaway root (`--root` or `new Engine({ root })`), not in your working copy.
- After launching things in a test, close the terminal windows too, or the folder cannot be deleted.
- TestDisk and PhotoRec raise an administrator prompt. `__COMPAT_LAYER=RunAsInvoker` suppresses it for a version check.
- Some tests are skipped on Windows (`.tar.bz2`), so a mistake there appears only in CI.
- llama.cpp and calibre release often, so `test:live` can start failing because a file was renamed upstream. Update the pattern and the snapshot in `tests/assets.test.ts`.
- `install-smoke` downloads every public tool, so a slow or unavailable upstream can fail a pull request that did not cause it.
