# Package manifests

A manifest describes one app. Validation is in `src/core/manifest.ts`; `Catalog/*.json` has real examples. Put your own in `Catalog/user/<id>.json` (one manifest per file) or in a catalog file:

```json
{ "name": "My catalog", "description": "…", "entries": [ { "id": "…" } ] }
```

The examples below are annotated with comments. Real files are plain JSON, without comments.

## Fields every type has

| Field | Required | Notes |
|---|---|---|
| `id` | yes | `a-z`, `0-9`, `-`; up to 63 characters. Names the folders |
| `name` | yes | Up to 80 characters |
| `description` | yes | Up to 400 characters |
| `category` | yes | `AI & Dev`, `Audio & Media`, `Maps & 3D`, `Productivity`, `System & Files`, `Creative & Retro`, `Network`, `Radio & Hardware` |
| `type` | yes | See below |
| `launch` | mostly | Not needed for a `local-app` whose source is a URL |
| `homepage` | | `https` URL |
| `license` | | Short SPDX-style text |
| `tags` | | Searchable. `power-kit` puts the app in Power Kit |
| `offlineNote` | | What it still needs before working offline; shown in Power Kit. Up to 300 characters |
| `persist` | | Paths inside the app folder that survive updates, rollbacks and a reinstall |
| `env` | | Extra variables for setup and launch |
| `needs` | | Ids of packages this one runs on; see below |
| `files` | | Small text files to add to a downloaded program, as `{"bin/tool": "#!/bin/sh\n…"}`. One starting with `#!` is made executable |
| `models` | | Large files the tool needs; see below |
| `platforms` | | Per-OS overrides; see below |

## Types

### `github-release`

A build attached to the latest release.

```jsonc
{ "id": "ripgrep", "name": "ripgrep", "description": "Fast search.", "category": "AI & Dev",
  "type": "github-release", "repo": "BurntSushi/ripgrep",
  "asset": { "pattern": "ripgrep-*-x86_64-pc-windows-msvc.zip" },
  "launch": { "kind": "exe", "path": "**/rg.exe", "args": ["--version"], "console": true } }
```

| Field | Notes |
|---|---|
| `asset.pattern` | Glob that must match **exactly one** file name |
| `asset.exclude` | Globs to leave out |
| `asset.saveAs` | File name for a single-executable download |
| `asset.buildTagAsset` | For projects whose stable release only holds a text file naming the build with the downloads (llama.cpp uses `nightly-tag.txt`) |
| `prerelease` | Consider pre-releases too |
| `sha256` | Pin the checksum |
| `stripTopLevel` | Drop the archive's single top folder (default `true`) |
| `gunzip` | Unzip `*.gz` files after unpacking (some web bundles) |

### `download`

A build published somewhere else.

```jsonc
{ "id": "tool", "name": "Tool", "description": "…", "category": "System & Files",
  "type": "download",
  "url": "https://example.org/tool-1.2.zip", "version": "1.2", "sha256": "<64 hex characters>",
  "launch": { "kind": "exe", "path": "**/tool.exe" } }
```

`url` (https), `version` and `sha256` are all required; `stripTopLevel` and `saveAs` work as above. There is no automatic update check: edit `version`, `url` and `sha256` to move to a new one.

### `github-repo`

The repository itself: a web, Node or Python project.

```jsonc
{ "id": "site", "name": "Site", "description": "…", "category": "Productivity",
  "type": "github-repo", "repo": "me/site", "track": "branch", "method": "auto",
  "setup": [{ "command": "npm", "args": ["ci"] }],
  "env": { "DATA_DIR": "{data}/site" },
  "launch": { "kind": "command", "command": "npm", "args": ["start"], "openUrl": "http://127.0.0.1:5000", "console": true } }
```

| Field | Notes |
|---|---|
| `track` | `release` or `branch`. Unset: latest release if there is one, else the default branch |
| `ref` | Branch or tag name |
| `method` | `git`, `zipball` or `auto` (git when available). `git` only works with branches |
| `setup` | Up to 8 commands run after download. **They execute code from the repository** |

### `github-installer`

Runs a project's own install script, with its profile, temp and cache folders inside `Data/<id>/home/`. No shipped entry uses it.

```jsonc
{ "id": "tool", "name": "Tool", "description": "…", "category": "AI & Dev",
  "type": "github-installer", "repo": "me/tool", "script": "install.ps1",
  "env": { "TOOL_HOME": "{home}" },
  "runtime": ["venv"],
  "venv": "venv",
  "launch": { "kind": "exe", "path": "venv/Scripts/python.exe", "openUrl": "http://127.0.0.1:8000" } }
```

`script` is a `.ps1` or `.sh` file fetched at the latest release tag. `runtime` folders are deleted on uninstall and the rest of the home is kept. `venv` is a Python environment to repoint after the folder moves. `launch` must be `exe`, with a path relative to the home.

### `download-list`

A build published outside GitHub by a project that keeps a `sha256sum` list of its newest files at a fixed address. Unlike a `download`, it updates by itself.

```jsonc
{ "id": "nodejs", "name": "Node.js", "description": "…", "category": "System & Files",
  "type": "download-list", "list": "https://nodejs.org/dist/latest-v26.x/SHASUMS256.txt",
  "asset": { "pattern": "node-v*-win-x64.zip" },
  "launch": { "kind": "exe", "path": "node.exe" } }
```

The single `*` in `asset.pattern` stands for the version: digits and dots. The highest one listed wins, the file is fetched from the list's own folder and its checksum must match.

### `local-app`

A folder you already have.

```jsonc
{ "id": "game", "name": "Game", "description": "…", "category": "Creative & Retro",
  "type": "local-app", "mode": "copy", "source": { "path": "../my-game/dist" },
  "launch": { "kind": "static", "path": "index.html" } }
```

`path` is relative to the VibeKey folder and may start with `../`. `mode: "copy"` copies it into `Apps/`, so it travels with the drive (`node_modules` is skipped). `mode: "reference"` (the default) runs the live folder, and health reports it if it is outside the root. `source` can also be `{ "url": "https://…" }`.

## Launch

| Kind | Fields |
|---|---|
| `exe` | `path` (glob inside the app folder), `args`, `console`, `openUrl`, `workdir` |
| `command` | `command` (bare name), `args`, `console`, `openUrl` |
| `static` | `path`, `isolated` |
| `url` | `url` |
| `view` | `view` (`picture` or `voice`), `path` of the program that page of the launcher uses |

- `openUrl` must be a `localhost` or `127.0.0.1` address.
- `console: true` opens a terminal with the program's folder on `PATH`.
- `isolated: true` gives a web app its own port, so it keeps browser storage and can use USB and Bluetooth.
- `workdir: "data"` starts in `Data/<id>/`. An argument containing `*` (and no slash) then becomes one argument per matching file, and launching fails with a helpful message if there are none.

## Models

Files that are too large to download twice. An install looks for them in `Data/<id>/models/`, then in the places listed in `modelPlaces()` (`src/core/models.ts`), and only then downloads. Files are matched by size and SHA-256, never by name. Uninstalling deletes them.

```jsonc
"models": [{
  "name": "Parakeet v3", "folder": "parakeet",
  "url": "https://example.org/parakeet.tar.bz2", "size": 487211443, "sha256": "<of the download>",
  "files": { "encoder.onnx": { "size": 652282294, "sha256": "<of the file>" } },
  "alternatives": [{ "name": "Parakeet v2", "files": { "encoder.onnx": { "size": 1, "sha256": "…" } } }]
}]
```

- `files` are the ones to keep, at the top of the archive or in its single folder. `url` can also be one plain file.
- `alternatives` are versions that will do if one is already on the computer. They need the same file names and are never downloaded.
- `{data}/models/<folder>/<file>` is their path in launch arguments.
- For a `download`, raise `version` when the models change: an installed copy is only looked at again when the version differs or a file is missing.

## Needs

`"needs": ["java"]` installs the package `java` first, if it is not there yet. For the app's `setup` and launch:

- the folder of the needed package's `launch.path` goes to the front of `PATH`;
- its `env` applies (Java sets `JAVA_HOME` there), and the app's own `env` on top.

So a needed package is an ordinary entry with an `exe` launch. It must exist for every system the app is for; use `platforms` when only one of them needs it. Not for `github-installer`.

## Placeholders

`env` values and launch arguments may use `{data}` (`Data/<id>`), `{cache}` (a folder in there for this system alone, for what an install fetches again; uninstall deletes it), `{app}` (the app folder), `{root}`, and for installers `{home}`. `{dataUrl}` and `{appUrl}` give the same folder as a `file:` address. What follows becomes a native path: `"--with-library={data}/library"`.

`env` cannot set `PATH`, `HOME`, `USERPROFILE`, `APPDATA`, `LOCALAPPDATA`, temp variables, `NODE_OPTIONS`, `LD_*`, `DYLD_*`, `VIBEKEY_*` and the like.

## Platforms

Without `platforms`, the manifest applies everywhere. With it, **only the listed systems are offered**, and each entry overrides the fields above it:

```jsonc
"platforms": {
  "win32": {},
  "darwin-arm64": { "asset": { "pattern": "tool-*-aarch64-apple-darwin.tar.gz" }, "launch": { "kind": "exe", "path": "**/tool" } },
  "darwin-x64":   { "asset": { "pattern": "tool-*-x86_64-apple-darwin.tar.gz" },  "launch": { "kind": "exe", "path": "**/tool" } }
}
```

Keys: `win32`, `darwin`, `darwin-arm64`, `darwin-x64`. Overridable fields: `repo`, `asset`, `launch`, `persist`, `setup`, `sha256`, `stripTopLevel`, `gunzip`, `offlineNote`, `script`, `env`, `runtime`, `venv`, `url`, `version`, `needs`, `files`. An override replaces the whole field, so repeat every part of `asset` or `launch`.

## Adding an entry to a shipped catalog

1. Check the source is real and current: `gh api repos/<owner>/<repo>/releases/latest`, and read the file names.
2. For `download`, fetch the file yourself and record its SHA-256. Compare it with a published checksum where there is one.
3. Cover each OS you can; leave out those you cannot.
4. Update the entry counts in `tests/manifest.test.ts` and `tests/live/catalog.live.test.ts`, and add real asset names to `tests/assets.test.ts`.
5. Run `npm run check`, `npm run test:live` and `npm run test:install -- <id>`.
6. **Launch it for real.** Installing proves the download unpacks, not that the program does its job.
