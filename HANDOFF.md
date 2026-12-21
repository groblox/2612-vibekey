# Handoff

State of VibeKey as of **2026-12-16**, with everything merged. Version 1.3.2 is released for Windows and macOS. For whoever picks this up next, person or coding agent.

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

- Release 1.0.0 ends at PR #24 and holds both programs. Release 1.1.0 adds Picture ID and Maps and was built on the development PC, so it holds only the Windows program; so do 1.2.0, which adds maps of single US states, 1.3.0, which installs what apps run on (#32) along with them, and 1.3.1, which stops offering llama.cpp on Intel Macs (#34). 1.3.2 holds both programs again, and fixes what the Mac runs found (#36).
- Catalogs: 36 entries in `starter.json`, 2 in `mine.json`, 5 templates in `examples-ben-vibe.json` (off).
- The repository is public since 2026-12-16, which is why CI costs nothing.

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
| Voice to text, `models` in manifests | #19 |
| One program file for Windows and one for macOS | #21 |
| Convert files; ImageMagick, Pandoc, LibreOffice; `.7z` and `.tar.xz` packages | #24 |
| Picture ID: names, questions, "show where" | #25 |
| CI runs only for releases and by hand | #26 |
| Maps page; phone apps recognised in Add from GitHub | #28 |
| Maps of US states | closes #30 |
| USB drives on a Mac: `._` files, disk images, uv; CI runs the tests on pull requests | #40, #42 |
| Repair, disk use and free space, apps for the drive's other system, profile import; another program on an app's port is no longer taken for the app | refs #39 |

## Decisions, and why

| Decision | Reason |
|---|---|
| Unsloth Studio removed | It took 6.6 GB before any model, too much for an outage kit. llama.cpp is about 110 MB on Windows |
| `github-installer` code kept | No entry uses it. It is tested, but it is dead weight, and parts are still specific to Unsloth (`contain.ts`, a size warning in `ui/app.js`): delete it if no vendor installer is wanted |
| llama.cpp not offered on Intel Macs | Upstream stopped building for them on 2026-12-11 (ggml-org/llama.cpp#34402). Picture ID keeps its own pinned copy, which still covers them |
| llama.cpp, Vulkan build on Windows | One small download for any GPU or the CPU; the CUDA builds are several times larger |
| `buildTagAsset` | llama.cpp's stable releases hold only the tag of a build; the builds themselves are pre-releases that change many times a day |
| Kiwix's server, not Kiwix Desktop | Desktop 2.5.1 cannot display current map files ("requires Fetch API") |
| Maps from Kiwix, not MAPS.ME or Organic Maps | Those are phone apps: MAPS.ME's repository (`mapsme/omim`) is source code last changed in 2022, and Organic Maps publishes only an Android file. Kiwix has ready files and a program we already install. Its weak points: no single US states, no streets in the search, no directions |
| US states from Geofabrik, shown by MapLibre in our own page | Ready files per state, 4 to 820 MB. Cutting states out of Kiwix's or Protomaps' world file would need more code or another program. Having the tiles ourselves also gives a search for streets and places |
| calibre from its MSI via `msiexec /a` | Its portable installer rejects paths as long as ours; an administrative install registers nothing |
| `download` type | Kiwix tools and TestDisk are not on GitHub releases |
| Personal tools in `mine.json` | One repository is private; CI and the live test skip them |
| UI looks like Launchpad's Paper skin | The owner's preference. Colours and type come from its `paper.css`; the pictures are drawn once, not animated, to spare the battery |
| UI not rewritten in Rust (Tauri) | It would show the same HTML. Start-up is 80 ms, and the one stall was a synchronous disk walk, since fixed. It would make the download about 10 MB instead of 40, at the price of rewriting the tested engine |
| The product is Node's own "single executable", not Electron | One file, about 100 MB unpacked, nearly all of it Node; our code and page are under 1 MB. Electron would be larger and is a folder of files on Windows |
| The packaged program ends with its window | It has no console or tray icon, so nobody could see that it was still running. `GET /api/window` is how it knows |
| No Windows console, so terminal output needs a pipe | A program is either a window or a console program; a double-click must not open a black box |
| Parakeet Ultra for speech, not Whisper or Apple's | As accurate as Whisper large-v3-turbo and seven times faster on a processor alone (below), and the same on Windows and Mac. Apple's needs macOS 26 and a native app, so it cannot serve Windows at all |
| sherpa-onnx to run it | Small prebuilt programs for all three systems. whisper.cpp publishes none for the Mac |
| Models in `Data/`, not `Apps/` | Updates and rollbacks of the program would otherwise copy or lose 670 MB |
| Convert files drives five known tools | No single program covers pictures, video, documents and e-books well. Each is downloaded only when a conversion needs it, so VibeKey itself does not grow |
| Qwen3.5 2B for pictures, not SAM 3 | SAM 3, which Spirula Studio uses, outlines a thing you name. It cannot say what a picture shows. On eight pictures Qwen's boxes were about as good, so one model does both jobs |
| The 2B size, not 4B or 9B | Larger ones were no better at names (below), and the 2B is the only one usable without a graphics card |
| Picture ID has its own pinned llama.cpp | The llama.cpp entry updates often, and its users may not have it installed. The second copy is small |
| Picture ID is not in the Power Kit | 2 GB for something that is often wrong about plants and mushrooms does not belong in an emergency kit |
| Macs convert pictures with the system's `sips` | ImageMagick's "portable" Mac build looks for `libomp` in Homebrew's folder and does not start without it. CI found this |
| LibreOffice from its download archive, pinned | The normal address loses a version as soon as the next one is out |
| No UI build step, one runtime dependency | Keeps the folder small and easy to repair offline |

### Speech models compared

Words wrong per 100, on 42 minutes of public English recordings, using only the processor of the development PC. Lower is better. The sets are small, so differences of a point or so mean little.

| Model | Read aloud | Meetings | Earnings calls | Long talks | Speed |
|---|---|---|---|---|---|
| **Parakeet Ultra** (int8) | 3.4 | 8.0 | 12.1 | 6.4 | 9.3× real time |
| Parakeet v3 (int8) | 4.2 | 9.2 | 12.9 | 6.6 | 9.1× |
| Parakeet Redux | 5.5 | 9.4 | 14.5 | 9.8 | 9.6× |
| Whisper large-v3-turbo (q5_0) | 3.5 | 12.7 | 10.1 | 5.6 | 1.4× |

Apple's model was not tested here: it needs a Mac.

### Picture models compared

Right names out of 35 research-grade iNaturalist photos (plants, animals, mushrooms; the species has to match) and 17 Wikipedia photos of objects, dishes and landmarks. Seconds per picture are on an RTX 4070 Ti.

| Model | Species | Things | Seconds |
|---|---|---|---|
| **Qwen3.5 2B** (Q4_K_M) | 15 | 14 | 0.4 |
| Qwen3.5 4B | 14 | 14 | 1.3 |
| Qwen3.5 9B (Q6_K) | 16 | 15 | 2.3 |
| LFM3-VL 2B | 9 | 11 | |
| MiniCPM-V 4.7 1B | 6 | 14 | |
| Gemma 4 E4B | 6 | 9 | |

On the processor alone the 2B takes about 19 seconds and the 4B 28. A model made for species, such as BioCLIP 2, should do much better on nature; that was not tried.

## What has been verified

**Automated:** 400 tests pass with 3 skipped on the development PC. The live test (101 checks) passed.

**On GitHub's Macs, 2026-12-16:** the tests (402 pass, 1 skipped); a real install of every public tool on Apple silicon and Intel, with 107 conversions on each, Picture ID answering a question and speech to text transcribing; ripgrep-all finding words inside a PDF on both; the program built, and tried on both. CI passed in full for #24: the tests on three systems, and on Windows and both kinds of Mac a real install of every public tool and over 100 real conversions each.

**CI did not run for Picture ID (#25).** GitHub refused to start the jobs because of a payment problem or spending limit on the account. Its tests and its real install, download included, passed on the development PC only. The same goes for Maps (#28).

**By hand, on one Windows 11 PC:**

- Kiwix: a real country map displayed, with no requests to other hosts.
- llama.cpp: installed, launched and answered a chat request with a tiny test model; its device list showed the graphics card.
- Maps: a fresh folder, Kiwix installed on the way, the Andorra map (125 MB) stopped, continued after a reload, opened and searched. The United States map was only started.
- Maps of states: Alabama, DC, Rhode Island and Connecticut downloaded and opened; streets, hospitals and towns found; the two neighbours joined without a seam.
- calibre, TestDisk, QPhotoRec, Jardin, thermal printer status: started. Jardin's page rendered.
- Voice to text: a fresh install from the launcher, reuse of a model placed in a Hugging Face cache, an MP3, an MKV, a simulated microphone, stopping, copying and subtitles.
- Convert files: 119 conversions, every format offered for 16 kinds of sample, and an iPhone-type HEIC picture. Each result was recognised by its first bytes; a handful were opened and read.
- Picture ID: install with the model already on the computer, naming, a question, marking two fawns, a HEIC file, on the graphics card and on the processor alone.
- What apps run on, with only Windows itself on `PATH`, uv kept offline and the whole folder moved first: Angry IP Scanner opened its window on VibeKey's Java although the PC has Java 8; GPStitch and MeshCore CLI started; Jardin served its page.
- The packaged `VibeKey.exe`: start, install, second start, Quit, and ending 12 seconds after its Edge window was closed.
- Uninstall kept `Data/`.
- Registry, user environment variables and profile folders compared before and after for the #11 tools: no new entries.

**Never verified:**

- Maps on any Mac, and the Picture ID and Voice to text pages in the packaged Mac program.
- The Rosetta question on an Apple silicon Mac that does not have Rosetta yet.
- A video rendered by GPStitch.
- A map above 4 GB, and the warning for FAT32 drives.
- The #39 fixes on a real USB drive on a Mac. CI installed calibre, Meshtastic Web, MeshCore CLI and ripgrep-all on disk images formatted like one, but macOS made no `._` files there, so only the unit tests cover those. #39 stays open until someone tries it.
- Repair and "Also on this drive" on a real drive moved between Windows and a Mac.
- The busy-port check with a real catalog app. The tests ask Windows and macOS about a server of their own.
- Anything on a Mac by a person. CI checks installation, not use.
- Recovering files or repairing a partition.
- Printing on paper through VibeKey's copy of the printer tool.
- Running from a USB drive moved between computers.
- Running the whole kit with the network off.
- Voice to text with a real microphone, and in languages other than English.
- Convert files with old or complicated Office documents, DRM-free store e-books, or each make of camera RAW file.
- Unpacking `.7z` on an early Windows 10, whose `tar` may not know the format. ImageMagick is the only entry that needs it.
- Which device llama.cpp actually computed on.
- Whether the tools from before #11 write outside the folder.

## Known problems

Roughly in order of how much they would hurt.

1. **The programs are not signed**, so Windows and macOS warn on first start. Removing that needs a paid Apple Developer account and a Windows code-signing certificate.
2. **A server VibeKey cannot connect to the app is called another program** (`portowner.ts`): one started by hand from outside the app's folder, or one that hands its port to a service elsewhere, such as Docker. The launch stops and gives the address to open.
3. **Pinned downloads age silently.** Nothing reports a newer Kiwix, TestDisk, Xpdf, LibreOffice, sherpa-onnx or Picture ID's llama.cpp, or a newer Node.js for the product (`scripts/package.mjs`).
4. The macOS TestDisk and PhotoRec builds are Intel only and will stop working if Rosetta goes away.
5. `package.json` says MIT but there is no `LICENSE` file, and the repository is now public.
6. **Health looks at the program that is started, not at every file.** A missing library is not noticed; Repair puts it back all the same.

## Possible next steps

- Record the files and sizes of each install, so that health can find any missing one.
- Next release: raise the version in `package.json` and push a tag such as `v1.4.0`. CI builds and tests both programs and attaches them to a GitHub release. To release by hand without starting a run, put `[skip ci]` in the message of the commit that gets the tag.
- Countries from Geofabrik too, for their better search and to make Kiwix unnecessary for maps: it has the same files for other countries. Letters other than Latin would have to be added to `ui/vendor/fonts/`.
- Searching for a house number: the map files have the numbers without their street.
- A species model behind Picture ID for plants and animals.
- Delete or keep the `github-installer` code.
- Run the offline rehearsal in the README on the real drive, on Windows and on a Mac.
- Delete merged branches, and any local git worktrees still on them.

## Working on it

- Branch, run `npm run check`, and open a pull request that says `Closes #<issue>`. CI runs the tests on Windows and macOS for each pull request.
- **CI has to stay free.** It is while the repository is public. While it was private, about 130 jobs on pull requests used up a month's allowance in December 2026, and GitHub then refused every job. Start one by hand for real installs on a Mac, for example `gh workflow run ci.yml --ref <branch> -f what=installs -f os=macos-latest -f apps=picture-id`.
- The default tests never touch the network. Keep it that way.
- Test real installs in a throwaway root (`--root` or `new Engine({ root })`), not in your working copy.
- After launching things in a test, close the terminal windows too, or the folder cannot be deleted.
- TestDisk and PhotoRec raise an administrator prompt. `__COMPAT_LAYER=RunAsInvoker` suppresses it for a version check.
- Some tests are skipped on Windows (symlinks, disk images), so a mistake there appears only in CI.
- llama.cpp and calibre release often, so `test:live` can start failing because a file was renamed upstream. Update the pattern and the snapshot in `tests/assets.test.ts`.
- `install-smoke` downloads every public tool, so a slow or unavailable upstream can fail a run that did not cause it.
