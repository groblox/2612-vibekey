# VibeKey

A **portable launcher and self-updating app collection** for Windows and macOS, inspired by LiberKey. One program, and one folder beside it with the tools it installs and your data. It downloads tools from their official releases, keeps them up to date, and can carry a kit of them for when the power or internet is out.

- **One folder.** Programs, data, catalog and settings all live in it. Copy it with VibeKey to a USB stick or external SSD and take it with you.
- **Windows and macOS.** One drive serves both. Each system downloads its own builds into its own folder and shares your settings and `Data/`.
- **Updates from the source.** Releases and repositories come from GitHub (and two projects' own sites). New versions are swapped in atomically, with one-step rollback.
- **Launcher and command line.** A browser-based launcher, and a `vibekey` CLI that does the same things.
- **One file to download.** About 40 MB for Windows, nothing to install.

**Contents:** [Set up](#set-up) · [Get ready for an outage](#get-ready-for-an-outage) · [Using the launcher](#using-the-launcher) · [What's in the catalog](#whats-in-the-catalog) · [Tool guides](#tool-guides) · [Add your own apps](#add-your-own-apps) · [Folders, settings and updates](#folders-settings-and-updates) · [Command line](#command-line) · [Troubleshooting](#troubleshooting) · [Limits](#limits)

Other documents: [HANDOFF.md](HANDOFF.md) (state of the project), [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md), [docs/MANIFESTS.md](docs/MANIFESTS.md).

## Set up

VibeKey is one program. Nothing else has to be installed.

| System | Download | Inside |
|---|---|---|
| Windows 10 or 11 (64-bit) | `VibeKey-Windows.zip` | `VibeKey.exe` |
| macOS 13.5 or newer, Apple or Intel processor | `VibeKey-Mac.zip` | `VibeKey.app` |

They are on the repository's [Releases](https://github.com/groblox/2612-vibekey/releases) page. The newest Mac program is in release 1.0.0, without Picture ID and Maps. You can also [build them](#development).

1. Unzip it and move the program to a folder of its own or a USB drive.
2. Open it. The launcher appears in its own window (Edge or Chrome if you have one, otherwise a browser tab).
3. Close the window to stop it. It finishes running installs first. If you opened a web tool from it, VibeKey stays on for that page until you press the power button at the top left.

Everything VibeKey creates goes into one folder beside it, `VibeKeyFiles`. Put both programs on the same drive and they share it: each system installs its own builds and they use the same settings and data.

**The first time, your computer will warn you**, because the programs are not signed with a paid certificate:

- **Windows:** "Windows protected your PC". Choose **More info**, then **Run anyway**.
- **macOS:** "Apple could not verify VibeKey". Choose **Done**, then open **System Settings → Privacy & Security** and press **Open Anyway**.

To share one drive between Windows and Mac, format it **exFAT**. Some Mac apps contain symbolic links that exFAT may not hold; if one fails to install, keep the folder on a Mac-formatted disk.

On the second system, **Installed** lists what the drive already holds for the first under **Also on this drive**, and one button installs all of it. Your data is shared, so only the programs are downloaded.

### Optional

- **git**. Without it, repository packages are downloaded as archives.
- A **GitHub sign-in**. GitHub allows 60 anonymous requests an hour; run `gh auth login`, or set `GITHUB_TOKEN`, to raise that. Private repositories need it.

Some apps run on other software: Java, Node.js, Python, FFmpeg or a PDF reader. You do not install it yourself. VibeKey puts its own copy in the portable folder along with the first app that needs it, and leaves anything already on your computer alone.

### Moving from a source folder

If you ran VibeKey with `VibeKey.cmd` or `VibeKey.command`, close it and move `Apps`, `Apps-mac`, `Apps-mac-intel`, `Data`, `Catalog/user` and `config.json` (those that exist) into `VibeKeyFiles`.

## Get ready for an outage

Do this **while you still have power and internet**, on **each operating system** you plan to use.

1. Start VibeKey and open **Power Kit** in the sidebar.
2. Press **Install all**, or install the tools you want one by one. Each card shows what it still needs.
3. Download the content that is not part of any program:
   - **Maps** on the [Maps](#maps) page.
   - **Wikipedia and other references** (`.zim` files) into `Data/kiwix/`. See [Offline reference](#offline-reference-kiwix).
   - **AI models** (`.gguf` files) into `Data/llama-cpp/`. See [Local AI](#local-ai-llamacpp).
   - **Books and manuals** into calibre.
   - **Firmware** for any radio or board you might need to flash.
4. Finish the one-off steps in [What's in the catalog](#whats-in-the-catalog): maps, AI models, Arduino board packages and so on.
5. **Disconnect the network and launch each tool once.** This is the only real proof it works offline.

Also keep in mind that a laptop and a small battery or power station go much further than a desktop with a large graphics card.

## Using the launcher

**Left:** the find box (press `/`), five lists and the categories. *Favorites* are the apps you starred, *Installed* is what is in the folder, *Discover* is everything available on this system, then *Power Kit* and *Updates*. Below them are four tools of VibeKey's own: [Convert files](#convert-files), [Maps](#maps), [Picture ID](#picture-id) and [Voice to text](#voice-to-text). Opening a category shows its apps; a filled dot means installed. The button at the top switches between light and dark; until you press it, VibeKey follows the system.

**Middle:** the list, with **Install**, **Launch** or **Update** on each card and a star for Favorites. Click a card to open the app's own page:

| Button | What it does |
|---|---|
| Install | Download, verify and unpack the latest version |
| Add Java (or similar) | Shown when something the app runs on is missing, for example because an older VibeKey installed the app |
| Launch | Start it. Web tools open in your browser; command-line tools open a terminal |
| Update | Shown when a newer version is available |
| Open folder | Show the installed files |
| GitHub / Website | The project's page |
| Roll back | Return to the previous version, when there is one |
| Repair | Download the program again when it is damaged or does not start. Data, settings and files you added stay; changes to files that came with it do not. Takes the place of Launch when a check finds a program missing or empty |
| Uninstall | Remove the program and keep `Data/<id>/` |

**Discover** also has **Add from GitHub**. **Installed** and **Updates** have **Check for updates** and, when something is out of date, **Update all**. Nothing updates by itself.

**Right** (below the list in a narrow window): **Status** and what VibeKey did since you opened the page. Click **Portable folder** to:

- see what takes the most space, how much is free, and what the drive's format cannot do;
- repair broken installs;
- delete rollback copies. A copy stays when it holds newer settings than the version in use, or when the app has no working version beside it;
- turn catalogs on and off;
- export or import your profile: which apps are installed, favorites, catalog choices and your own added apps. Importing installs nothing by itself and does not replace an entry you changed.

## What's in the catalog

**W** = Windows, **M** = macOS. "Kit" tools appear in Power Kit.

### Power kit

| Need | Tool | OS | What to do before going offline |
|---|---|---|---|
| Offline maps, reference | [Kiwix](https://kiwix.org) | W M | Download `.zim` files |
| Books and manuals | [calibre](https://calibre-ebook.com) | W M | Add your books |
| Search many PDFs | [dnGrep](https://github.com/dnGrep/dnGrep) | W | Nothing |
| Search many PDFs | [ripgrep-all](https://github.com/phiresky/ripgrep-all) | M | Nothing |
| Recover files | [PhotoRec](https://www.cgsecurity.org/wiki/PhotoRec) | W M | Nothing (Mac: launch it once, for Rosetta) |
| Repair partitions | [TestDisk](https://www.cgsecurity.org/wiki/TestDisk) | W M | Nothing (Mac: launch it once, for Rosetta) |
| Local AI chat | [llama.cpp](https://github.com/ggml-org/llama.cpp) | W M (Apple silicon only) | Download a model |
| Speech to text | [Parakeet](https://huggingface.co/moondream/parakeet-ultra) with [sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx) | W M | Nothing |
| Trace a broken link | [Trippy](https://github.com/fujiapple852/trippy) | W M | Nothing; usually needs administrator rights |
| Watch a connection | [gping](https://github.com/orf/gping) | W M | Nothing |
| Scan the local network | [Angry IP Scanner](https://github.com/angryip/ipscan) | W M | Nothing |
| Program boards | [Arduino IDE](https://github.com/arduino/arduino-ide) | W M | Install board packages and libraries (they stay on the computer, not the drive) |
| Flash ESP32 / ESP8266 | [esptool](https://github.com/espressif/esptool) | W M | Keep firmware files |
| MeshCore radios | [MeshCore Open](https://github.com/zjs81/meshcore-open) | W M | Pair and test your radio |
| MeshCore from a terminal | [MeshCore CLI](https://github.com/meshcore-dev/meshcore-cli) | W M | Pair and test your radio |
| Meshtastic radios | [Meshtastic Web](https://github.com/meshtastic/web) | W M | Use Chrome or Edge for USB and Bluetooth |

### Your own tools ("My tools", also in Power Kit)

| Tool | OS | Notes |
|---|---|---|
| Jardin | W M | Garden planner. Planning works offline; Home Assistant features need your home network |
| Thermal Printer | W | `tprint` command and MCP server for an EPSON TM-T20II. Private repository, so sign in with `gh` first |

### What other apps run on

Installed along with the first app that needs it, and updated like any other app (**Check for updates**, then **Update**). It cannot be uninstalled while an app uses it. When the last of those is gone, VibeKey tells you and leaves it to you.

| Software | OS | Used by | Download |
|---|---|---|---|
| [Java](https://adoptium.net) 25 (Temurin) | W M | Angry IP Scanner on Windows | 56 MB |
| [Node.js](https://nodejs.org) 26 | W M | Jardin, Thermal Printer, Node apps you add from GitHub | 40 to 55 MB |
| [uv](https://docs.astral.sh/uv/) | W M | GPStitch, MeshCore CLI, Python apps you add from GitHub. It also fetches Python | 16 MB, and about 100 MB for Python |
| FFmpeg | W M | GPStitch | 110 MB |
| [Xpdf tools](https://www.xpdfreader.com) 4.06 | M | ripgrep-all | 15 MB |
| ripgrep, Pandoc | W M | ripgrep-all | 45 MB |

Xpdf is fixed to the version named here, and changes with VibeKey itself. **Rosetta** is the exception: only Apple may supply it. On an Apple silicon Mac, the first launch of PhotoRec or TestDisk asks Apple's own installer for it, in the terminal window, so do that while online.

### General tools

| Tool | OS | What it is |
|---|---|---|
| ripgrep, fd | W M | Fast text and file search |
| jq | W M | JSON processor |
| bottom | W M | System monitor |
| yt-dlp | W M | Video and audio downloader |
| FFmpeg | W M | Audio and video conversion |
| ImageMagick | W | Picture conversion and editing |
| Pandoc | W M | Document conversion |
| LibreOffice | W M | Office suite |
| [Picture ID](#picture-id) | W M | Says what is in a picture, with [Qwen3.5 2B](https://huggingface.co/Qwen/Qwen3.5-2B) |
| mpv | W M | Media player |
| LocalSend | W M | Send files to nearby devices without internet |
| DOSBox Staging | W M | Run DOS programs and games |
| Pixelorama | W M | Pixel art editor |
| Flow Launcher | W | Keyboard app launcher |
| GPStitch | W M | GPS overlays for video (needs `uv`) |

A second catalog, `examples-ben-vibe`, holds templates for running local project folders. It is off by default.

## Tool guides

### Maps

Open **Maps** on the left, find a US state or a country and press **Download**. When it is done, press **Open**: the map appears in your browser and needs no internet. All maps are made from OpenStreetMap, with streets, buildings and house numbers.

**US states**, with DC, Puerto Rico and the US Virgin Islands:

- Most take 100 to 400 MB; the largest are Texas, California and New York with about 820 MB each. The files come from [Geofabrik](https://download.geofabrik.de/north-america/us.html).
- The states you have open together, as one map. A strip of the neighbouring states is included.
- Search finds towns, streets and named places such as shops, schools and hospitals. It does not find house numbers, though the map shows them. "Near" in the results means the closest town, not the postal address.
- **Alaska** is only part of the map of the whole United States, because its own file is 28 GB.

**Countries and larger areas** come from [Kiwix](https://download.kiwix.org/zim/maps/). The first one also installs Kiwix, which shows them. Andorra is 125 MB, the United Kingdom 1.8 GB, the whole United States 15 GB. To find a town there, type its name at the top and **pick it from the list** that appears; pressing Enter alone finds nothing.

- **A download can be stopped and continued.** It goes on by itself after a short break in the connection. The files of states are renewed every day, so one that was stopped has to start again the next day.
- The maps are for looking things up. They do not give directions and do not know where you are.
- USB sticks formatted as FAT32 cannot hold files above 4 GB. VibeKey says so before it starts.
- States are kept in `Data/maps/`, the others in `Data/kiwix/`. On the command line: `vibekey maps`, `vibekey maps alabama`, `vibekey maps open alabama`.

### Offline reference (Kiwix)

Save `.zim` files into `Data/kiwix/`, then press **Launch** on Kiwix. It serves every file in that folder, maps of countries included, at `http://127.0.0.1:8791`.

- **Wikipedia, medical and repair references:** [library.kiwix.org](https://library.kiwix.org/).
- After adding files, close the server window and launch again.

VibeKey uses Kiwix's server, not its desktop reader, because the reader cannot display the current map files.

### Local AI (llama.cpp)

Save one or more `.gguf` model files into `Data/llama-cpp/` ([models on Hugging Face](https://huggingface.co/models?library=gguf)), then press **Launch**. A chat page opens at `http://127.0.0.1:8792`; pick a model there.

- A model has to fit in memory. A file of a few GB suits most computers. A graphics card with enough memory makes it much faster.
- The Windows build uses Vulkan, so it works with NVIDIA, AMD and Intel graphics, or the processor alone.
- On a Mac it needs Apple silicon: the project stopped building for Intel Macs in December 2026.
- The program is small (about 110 MB on Windows). Models are the large part.
- **Your browser keeps the chat history**, so it does not travel with the drive.
- Small models get facts wrong. Check anything that matters against a reference in Kiwix or your manuals.

### Voice to text

Open **Voice to text** on the left and press the set-up button. VibeKey first looks for the speech model on this computer (the Hugging Face cache, Downloads and the folders of common dictation apps) and copies it if the files are exactly right. Otherwise it downloads it: about 500 MB, 770 MB once installed.

Then choose or drop in an audio or video file, or press **Record**. The text can be copied or saved, also as subtitles with times.

- Everything runs on this computer, on the processor alone, and recordings are deleted from VibeKey's folder as soon as they are done. A minute of speech takes a few seconds on a desktop PC.
- It understands 25 European languages and works out which one it hears. It does not translate and does not tell speakers apart.
- Text appears a few minutes of speech at a time, so a short recording shows nothing until it is finished.
- Most files are read by the browser. For the rest, install **FFmpeg** from Discover.
- On the command line: `vibekey transcribe talk.wav`, or `--json` for times. Files other than 16-bit mono WAV need FFmpeg there.
- Uninstalling also deletes the model.

### Picture ID

Open **Picture ID** on the left and press the set-up button. VibeKey first looks for the model on this computer (the Hugging Face cache, LM Studio, Ollama, llama.cpp and Downloads) and copies it if the files are exactly right. Otherwise it downloads it: about 2 GB.

Then choose, drop or paste a picture. VibeKey says what it shows. After that you can ask questions about it ("What does the sign say?"), or type a word and press **Show where** to have every one of them marked.

- **It is often wrong, and sounds just as sure when it is.** In a test on 52 photos it named 14 of 17 objects, dishes and landmarks, but only 15 of 35 plants, animals and mushrooms. Never use it to decide what is safe to eat or touch.
- Everything runs on this computer. With a graphics card an answer takes about a second, without one about 20 seconds or more. The first one is slower because the model has to load.
- The model stays in memory (about 3 GB) for five minutes after the last question.
- iPhone (HEIC), camera RAW and Photoshop files need ImageMagick on Windows; a Mac reads them itself.
- On the command line: `vibekey identify photo.jpg`, with `--ask "…"` for a question or `--find <thing>` for where something is.
- Uninstalling also deletes the model.

### Convert files

Open **Convert files** on the left, choose or drop in files, and pick what each kind should become. Results go to `Data/converted/`; the originals are not touched and nothing is overwritten.

| Files | Can become | Tool | Download |
|---|---|---|---|
| Pictures: JPG, PNG, WebP, HEIC, TIFF, SVG, PSD, camera RAW and more | JPG, PNG, WebP, AVIF, JPEG XL, GIF, TIFF, BMP, ICO, PDF | ImageMagick | 12 MB |
| Video | MP4, MKV, MOV, WebM, GIF, or only the sound | FFmpeg | 110 MB |
| Sound | MP3, M4A, WAV, FLAC, OGG, Opus, AIFF | FFmpeg | 110 MB |
| Text: Markdown, Word, HTML, EPUB, LaTeX | Each other, plain text | Pandoc | 43 MB |
| Office files | PDF, Word, Excel, PowerPoint, OpenDocument, CSV | LibreOffice | 375 MB (1.6 GB installed) |
| E-books, PDF | EPUB, MOBI, AZW3, PDF; PDF pages as pictures | calibre | 300 MB |
| ZIP and tar archives | Each other | Built into the system | – |

- VibeKey installs a tool the first time a conversion needs it, after asking. They also appear as apps of their own.
- Video that only needs another container (MKV to MP4, say) is copied without loss, which takes seconds. Otherwise it is encoded again.
- PDF to Word or text is a best guess: a PDF does not store paragraphs or tables. Scanned pages have no text to convert.
- A spreadsheet with several sheets, or a PDF turned into pictures, gives a folder of files.
- On a Mac, pictures go through the system's own converter. Nothing is downloaded, and they can become JPG, PNG, GIF, TIFF, BMP or PDF. SVG drawings cannot be converted there. ImageMagick's Mac build is not used because it only runs where Homebrew is installed.
- On the command line: `vibekey convert photo.heic --to jpg`. The result goes beside the file, or into `--out <folder>`.

### Recovering a damaged drive (PhotoRec, TestDisk)

1. **Stop using the drive.** Anything written to it can destroy what you want back.
2. Run **PhotoRec** first. It only reads the damaged drive. Save the recovered files to a **different** drive with enough space.
3. Run **TestDisk** only after you have what you can. It repairs partition tables and boot sectors, which **writes to the disk**.

Both ask for administrator rights on Windows. On a Mac they offer `sudo`, and Apple silicon needs Rosetta, which the first launch offers to install. Read the [official guides](https://www.cgsecurity.org/wiki/Main_Page) before changing anything.

A drive that clicks, disappears or takes minutes to respond is failing physically. Software makes that worse; get it imaged or professionally recovered.

### Books and manuals (calibre)

calibre keeps its library in `Data/calibre/library/` and its settings in `Data/calibre/config/`. A calibre you already have installed is separate and is not changed. On first launch it may show its setup wizard; keep the suggested library folder.

### Jardin and the thermal printer

Both install from their `main` branch and run their setup with VibeKey's own Node.js.

- **Jardin** opens at `http://127.0.0.1:8793` with a sample garden. Its data is in `Data/jardin/garden/`, separate from any other copy of Jardin you run.
- **Thermal Printer:** **Launch** shows the printer's status. It does not register the MCP server with any assistant.

## Add your own apps

**From GitHub:** press **+ Add from GitHub**, paste `owner/repo` or a URL, and press **Inspect**. VibeKey looks at the releases and files, proposes a manifest and warns about guesses. Read it, especially any setup commands, which run on your computer with your permissions. Then save or install. Saved entries go to `Catalog/user/`.

From the [command line](#command-line): `add-github owner/repo --save --install`.

**By hand:** write a manifest into `Catalog/user/<id>.json`, or add a catalog file of your own as `Catalog/<name>.json`. A local folder can be an app too. See [docs/MANIFESTS.md](docs/MANIFESTS.md).

## Folders, settings and updates

```
VibeKey.exe / VibeKey.app          the program
VibeKeyFiles/
├─ config.json                     settings (created when one changes)
├─ Catalog/
│  ├─ starter.json                 the public tools
│  ├─ mine.json                    your own tools
│  ├─ examples-ben-vibe.json       local-folder templates (off by default)
│  └─ user/                        apps added from GitHub
├─ Apps/<id>/                      installed on Windows
│  ├─ .rollback/<id>/              the previous version
│  └─ .staging/                    scratch space for installs
├─ Apps-mac/, Apps-mac-intel/      installed on a Mac
├─ Data/converted/                 results of Convert files
└─ Data/<id>/                      your data for each app
   └─ .vibekey/                    the launcher's page, update and GitHub cache
```

**To back up or move**, copy the program and `VibeKeyFiles` with the launcher closed.

**Your data.** Tools that accept a data location are pointed at `Data/<id>/`: Kiwix, llama.cpp, calibre, LibreOffice, PhotoRec, TestDisk, Jardin and the thermal printer. Updating, rolling back and uninstalling leave `Data/` alone, apart from a `.cache` folder that only holds what an install fetches again; only `vibekey remove <id> --purge` deletes it. Settings a tool insists on keeping in its own folder (Flow Launcher's `UserData/`) follow it through updates and rollbacks, wait in `Data/<id>/.persist/` after an uninstall, and return with the next install. Other tools keep settings wherever they normally would.

### `config.json`

| Key | Default | Meaning |
|---|---|---|
| `port` | `4490` | Launcher port |
| `host` | `127.0.0.1` | `127.0.0.1` or `localhost`; never the network |
| `pinned` | `[]` | Favorites |
| `catalogs` | starter on, examples off | Which catalog files are on |
| `useGhToken` | `true` | Use `gh auth token` for GitHub requests |
| `appMode` | `true` | Open in an app window rather than a tab |

### Environment variables

| Variable | Use |
|---|---|
| `VIBEKEY_ROOT` | Use another folder for apps, data and settings |
| `GITHUB_TOKEN`, `GH_TOKEN` | GitHub sign-in; read at run time, never saved |
| `VIBEKEY_NO_GH_TOKEN=1` | Do not ask `gh` for a token |
| `VIBEKEY_GITHUB_API`, `VIBEKEY_GIT_BASE` | Point at another GitHub server (mainly for tests). The token is sent to the API address you give |

Launched apps receive `VIBEKEY_ROOT`, `VIBEKEY_APP_DIR` and `VIBEKEY_DATA_DIR`.

### Updating VibeKey itself

Quit VibeKey and replace the program with the newer one. `VibeKeyFiles` stays as it is.

The copies of the shipped `Catalog/*.json` are brought up to date when VibeKey starts. A copy you edited is left alone, so put your own entries in `Catalog/user/` or a file of your own.

## Command line

On a Mac, use `VibeKey.app/Contents/MacOS/VibeKey <command>`. `VibeKey.exe` is a window program, so a Windows terminal shows its output only when it is passed on: `VibeKey.exe list | more`. From source, use `VibeKey.cmd <command>` or `./VibeKey.command <command>`, which have no such limit.

```
ui [--port N] [--no-open]                     start the launcher
list [--installed] [--category <name>] [--json]
info <id>                                     manifest and install state
check-updates [ids…] [--catalog] [--json]     read-only; --catalog checks everything
install <id…>       update <id…> | --all
rollback <id>       remove <id> [--purge]     --purge also deletes Data/<id>/
repair <id…> | --all                          download damaged apps again; --all takes every broken one
launch <id>         open <id>                 open = show the app's folder
transcribe <file> [--json]                    recording to text
identify <picture> [--ask <question> | --find <thing>] [--json]
maps [<place>] [--json]   maps open <place>    list, download or show offline maps
convert <file…> --to <format> [--out <dir>]   without --to, lists the formats
add-github <owner/repo|url> [--save] [--install] [--json]
pin <id> | unpin <id>
catalog list | enable <name> | disable <name>
elsewhere [--install] [--json]                apps the drive has for its other systems but not here
export [file]       import <file> [--install]
clean [--json]                                delete the previous versions kept for rollback
health [--json]                               read-only report; exit 1 on problems
```

`--root <dir>` works with every command. Exit codes: `0` success, `1` failure (including anything `check-updates` could not resolve), `2` unknown command or option.

## Troubleshooting

| Problem | What to do |
|---|---|
| "Unzip VibeKey first" or "Move VibeKey to a folder of its own" | It was opened inside the zip or in Downloads, where macOS and Windows run a temporary copy. Move it and open it there |
| The window says the page cannot be reached | VibeKey has stopped. Open it again |
| "Port 4490 is in use" (from source only) | `VibeKey.cmd ui --port 4500`, or set `port` in `config.json`. The downloaded program takes the next free port by itself |
| Launching a web tool shows a different program's page | Something else is using its port (8791 Kiwix, 8792 llama.cpp, 8793 Jardin). Close it |
| A card says "Damaged", or a program does not start | Press **Repair**. A drive pulled out during an install, or a virus scanner, can leave a program missing or empty |
| "The drive is full" or "needs at least … of free space" | Nothing was changed. **Portable folder** shows what takes the most space and can delete rollback copies |
| "GitHub API rate limit reached" | Run `gh auth login`, or wait an hour |
| Thermal Printer fails with 404 | The repository is private: `gh auth login` |
| "… is still in use" or "is the app still running?" | Close the app **and its terminal window**, then retry. Nothing was changed |
| "The download stopped: nothing arrived for 60 seconds" | The connection dropped. Try again; slow but steady downloads are not cut off |
| Kiwix says "Nothing to open yet" | Get a map on the Maps page, or put `.zim` files in `Data/kiwix/` |
| llama.cpp says "No models yet" | Put `.gguf` files in `Data/llama-cpp/` and relaunch |
| A card shows "Latest version unknown" | Its source could not be reached or its download name changed. Run `check-updates <id>` for the reason |

Install warnings are recorded in `Apps/<id>/.vibekey.json`. `health` lists broken installs.

## Limits

- **"Portable" means VibeKey and its own files.** VibeKey writes nothing to the Windows Registry or system folders, but it cannot control what every program does. Arduino IDE keeps board packages in your user profile, some tools use the system temp folder, Mac apps may use `~/Library`, and chat history from web tools stays in your browser. Only some tools have been checked.
- **Kiwix, PhotoRec, TestDisk, LibreOffice, Picture ID and Voice to text are pinned versions.** They change only when the catalog is edited.
- **It is not a sandbox.** Setup steps and installed programs run with your permissions.
- **macOS has had less testing** than Windows: automated installs only, no hands-on use.

## How updates and safety work

- A release download is checked for size and against the SHA-256 GitHub publishes for it, or one pinned in the manifest. Where there is no checksum, only the size is checked and a warning is recorded. Repository downloads have no checksum.
- A new version is unpacked into a scratch folder and only then swapped in. If any step fails, the old version stays.
- Repository installs made with `git` only fast-forward. Local edits are never discarded: update and rollback refuse and list the files.
- Archives are fully validated before anything is written, so a crafted archive cannot write outside its folder.
- The launcher listens only on your own computer and refuses requests from other websites.

More detail is in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Development

VibeKey is Node.js (22.13 or newer) and TypeScript with one runtime dependency, and a page with no build step. `VibeKey.cmd` on Windows and `./VibeKey.command` on macOS build the source when it changed and open the launcher, with `Apps`, `Data` and the rest in the source folder. They use a Node.js unzipped into `Runtime\node\` or `Runtime/node-mac/` before an installed one.

```sh
npm install
npx playwright install chromium   # once, for the UI test
npm run check                     # typecheck, build, tests
npm run test:live                 # read-only checks of the starter catalog against the live sources
npm run test:install              # really install the public tools for this system into a temp folder
npm run test:install -- kiwix     # only the named tools
npm run package                   # build the download for this system into release/
npm run test:package              # use that download in an empty folder
```

See [HANDOFF.md](HANDOFF.md) before changing anything.
