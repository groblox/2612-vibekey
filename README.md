# VibeKey

A LiberKey-inspired **portable launcher and GitHub auto-updating package hub** for vibe-coded apps, indie tools and open-source projects.

- **100% portable.** Everything lives in one folder (`Apps/`, `Data/`, `Catalog/`, `config.json`). Paths are relative and VibeKey writes nothing to the Windows Registry or system folders. Copy the folder to a USB stick or external SSD and it keeps working.
- **Windows and macOS.** One drive serves both: each OS downloads its own builds into its own folder and shares your catalog, settings and `Data/`.
- **Auto-updating from GitHub.** Releases (`.zip`, `.tar.gz`, `.dmg`, `.msi` on Windows, or a single executable) and repositories (`git pull --ff-only` or archive replace) with SHA-256 verification, atomic swap and one-step rollback.
- **Compact launcher UI.** Dark-first, categories, instant `/` search, favorites, Installed / Discover / Updates views, one-click Launch / Install / Update / Open Folder / Rollback / Uninstall, and a **+ Add from GitHub** wizard.
- **Full CLI** (`vibekey`) for headless and scripted use.
- **Minimal dependencies.** Node.js + TypeScript, one runtime dependency (`yauzl`, for safe zip reading), zero-build vanilla-JS UI.

## Quick start (Windows)

Requires Node.js 20+ (or drop a portable Node into `Runtime\node\` and the folder needs nothing installed).

```bat
git clone https://github.com/groblox/2612-vibekey
cd 2612-vibekey
npm install
VibeKey.cmd              :: builds on first run, then opens the launcher at http://127.0.0.1:4490
```

The UI opens in an app-mode Edge/Chrome window (falls back to your default browser). Other ways in:

```bat
npm start                          :: build + start the UI
VibeKey.cmd list                   :: any CLI command works through the launcher script
node dist/cli.js ui --port 4500    :: pick a port (also: "port" in config.json)
```

Set `GITHUB_TOKEN` (or run `gh auth login`) to lift GitHub's 60 requests/hour anonymous limit. Update checks use ETag revalidation, so repeat checks are nearly free either way. The token is read at runtime, sent only to `api.github.com`, and never written to disk.

## Quick start (macOS)

Requires Node.js 20+ (or unzip the macOS Node build into `Runtime/node-mac/`).

```sh
git clone https://github.com/groblox/2612-vibekey
cd 2612-vibekey
./VibeKey.command          # builds on first run, then opens the launcher
```

Or double-click `VibeKey.command` in Finder. Command-line tools open in Terminal. If you download the repo as a ZIP instead of cloning it, macOS will ask you to allow the script the first time.

Format a shared drive as **exFAT** so both systems can write to it. Some Mac apps contain symbolic links, which exFAT may not hold; if one fails to install there, keep the folder on a Mac-formatted disk.

## Power-outage kit

Install these **while you still have internet and power** — on each OS you plan to use. Open **Power Kit** in the launcher's sidebar to install them all with one button and see what each still needs before it works offline.

| Need | Tools |
|---|---|
| Offline maps and reference | Kiwix |
| Books and manuals | calibre |
| Search a pile of PDFs | dnGrep (Windows) · ripgrep-all (macOS) |
| Damaged or formatted drives | PhotoRec, TestDisk |
| Local AI | Unsloth Studio |
| Network | Trippy, gping, Angry IP Scanner |
| Microcontrollers | Arduino IDE, esptool |
| Off-grid radio | Meshtastic Web, MeshCore Open, MeshCore CLI |
| Your own tools | Jardin, Thermal Printer (Windows) |

Some need one more step before they work offline:

- **ripgrep-all** reads PDFs with `pdftotext`: `brew install poppler`.
- **Unsloth Studio** needs a model downloaded before it is useful offline. See below.
- **Arduino IDE** stores board packages and libraries in your user folder, not on the drive.
- **MeshCore CLI** (and GPStitch) need [`uv`](https://docs.astral.sh/uv/); launch once so it can fetch Python packages.
- **Angry IP Scanner** on Windows needs Java.
- **Meshtastic Web** needs Chrome or Edge for USB and Bluetooth.
- **Kiwix** needs maps or books downloaded first. See below.
- **Jardin** and **Thermal Printer** need [Node.js](https://nodejs.org/) 22.18 or newer on the computer.

### Offline maps

Download `.zim` files into `Data/kiwix/`, then press **Launch**: Kiwix serves everything in that folder at `http://127.0.0.1:8791` in your browser. Country maps are the `maps_en_*` files at [download.kiwix.org/zim/maps](https://download.kiwix.org/zim/maps/); Wikipedia, medical and repair references are at [library.kiwix.org](https://library.kiwix.org/). After adding files, close the server window and launch again.

VibeKey uses Kiwix's server rather than its desktop reader because the reader cannot display the current map files.

### Recovering a damaged drive

Use **PhotoRec** first to copy files off; it only reads the damaged drive. Save them to a **different** drive. **TestDisk** repairs partitions and boot sectors, which writes to the disk, so run it after you have what you can. Both ask for administrator rights on Windows; on a Mac they offer `sudo`, and Apple Silicon needs Rosetta. A drive that clicks or drops out is failing physically: stop and get it imaged or professionally recovered.

### Unsloth, contained

VibeKey runs Unsloth's official installer for the latest release, with everything the installer and Studio would normally put in your user profile redirected into the VibeKey folder:

| What | Where |
|---|---|
| Python, PyTorch, llama.cpp, caches, chats, outputs | `Data/unsloth/home/` (`home-mac/` on a Mac) |
| Downloaded models | `Data/unsloth/huggingface/` |
| Studio projects | `Data/unsloth/documents/` |
| Install log | `Data/unsloth/install.log` |

- It takes about 7 GB, so have 10 GB free, plus room for models. Studio opens at `http://127.0.0.1:8898` with a terminal window; close that window to stop it.
- An Unsloth you already have on the computer is not read or changed. Your own `HF_HOME` and `UNSLOTH_*` settings are ignored; add an existing model folder inside Studio if you want it.
- Programs installed under your user profile (including `winget`) are hidden from the installer, so it brings its own `uv` and Python. It will not install anything onto the computer; if Windows lacks the Visual C++ runtime it tells you instead.
- On Windows the installer can record a few per-user registry values (`TORCHINDUCTOR_CACHE_DIR`, `CUDA_PATH`, `HKCU\Software\Unsloth`). VibeKey puts them back as they were afterwards.
- The install is tied to the computer's GPU type. On a machine with a different GPU, choose **Update** (after an uninstall and install if the release has not changed).
- Uninstall deletes the software and keeps your chats, projects and models.
- If you sign in to Hugging Face inside Studio, the token is saved on the drive.

## Folder layout

```
VibeKey/                 <- VIBEKEY_ROOT (auto-detected; override with --root or the VIBEKEY_ROOT env var)
├─ VibeKey.cmd           launcher (Windows)
├─ VibeKey.command       launcher (macOS)
├─ config.json           port, pinned apps, catalog toggles  (created on first run)
├─ Catalog/
│  ├─ starter.json            27 verified open-source projects
│  ├─ mine.json               your own tools
│  ├─ examples-ben-vibe.json  templates for local vibe-coded projects (off by default)
│  └─ user/                   manifests saved from "Add from GitHub"
├─ Apps/<id>/            installed apps          (.vibekey.json records version + provenance)
│  ├─ .rollback/<id>/    previous version, kept during/after an update
│  └─ .staging/          scratch space, cleaned on start
├─ Apps-mac/             the same, for Apple Silicon Macs (Apps-mac-intel/ for Intel)
├─ Data/<id>/            YOUR data for each app — never touched by update/rollback/uninstall
│  └─ .vibekey/          update-check cache, GitHub ETag cache
├─ dist/  src/  ui/      the program itself
```

Launched apps receive `VIBEKEY_ROOT`, `VIBEKEY_APP_DIR` and `VIBEKEY_DATA_DIR` so tools that support it can keep their state in `Data/<id>/`. Apps that keep settings inside their own folder (e.g. Flow Launcher's `UserData`) list those paths under `persist` and VibeKey copies them across updates (and, for git installs, rollbacks).

## CLI

```
vibekey ui [--port N] [--no-open]
vibekey list [--installed] [--category <name>] [--json]
vibekey info <id>
vibekey check-updates [ids…] [--catalog] [--json]   read-only; --catalog verifies every catalog entry
vibekey install <id…>          vibekey update <id…> | --all
vibekey rollback <id>          vibekey remove <id> [--purge]
vibekey launch <id>            vibekey open <id>              (open folder)
vibekey add-github <owner/repo|url> [--save] [--install] [--json]
vibekey pin <id> | unpin <id>  vibekey catalog list | enable <name> | disable <name>
vibekey export [file]          vibekey import <file> [--install]
vibekey health [--json]        read-only; portability + per-app checks
```

`health` flags a missing launch target or reference folder, a `persist` path that leaves the app folder, and any folder under `Apps/` whose `.vibekey.json` is missing or invalid. It never repairs, writes or touches the network, and exits `1` if something is broken. The same list appears in the UI's Portable health panel.

Global: `--root <dir>`. Exit codes: `0` ok, `1` failure (including unresolved entries in `check-updates`), `2` usage error.

## Package manifests

Five portable package types (validated by `src/core/manifest.ts`; see `Catalog/*.json` for real examples):

```jsonc
// github-release: latest release -> matching asset -> Apps/<id>/
{ "id": "ripgrep", "name": "ripgrep", "description": "…", "category": "AI & Dev",
  "type": "github-release", "repo": "BurntSushi/ripgrep",
  "asset": { "pattern": "ripgrep-*-x86_64-pc-windows-msvc.zip" },   // glob; must match exactly ONE asset
  "launch": { "kind": "exe", "path": "**/rg.exe", "args": ["--version"], "console": true } }

// download: a build published outside GitHub. Version and checksum are pinned; edit them to move to a new one.
{ "id": "tool", "type": "download", "url": "https://example.org/tool-1.2.zip", "version": "1.2", "sha256": "…",
  "launch": { "kind": "exe", "path": "**/tool.exe", "args": ["*.dat"], "workdir": "data" } }    // start in Data/<id>, one argument per matching file

// github-repo: vibe-coded web / Node / Python repo, tracked by release tag or branch
{ "id": "site", "type": "github-repo", "repo": "me/site", "track": "branch", "method": "auto",   // auto = git if available, else zipball
  "setup": [{ "command": "npm", "args": ["install"] }],
  "launch": { "kind": "command", "command": "npm", "args": ["run", "dev"], "openUrl": "http://localhost:5173" } }

// github-installer: run a vendor's install script contained, into Data/<id>/home (see "Unsloth, contained")
{ "id": "tool", "type": "github-installer", "repo": "me/tool", "script": "install.ps1",      // .ps1 or .sh, fetched at the latest release tag
  "env": { "TOOL_HOME": "{home}" },                                                          // {home} {app} {data} {root}
  "runtime": ["venv"],                                                                        // deleted on uninstall; the rest of home is kept
  "launch": { "kind": "exe", "path": "venv/Scripts/python.exe", "openUrl": "http://127.0.0.1:8000" } }  // relative to home

// local-app: wrap a folder you already have ("copy" travels with the drive; "reference" runs the live folder)
{ "id": "woodland-rts", "type": "local-app", "mode": "copy", "source": { "path": "../2611-woodland-rts/dist" },
  "launch": { "kind": "static", "path": "index.html" } }
```

Any package may set `env` for its setup steps and launch. `{app}`, `{data}` and `{root}` are filled in there and in launch arguments. Variables that decide where a tool finds programs or its profile (`PATH`, `HOME`, `APPDATA`, …) cannot be set.

Add `platforms` to support more than one OS. Each entry overrides the fields above it (`repo`, `asset`, `launch`, `persist`, `setup`, …), and only the listed platforms are offered. Without it, the manifest is used everywhere.

```jsonc
"platforms": {
  "win32": {},                              // the fields above, unchanged
  "darwin-arm64": { "asset": { "pattern": "tool-*-aarch64-apple-darwin.tar.gz" }, "launch": { "kind": "exe", "path": "**/tool" } },
  "darwin-x64":   { "asset": { "pattern": "tool-*-x86_64-apple-darwin.tar.gz" },  "launch": { "kind": "exe", "path": "**/tool" } }
}
```

Categories: `AI & Dev`, `Audio & Media`, `Maps & 3D`, `Productivity`, `System & Files`, `Creative & Retro`, `Network`, `Radio & Hardware`.
Launch kinds: `exe` (glob resolved inside the app folder; `console: true` opens a terminal with the app on `PATH`), `command` (bare command name + args, optional localhost `openUrl`), `static` (served by VibeKey at `/app/<id>/`, sandboxed; `isolated: true` serves it on its own localhost port instead, so it keeps browser storage and USB/Bluetooth access), `url`.

## How updates work

- **github-release:** resolve latest release → pick the asset by glob (ambiguity is an error, never a guess) → download → verify size + SHA-256 (GitHub's published digest, or `sha256` pinned in the manifest) → extract into `Apps/.staging/` → move the current install to `Apps/.rollback/<id>/` → move the new one into place. If any step fails, the previous version is restored and staging is deleted.
- **github-repo:** release-tracked repos are fetched as archives and swapped like releases. Branch-tracked repos with `git` fetch and fast-forward (`--ff-only`); on any failure (non-fast-forward, failing `setup`) the checkout returns to the commit it started from. `rollback` returns to the previous commit and is itself reversible. Neither ever discards local work: if tracked files have local changes, or an untracked file would be overwritten, update and rollback refuse, list the files and change nothing. `persist` paths are the exception: they are carried across with your version winning. Tracked files that `setup` itself rewrites (e.g. a lockfile) don't count as your changes unless you edit them afterwards.
- **Rollback** swaps the two copies, so running it twice goes forward again.
- If the app is running and Windows holds its files open, the swap fails cleanly and nothing changes.

## Security notes

- Archives are fully validated **before** anything is written: `..`, absolute paths, drive letters, NTFS streams, reserved device names, symlinks (on macOS, relative links that stay inside the app are allowed), duplicate names, entry-count and size limits all reject the whole archive (Zip Slip).
- Manifest paths must be relative and cannot escape the app folder; `command`/`setup` use bare command names with shell-safe arguments.
- The UI server binds to `127.0.0.1`, checks the `Host` header (DNS rebinding), requires an `X-VibeKey` header and same-origin `Origin` on every mutation (CSRF), and serves hosted apps under a `sandbox` CSP so they cannot call the launcher API.
- `setup` steps (e.g. `npm install`) and `github-installer` scripts run third-party code with your permissions; containment redirects where they write, it is not a sandbox. Add from GitHub shows `setup` in the preview before you install and never produces an installer package.

## Development

```bash
npm run typecheck && npm run build && npm test   # = npm run check
npm run test:live                                # read-only checks of the starter catalog against the real GitHub API
npm run test:install                             # really install every entry for this OS (~1 GB, temp folder)
npm run test:install -- unsloth                  # Unsloth is only installed when named (~7 GB)
```

Tests mock the GitHub HTTP API with a local server and use temporary `VIBEKEY_ROOT` folders; the Playwright smoke test (`tests/e2e`) drives the real UI in headless Chromium (`npx playwright install chromium` once).
