# Architecture

How VibeKey is put together. For the manifest format see [MANIFESTS.md](MANIFESTS.md); for the state of the project see [HANDOFF.md](../HANDOFF.md).

## Shape

```
ui/ (vanilla JS)  ──HTTP──▶  src/server/server.ts ─┐
                                                   ├─▶ src/core/engine.ts ─▶ disk, GitHub, downloads
src/cli.ts ────────────────────────────────────────┘          │
                                                   src/core/launch.ts ─▶ processes, browser
```

The server and the CLI are thin front ends over one `Engine`. All state is files under the root; there is no database and no daemon.

| File | Responsibility |
|---|---|
| `standalone.ts` | Start of the packaged program (below) |
| `core/engine.ts` | Catalog view, install, update, repair, rollback, remove, health, disk use, other systems on the drive, profile export/import |
| `core/manifest.ts` | Manifest types, validation, per-platform merge, `{placeholder}` expansion |
| `core/catalog.ts` | Loads `Catalog/*.json` and `Catalog/user/*.json` |
| `core/launch.ts` | Starts programs, terminals, browser pages |
| `core/portowner.ts` | Which program holds a port, and whether it is the app's |
| `core/github.ts` | API client with ETag cache, token handling, downloads |
| `core/extract.ts` | zip, tar (gz, bz2, xz), 7z, dmg, msi, gzip; all the archive safety rules |
| `core/models.ts` | Large model files: finding copies on the computer, checking and listing them |
| `core/voice.ts` | Speech to text |
| `core/picture.ts` | What is in a picture |
| `core/maps.ts` | Offline maps: the list, resumable downloads, showing them |
| `core/tiles.ts` | Maps of US states: tiles out of `.mbtiles` files, joining them, the search list |
| `core/viewapp.ts` | Shared by `voice.ts` and `picture.ts`: is the package behind a page complete, and where its files go |
| `core/convert.ts` | Files into other formats: which tool does what, and running it |
| `core/paths.ts` | Root detection, folder layout, path safety |
| `core/drive.ts` | Free space, the drive's format and what that cannot do |
| `core/gitguard.ts` | Keeps local edits safe on git update and rollback |
| `core/inspect.ts` | "Add from GitHub": guesses a manifest from a repository |
| `core/staticserve.ts` | Static file serving and the per-app localhost servers |
| `core/state.ts` | `.vibekey.json` and the update cache |
| `core/config.ts` | `config.json` |
| `core/proc.ts` | Process helpers |
| `core/glob.ts` | Asset-name and file globbing |
| `core/installer.ts`, `core/contain.ts` | The `github-installer` type: running a vendor's script inside the root. No shipped entry uses it |

## The root

`--root`, else `VIBEKEY_ROOT`, else the program folder. `ensureRoot` creates the folders and copies bundled `Catalog/*.json` files that are not already there.

Installed programs are specific to an OS and CPU, so there is one apps folder for each: `Apps/`, `Apps-mac/`, `Apps-mac-intel/`. `Data/`, `Catalog/` and `config.json` are shared.

## The packaged program

`npm run package` (`scripts/package.mjs`) bundles `src/standalone.ts` into one script and puts it, `ui/`, `Catalog/` and the licences into a pinned, checksum-verified Node.js with Node's own `--build-sea`. On Windows the copy of Node first gets our icon and is marked as a window program. On macOS it is done for both processors and joined with `lipo`, then signed ad hoc, which Apple processors require. After changing `assets/icon.svg`, run `node scripts/icons.mjs`.

When it starts, it:

1. uses `VibeKeyFiles` next to itself as the root (`--root` and `VIBEKEY_ROOT` still win), and refuses to run from a place whose contents vanish: the Windows temp folder, or the hidden copy macOS runs a freshly downloaded app from;
2. unpacks the page and catalogs to `Data/.vibekey/program/`, once per version;
3. runs the same `ui` command as the CLI, on the next free port if 4490 is taken. If this very folder is already being served, it only opens a window;
4. ends 12 seconds after the last window closes, unless a job is running or a web app was opened from it.

On macOS it starts a detached copy of itself and leaves, since opening an app that is already running does nothing.

## Catalog

Each `Catalog/*.json` is `{ name, description, entries: [manifest] }` and can be switched on or off; names starting `examples-` are off unless enabled. `Catalog/user/*.json` holds one manifest each and overrides a catalog entry with the same id. An invalid entry is reported and skipped, never fatal. `forPlatform` merges the right `platforms` override and drops entries with no build for this system.

An installed app keeps a copy of its manifest in `.vibekey.json`, so it can still be launched if the catalog changes.

## Install pipeline

0. Install what it `needs` (Java, Node.js, uv…), if that is not here yet.
1. **Resolve** the version (table below).
2. **Build** into `Apps/.staging/<id>-<random>/`: download, verify size and SHA-256 (size only, with a warning, if no checksum is published or pinned), unpack, or fetch the repository and run `setup`.
3. Copy `persist` paths into the new one, from the current install or, after an uninstall, from `Data/<id>/.persist/`.
4. Write `.vibekey.json`.
5. **Swap**: the current folder moves to `Apps/.rollback/<id>/`, the new one takes its place. A failure restores the old one. Renames are retried, because Windows scanners briefly hold files.

Once the server has said how large a download is, and before anything is written, it is refused when the drive has less than twice that free. The estimate is low for files that pack well; a drive that fills up anyway is reported in plain words and leaves the installed version as it was.

Downloads have no overall time limit; they stop after 60 seconds without data. Operations on one app are serialized within a process. `config.json` is re-read before each change, because the UI and the command line may both be open. Staging folders older than an hour are removed at start-up.

| Type | Version | "Update available" when |
|---|---|---|
| `github-release` | latest release tag | the tag differs |
| `github-release` with `buildTagAsset` | tag of the latest stable release; files come from the build it names | the stable tag differs |
| `github-repo`, releases | release tag | the tag differs |
| `github-repo`, branch | `branch@sha7` | the commit differs |
| `download` | `version` in the manifest | the **catalog's** version differs from the installed one |
| `download-list` | highest version in the project's checksum list | the version differs |
| `github-installer` | release tag | the tag differs |
| `local-app` | n/a | never |

Unpacking depends on the file name: `.zip`, `.tar`, `.tar.gz`; `.tar.bz2` (turned into a plain tar by `bunzip2`, or on Windows by its own `tar.exe`, then unpacked under the same rules); `.dmg` (Mac only); `.msi` (Windows only, `msiexec /a`, which lays out files and registers nothing); anything that is not an archive is copied as a single executable.

**Models** (`models.ts`) are put in `Data/<id>/models/` before the program is swapped in, so "installed" means it works offline. They are verified, copied from another app's folder, or downloaded. Looking is read-only, limited to known folders, six levels and 20,000 entries each. Health compares sizes; an install compares hashes and repairs.

**Rollback** swaps the current and `.rollback` folders, so running it again goes forward. `persist` paths are exchanged between the two: the newest stay in use and the older copy stays in `.rollback`. For git installs it moves to the previous commit instead.

**Repair** runs the same pipeline for an app that is already installed. Installing or updating an app that health calls repairable does the same.

- Same version: the damaged copy is thrown away and an older one in `.rollback` stays. Files the fresh copy does not have are carried over, because many programs keep settings beside themselves without a `persist` path. Files that came with the program are always the fresh ones.
- A newer version came out: it is an ordinary update, and the damaged copy goes to `.rollback`.
- `.vibekey.json` cannot be read, so the version is unknown: as for the same version, but programs and libraries are not carried over. A folder with a `.git` in it goes to `.rollback` whole.
- Git installs: missing tracked files are checked out and `setup` runs again. Files that are there are not touched.

**Clean** deletes `.rollback` copies, except one that is all there is of an app or holds newer `persist` files than the version in use.

**Other systems.** `elsewhere()` reads the `.vibekey.json` files in the other apps folders and lists what is not installed here and has a build for this system. Packages that are only there because another one needs them are left out.

**Profiles.** Import checks every part of the file, adds the manifests in it, and never replaces a user manifest that differs. It installs nothing unless the command line says `--install`.

**Health** writes nothing and stays off the network. Finding the drive's format starts PowerShell or `mount`, so it is only done for the Portable folder dialog (`?fresh`) and the `health` command.

**Needs.** What an app runs on is an installed package of its own, shared by all apps that name it. `appEnv` puts its program's folder first on `PATH` and applies its `env`, for setup as well as launch, so nothing on the computer is used or changed. `needs` is read from the catalog rather than from the copy made at install: apps installed before an entry gained it only show **Add …** on their page. Remove refuses while another installed app names the package.

Python apps run through uv. Its Python, its package cache and each app's environment are in `Data/<id>/.cache`, `.cache-mac` or `.cache-mac-intel`: systems share `Data/` but cannot share those. When the portable folder has moved, uv rebuilds the environment from its cache at the next launch, without internet.

**Remove** refuses while one of the app's programs is running (Windows: an `.exe` that cannot be opened for writing). It moves the folder into staging in one step before deleting, so a failure never leaves half an app. `Data/<id>/` is kept unless purging, and `persist` paths go to `Data/<id>/.persist/`.

## Git installs

`gitguard.ts` holds the rule: **local edits are never discarded**. Update is fetch plus fast-forward; a modified tracked file, or an untracked file that would be overwritten, makes update and rollback refuse and list the files. `persist` paths are carried across. `git reset --hard` is never used. If `setup` fails, the checkout returns to where it was.

## Launching

| `launch.kind` | Behaviour |
|---|---|
| `exe` | Find the file by glob in the app folder and start it. `console: true` opens a terminal that stays open. `.app` bundles go through `open` |
| `command` | A bare command such as `npm`, run in the app folder |
| `static` | Served at `/app/<id>/` under a `sandbox` CSP, or with `isolated: true` on its own port |
| `url` | Open in the browser |
| `view` | A page of the launcher that drives the program at `path` (Voice to text, Picture ID) |

- With `openUrl`, a page that already answers is just opened, so a second server is not started. Otherwise VibeKey starts the program and opens the page when it answers.
- An answer alone does not say whose page it is, so VibeKey asks the system who listens on the port (`netstat` and the process list on Windows, `lsof` and `ps` on a Mac). It is the app's when that program runs from the app's folder or data folder, or names one of them on its command line, or descends from a process VibeKey started for the app (noted in `Data/.vibekey/started/`, until the computer restarts). Otherwise the launch stops and names the other program. When the system cannot say, the page is opened.
- The environment is the launcher's own, plus `VIBEKEY_*`, plus the manifest's `env`.
- `workdir: "data"` starts the program in `Data/<id>/`, and an argument such as `*.zim` becomes the matching file names.
- On a Mac, console programs run through a generated `Data/<id>/launch.command`, because Terminal does not inherit the environment. Only variables that differ from the launcher's are written into it, so tokens are not saved.
- Such a script for an Intel-only program on Apple silicon first checks for Rosetta and, if it is missing, starts Apple's installer for it.
- On Windows, console programs run via `start … cmd /k`, which also raises the administrator prompt for programs that ask for it. That window keeps the app folder busy until it is closed.

Ports: launcher 4490; isolated static apps 4600–4899 (stable per app, so browser storage persists); Kiwix 8791, llama.cpp 8792, Jardin 8793.

## Voice to text

`voice.ts` runs sherpa-onnx's `sherpa-onnx-vad-with-offline-asr`: a small model cuts the recording at pauses and Parakeet turns each piece into text, so memory use does not grow with length (about 1 GB). One recording at a time.

- The browser decodes the file or microphone recording to 16 kHz mono WAV (`ui/voice.js`) and posts it. What it cannot decode is sent as it is and goes through FFmpeg, which may only open local files.
- The recording sits in `Data/<id>/.tmp/` and is deleted when done. Leftovers from a crash go after a day. Transcripts stay in memory only.
- The program is started in `Data/<id>` with relative paths, because it does not handle every character a root path may contain.
- It buffers its output when piped, so text and progress arrive in steps of about 4 KB.

## Picture ID

`picture.ts` starts llama.cpp's `llama-server` with a vision model and asks it over HTTP. Loading the model takes seconds, so the server is kept for five minutes after the last question, then ended. One question at a time, and each stands alone: the model does not see earlier answers.

- It listens on a free port of `127.0.0.1` with a random key, has no chat page, and runs with `--offline`.
- If it ends while loading or answering, it is started once more on the processor alone. That covers too little graphics memory and bad drivers.
- It is ended before its package is installed, updated, rolled back or removed, because Windows locks a running program. If VibeKey is killed, the server empties its own memory a minute later than it would have been ended.
- The page sends a JPEG of at most 1024 dots across for a name and 1600 for a question, since time grows with size. Kinds the browser cannot read go through `convert.ts` first.
- "Show where" asks for boxes as JSON, in steps of a thousandth of the picture. `parseBoxes` also copes with an answer that was cut off.

## Maps

There are two sources. Countries and larger areas are Kiwix's `.zim` files; US states are Geofabrik's `.mbtiles` (vector tiles in the Shortbread layers, one SQLite file per state).

**Countries.** `maps.ts` reads the folder listing at `download.kiwix.org/zim/maps/`, keeps the newest file per place, and stores the listing in `Data/.vibekey/cache/maps.json` for twelve hours and for when there is no internet. File names from the listing and from requests must match one strict pattern.

- A download goes to `<file>.zim.part` and continues with a `Range` request. A broken connection is tried again up to five times in a row without progress; stopping keeps the part. The SHA-256 published beside the file is fetched first and compared at the end, then the file gets its real name. Older editions of the place are deleted after that.
- **Open** runs its own `kiwix-serve` with only the maps, on a free port, without a window. It is started again on the same port when there is a new map, and ended before a map is deleted or Kiwix is changed. `--attachToProcess` ends it if VibeKey is killed.
- Once a map was opened, the packaged program does not end with its window, as with web apps: the map may still be in use in the browser.
- The Kiwix entry of the catalog is separate and serves everything in `Data/kiwix/` on port 8791.

**US states.**

- The list is part of the program (`STATES`), so it needs no internet. The file is named after its `Last-Modified` time, because Geofabrik makes new ones every day. `If-Range` keeps a continued download from mixing two editions. No checksum is published; SQLite's own page count is compared with the size. After four months an update is offered.
- Alaska is left out: it crosses the date line, so its file holds a band around the whole earth, 28 GB.
- `tiles.ts` reads the files with `node:sqlite`, which is why Node.js 22.13 is needed. Where several states have the same tile, their layers are joined into one.
- The search list is made after the download, in about 12 seconds for Alabama, and kept beside the map as `<map>.search` (SQLite FTS5, about a seventh of the map's size). If it is missing, it is made when someone searches. Work is done in small steps so that the launcher keeps answering.
- `map.html` shows them with MapLibre. It holds `/api/window` open, so the packaged program stays until the map is closed.
- `ui/vendor/` holds MapLibre, two styles and the icons of VersaTiles, and Noto Sans for Latin letters (3.6 MB). `node scripts/vendor-map.mjs` renews it. Versions are at the top of that script.

## Convert files

`convert.ts` holds one table, `RULES`: from these formats, to those, by these steps. Each step is a tool from the catalog (ImageMagick, FFmpeg, Pandoc, LibreOffice, calibre) or of the system (`tar`, macOS's `sips`). The first rule whose tools are installed is used; otherwise the first one this system could install, and its missing tools are reported as `needs`. To support a format, add it there and to `scripts/smoke-convert.mjs`, which makes a sample of each kind and converts it to everything offered.

- Tools work in `Data/converted/.tmp/<random>/` on a copy or link named `in.<ext>`, so a file name never reaches a command line. The result is renamed into place, with a number when the name is taken.
- Files come from anywhere, so the tools are held back where they allow it: FFmpeg may open only local files, and Pandoc runs with `--sandbox`. They still run with the user's permissions.
- LibreOffice gets its own profile, and a new one when that is in use. It can hang on odd documents, so it and the other short jobs are stopped after 10 minutes. Word files become text through Pandoc because LibreOffice 26.8 never finishes when a document ends with a table.
- `.7z` and `.tar.xz` packages are unpacked by the system's own `tar`, whose output goes through the same checks as any other archive.

## HTTP API

Served by `server.ts`. Every `POST` needs the header `X-VibeKey: 1`.

| Method | Path | Does |
|---|---|---|
| GET | `/api/ping` | Identify the server and its root |
| GET | `/api/window` | Held open by each launcher window; the packaged program ends when none is left |
| POST | `/api/quit` | Packaged program only. Refused while a job runs, unless `{force: true}` |
| GET | `/api/state` | Apps, categories, catalogs, last check, apps for the drive's other systems |
| GET | `/api/health` | Health report, with disk use. `?fresh` counts again and adds the drive's format |
| GET | `/api/export` | Profile download |
| GET | `/api/jobs/<id>` | Progress of a job |
| POST | `/api/install/<id>`, `/api/update/<id>`, `/api/repair/<id>`, `/api/update-all` | Start a job |
| POST | `/api/rollback/<id>`, `/api/remove/<id>` | `remove` accepts `{purgeData}` |
| POST | `/api/clean` | Delete rollback copies. Answers `{freed, removed, kept}` |
| POST | `/api/import` | The body is a profile, up to 4 MB. Answers what is missing here and what has no build for this system |
| POST | `/api/launch/<id>`, `/api/open-folder/<id>` | |
| POST | `/api/check-updates` | `{catalog}` |
| POST | `/api/pin/<id>` | `{pinned}` |
| POST | `/api/catalogs` | `{name, enabled}` |
| POST | `/api/inspect`, `/api/add` | Add from GitHub |
| GET | `/api/voice` | Is speech to text ready, and what a set-up would use |
| POST | `/api/transcribe` | The body is the recording. Starts a job with a `transcript` |
| GET | `/api/picture` | Is Picture ID ready, and what a set-up would use |
| POST | `/api/picture` | The body is a JPEG or PNG. `?ask=` or `?find=` for more than its name. Starts a job with an `answer` |
| POST | `/api/picture-read?name=` | Any picture in, JPEG or PNG out |
| GET | `/api/maps` | Places, maps here, parts of maps, free space, and the running download. `?fresh` fetches the list again |
| POST | `/api/map-get/<place>` | Download or continue. Starts a job |
| POST | `/api/map-open/<file>`, `/api/map-delete/<file>` | |
| GET | `/api/map-states`, `/api/map-tile/<z>/<x>/<y>`, `/api/map-search?q=` | For `map.html`: the states here, their tiles, and what is called this |
| GET, POST | `/api/convert` | The table of formats; or `?name=&to=` with the file as the body, which starts a job with `made` |
| GET | `/api/converted/<name>` | Download a result |
| POST | `/api/open-converted` | Show the results folder |
| POST | `/api/stop/<job>` | Stop a transcription, conversion, answer or map |

Jobs are held in memory, the newest 100.

## Security model

- **Network:** bound to loopback. The `Host` header is checked (DNS rebinding); changes need the custom header and a same-origin `Origin` (CSRF); the UI has a strict CSP.
- **Hosted apps** are untrusted: sandboxed on the launcher's origin, or given their own origin on another port.
- **Archives** are validated before anything is written: traversal, absolute paths, drive letters, NTFS streams, reserved names, duplicates, symlinks (Mac allows relative ones that stay inside), at most 200,000 entries and 8 GB.
- **Manifests:** paths are relative and contained; commands are bare names; arguments cannot contain `" % newline` or backticks; `env` cannot set `PATH`, the profile and temp variables, `NODE_OPTIONS`, `LD_*`, `DYLD_*` or `VIBEKEY_*`.
- **Token:** sent only to the API origin (`api.github.com` unless overridden) and never written to disk.
- **Not covered:** installed programs and `setup` steps run with the user's permissions.

## UI

No framework and no build step.

| File | Purpose |
|---|---|
| `index.html`, `style.css` | Three columns and the Paper colours, as custom properties for light and dark |
| `app.js` | Fetches `/api/state` and redraws; focus is put back on the control that was used. Job progress is painted in place |
| `glyphs.js` | A line drawing and an emoji per app id, with a fallback per category. A new app works without one |
| `halftone.js` | Draws those emoji as the dotted picture on a canvas, once per page, size and theme |
| `dom.js` | Helpers shared by the pages |
| `convert.js` | The Convert files page |
| `maps.js` | The Maps page |
| `map.html`, `map.js`, `map.css` | The map of the states, a page of its own |
| `vendor/` | MapLibre, map styles, icons and letters, copied in by `scripts/vendor-map.mjs` |
| `picture.js` | The Picture ID page |
| `voice.js` | Recording, decoding to WAV, paragraphs and subtitles for the Voice to text page |
| `theme.js` | Sets light or dark before the first paint. Follows the system until a choice is stored in the browser |

The open list, category or app is in the address (`#/installed`, `#/discover/Network`, `#/app/jq`), so Back and reload work. `/api/state` includes running jobs, so a reloaded page keeps following an install.

## Tests

| Where | What |
|---|---|
| `tests/*.test.ts` | Engine, extraction, manifests, server, CLI, launching. GitHub is faked by `tests/helpers/mockgithub.ts`; roots are temporary |
| `tests/e2e/` | Playwright drives the real UI with the shipped catalogs |
| `tests/live/` | Read-only checks against the real sources; `npm run test:live` only |
| `tests/assets.test.ts` | Asset patterns against a saved snapshot of real release file names |
| `scripts/smoke-install.mjs` | Real installs; CI runs them on request |
| `scripts/smoke-convert.mjs` | Real conversions with those installs, every format offered |
| `scripts/smoke-package.mjs` | The finished download, used in an empty folder: start, install, start again, quit |

CI (`.github/workflows/ci.yml`): a pull request runs the tests on Windows and macOS; a push to a branch runs nothing. By hand (`gh workflow run ci.yml -f what=… -f os=… -f apps=…`) it runs `tests` or `installs` on one system, or builds and tries both `downloads`. A `v*` tag tests on Windows and macOS, builds and tries both programs and puts them in a GitHub release.
