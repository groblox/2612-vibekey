# Handoff

State of VibeKey as of **2026-12-13**, with pull requests #13, #17, #18 and the voice one stacked on each other and not yet merged. For whoever picks this up next, person or coding agent.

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

- `main` ends at PR #11. Merge the open pull requests in order, oldest first; each is based on the one before.
- Catalogs: 28 entries in `starter.json`, 2 in `mine.json`, 5 templates in `examples-ben-vibe.json` (off).
- The repository is private.

| Change | PR |
|---|---|
| Launcher, engine, CLI, UI | #1 |
| Git update and rollback never discard local edits | #4 |
| Per-package health checks | #5 |
| macOS support, outage tools | #7 |
| Power Kit view; `github-installer` type (built for Unsloth Studio) | #9 |
| Kiwix, calibre, PhotoRec, TestDisk, My tools; `download` type; llama.cpp in place of Unsloth | #11 |
| README, architecture and manifest reference, this file | #13 |
| Review fixes: settings kept on uninstall and rollback, no stalls, no stale builds | #17 |
| Paper look, app pages, Update all | #18 |
| Voice to text, `models` in manifests | closes #16 |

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
| UI looks like Launchpad's Paper skin | The owner's preference. Colours and type come from its `paper.css`; the pictures are drawn once, not animated, to spare the battery |
| UI not rewritten in Rust (Tauri) | It would show the same HTML. Start-up is 80 ms, and the one stall was a synchronous disk walk, since fixed. It would only save shipping Node |
| Parakeet Ultra for speech, not Whisper or Apple's | Fewest mistakes of the models tested (below), fast on a processor alone, and the same on Windows and Mac. Apple's needs macOS 26 and a native app, so it cannot serve Windows at all |
| sherpa-onnx to run it | Small prebuilt programs for all three systems. whisper.cpp publishes none for the Mac |
| Models in `Data/`, not `Apps/` | Updates and rollbacks of the program would otherwise copy or lose 670 MB |
| No UI build step, one runtime dependency | Keeps the folder small and easy to repair offline |

## What has been verified

**Automated:** 328 tests pass with 3 skipped on the development PC; CI runs them on three systems. The live test (81 checks) passed. CI installed every public tool on Apple Silicon, Intel Mac and Windows runners on the last pull request.

**By hand, on one Windows 11 PC:**

- Kiwix: a real country map displayed, with no requests to other hosts.
- llama.cpp: installed, launched and answered a chat request with a tiny test model; its device list showed the graphics card.
- calibre, TestDisk, QPhotoRec, Jardin, thermal printer status: started. Jardin's page rendered.
- Voice to text: a fresh install from the launcher, reuse of a model placed in a Hugging Face cache, an MP3, an MKV, a simulated microphone, stopping, copying and subtitles.
- Uninstall kept `Data/`.
- Registry, user environment variables and profile folders compared before and after for the #11 tools: no new entries.

**Never verified:**

- Anything on a Mac by a person. CI checks installation, not use.
- Recovering files or repairing a partition.
- Printing on paper through VibeKey's copy of the printer tool.
- Running from a USB drive moved between computers.
- Running the whole kit with the network off.
- Voice to text with a real microphone, and in languages other than English.
- Which device llama.cpp actually computed on.
- Whether the tools from before #11 write outside the folder.

## Known problems

Roughly in order of how much they would hurt.

1. **A busy port is mistaken for the app** (`launch.ts`): if anything answers on `openUrl`, that page is opened.
2. **Pinned downloads age silently.** Nothing reports a newer Kiwix, TestDisk or sherpa-onnx.
3. The macOS TestDisk and PhotoRec builds are Intel only and will stop working if Rosetta goes away.
4. `package.json` says MIT but there is no `LICENSE` file.

## Possible next steps

- Delete or keep the `github-installer` code.
- Run the offline rehearsal in the README on the real drive, on Windows and on a Mac.
- Delete merged branches, and any local git worktrees still on them.

## Working on it

- Branch, open a pull request that says `Closes #<issue>`, and let CI finish. Pull requests also run real installs.
- The default tests never touch the network. Keep it that way.
- Test real installs in a throwaway root (`--root` or `new Engine({ root })`), not in your working copy.
- After launching things in a test, close the terminal windows too, or the folder cannot be deleted.
- TestDisk and PhotoRec raise an administrator prompt. `__COMPAT_LAYER=RunAsInvoker` suppresses it for a version check.
- Some tests are skipped on Windows (symlinks, disk images), so a mistake there appears only in CI.
- llama.cpp and calibre release often, so `test:live` can start failing because a file was renamed upstream. Update the pattern and the snapshot in `tests/assets.test.ts`.
- `install-smoke` downloads every public tool, so a slow or unavailable upstream can fail a pull request that did not cause it.
