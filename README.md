# VibeKey

A LiberKey-inspired **portable launcher and GitHub auto-updating package hub** for vibe-coded apps, indie tools and open-source projects.

- **100% portable.** Everything lives in one folder (`Apps/`, `Data/`, `Catalog/`, `config.json`). Paths are relative, nothing touches the Windows Registry. Copy the folder to a USB stick or external SSD and it keeps working.
- **Auto-updating from GitHub.** Releases (`.zip` / single `.exe`) and repositories (`git pull --ff-only` or archive replace) with SHA-256 verification, atomic swap and one-step rollback.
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

## Folder layout

```
VibeKey/                 <- VIBEKEY_ROOT (auto-detected; override with --root or the VIBEKEY_ROOT env var)
├─ VibeKey.cmd           portable launcher
├─ config.json           port, pinned apps, catalog toggles  (created on first run)
├─ Catalog/
│  ├─ starter.json            12 verified open-source projects
│  ├─ examples-ben-vibe.json  templates for local vibe-coded projects (off by default)
│  └─ user/                   manifests saved from "Add from GitHub"
├─ Apps/<id>/            installed apps          (.vibekey.json records version + provenance)
│  ├─ .rollback/<id>/    previous version, kept during/after an update
│  └─ .staging/          scratch space, cleaned on start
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

Three portable package types (validated by `src/core/manifest.ts`; see `Catalog/*.json` for real examples):

```jsonc
// github-release: latest release -> matching Windows asset -> Apps/<id>/
{ "id": "ripgrep", "name": "ripgrep", "description": "…", "category": "AI & Dev",
  "type": "github-release", "repo": "BurntSushi/ripgrep",
  "asset": { "pattern": "ripgrep-*-x86_64-pc-windows-msvc.zip" },   // glob; must match exactly ONE asset
  "launch": { "kind": "exe", "path": "**/rg.exe", "args": ["--version"], "console": true } }

// github-repo: vibe-coded web / Node / Python repo, tracked by release tag or branch
{ "id": "site", "type": "github-repo", "repo": "me/site", "track": "branch", "method": "auto",   // auto = git if available, else zipball
  "setup": [{ "command": "npm", "args": ["install"] }],
  "launch": { "kind": "command", "command": "npm", "args": ["run", "dev"], "openUrl": "http://localhost:5173" } }

// local-app: wrap a folder you already have ("copy" travels with the drive; "reference" runs the live folder)
{ "id": "woodland-rts", "type": "local-app", "mode": "copy", "source": { "path": "../2611-woodland-rts/dist" },
  "launch": { "kind": "static", "path": "index.html" } }
```

Categories: `AI & Dev`, `Audio & Media`, `Maps & 3D`, `Productivity`, `System & Files`, `Creative & Retro`.
Launch kinds: `exe` (glob resolved inside the app folder; `console: true` opens a terminal with the app on `PATH`), `command` (bare command name + args, optional localhost `openUrl`), `static` (served by VibeKey at `/app/<id>/`, sandboxed), `url`.

## How updates work

- **github-release:** resolve latest release → pick the asset by glob (ambiguity is an error, never a guess) → download → verify size + SHA-256 (GitHub's published digest, or `sha256` pinned in the manifest) → extract into `Apps/.staging/` → move the current install to `Apps/.rollback/<id>/` → move the new one into place. If any step fails, the previous version is restored and staging is deleted.
- **github-repo:** release-tracked repos are fetched as archives and swapped like releases. Branch-tracked repos with `git` fetch and fast-forward (`--ff-only`); on any failure (non-fast-forward, failing `setup`) the checkout returns to the commit it started from. `rollback` returns to the previous commit and is itself reversible. Neither ever discards local work: if tracked files have local changes, or an untracked file would be overwritten, update and rollback refuse, list the files and change nothing. `persist` paths are the exception: they are carried across with your version winning. Tracked files that `setup` itself rewrites (e.g. a lockfile) don't count as your changes unless you edit them afterwards.
- **Rollback** swaps the two copies, so running it twice goes forward again.
- If the app is running and Windows holds its files open, the swap fails cleanly and nothing changes.

## Security notes

- Archives are fully validated **before** anything is written: `..`, absolute paths, drive letters, NTFS streams, reserved device names, symlinks, duplicate names, entry-count and size limits all reject the whole archive (Zip Slip).
- Manifest paths must be relative and cannot escape the app folder; `command`/`setup` use bare command names with shell-safe arguments.
- The UI server binds to `127.0.0.1`, checks the `Host` header (DNS rebinding), requires an `X-VibeKey` header and same-origin `Origin` on every mutation (CSRF), and serves hosted apps under a `sandbox` CSP so they cannot call the launcher API.
- `setup` steps (e.g. `npm install`) run third-party code. Add from GitHub shows them in the preview before you install.

## Development

```bash
npm run typecheck && npm run build && npm test   # = npm run check
npm run test:live                                # read-only checks of the starter catalog against the real GitHub API
```

Tests mock the GitHub HTTP API with a local server and use temporary `VIBEKEY_ROOT` folders; the Playwright smoke test (`tests/e2e`) drives the real UI in headless Chromium (`npx playwright install chromium` once).
