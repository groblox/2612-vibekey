import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { loadCatalog } from '../src/core/catalog.js';
import { Converter, type RunTool } from '../src/core/convert.js';
import { Engine, findByGlob } from '../src/core/engine.js';
import { gunzipFiles } from '../src/core/extract.js';
import { assertManifest, forPlatform } from '../src/core/manifest.js';
import { programDir, rootPaths } from '../src/core/paths.js';
import { writeInstalled } from '../src/core/state.js';
import { startServer } from '../src/server/server.js';
import { cleanupTmp, makeRoot, releaseManifest, tmpDir } from './helpers/env.js';

afterEach(cleanupTmp);

// A Mac writes `._name` beside every file that has extended attributes when the drive is exFAT, FAT32 or NTFS.
// Each holds a few bytes of attributes, never the file's content.
const junk = (dir: string, name: string): void => void fs.writeFileSync(path.join(dir, `._${name}`), Buffer.from([0, 5, 0x16, 7, 0, 2, 0, 0]));

describe('files a Mac leaves beside the real ones on a USB drive', () => {
  it('gunzip leaves `._` files alone instead of failing with "incorrect header check"', async () => {
    const dir = tmpDir();
    fs.writeFileSync(path.join(dir, 'index.html.gz'), gzipSync('<h1>mesh</h1>'));
    junk(dir, 'index.html.gz');
    await gunzipFiles(dir);
    expect(fs.readFileSync(path.join(dir, 'index.html'), 'utf8')).toBe('<h1>mesh</h1>');
  });

  it('a program is found by its own name, not by the `._` or `.DS_Store` file beside it', () => {
    const dir = tmpDir();
    fs.mkdirSync(path.join(dir, 'ripgrep-14'));
    for (const d of ['', 'ripgrep-14']) {
      const at = path.join(dir, d);
      junk(at, 'rg');
      fs.writeFileSync(path.join(at, '.DS_Store'), 'Bud1');
      fs.writeFileSync(path.join(at, 'rg'), 'program');
    }
    expect(findByGlob(dir, '**/rg')).toBe(path.join(dir, 'rg'));
    expect(findByGlob(dir, '**/*rg')).toBe(path.join(dir, 'rg'));
    expect(findByGlob(dir, '**/*')).toBe(path.join(dir, 'rg'));
    expect(findByGlob(dir, '.*')).toBeNull();
    fs.rmSync(path.join(dir, 'rg'));
    expect(findByGlob(dir, '**/*rg')).toBe(path.join(dir, 'ripgrep-14', 'rg'));
  });

  it('scripts/package.mjs collectAssetFiles skips .DS_Store, ._ AppleDouble, and Catalog/user files', async () => {
    const { collectAssetFiles } = (await import('../scripts/package.mjs' as string)) as {
      collectAssetFiles: (dirs?: string[], baseDir?: string) => Record<string, string>;
    };
    const base = tmpDir();
    fs.mkdirSync(path.join(base, 'ui', 'sub'), { recursive: true });
    fs.mkdirSync(path.join(base, 'Catalog', 'user'), { recursive: true });
    fs.writeFileSync(path.join(base, 'ui', 'index.html'), '<h1>ok</h1>');
    fs.writeFileSync(path.join(base, 'ui', '.DS_Store'), 'Bud1');
    fs.writeFileSync(path.join(base, 'ui', '._index.html'), 'junk');
    fs.writeFileSync(path.join(base, 'ui', 'sub', '.DS_Store'), 'Bud1');
    fs.writeFileSync(path.join(base, 'Catalog', 'starter.json'), '{}');
    fs.writeFileSync(path.join(base, 'Catalog', '.DS_Store'), 'Bud1');
    fs.writeFileSync(path.join(base, 'Catalog', '._starter.json'), 'junk');
    fs.writeFileSync(path.join(base, 'Catalog', 'user', 'custom.json'), '{}');

    const keys = Object.keys(collectAssetFiles(['ui', 'Catalog'], base)).sort();
    expect(keys).toEqual(['Catalog/starter.json', 'ui/index.html']);
  });

  it('a `._` file in a catalog folder is not read as a catalog', () => {
    const root = tmpDir();
    const p = rootPaths(root);
    fs.mkdirSync(p.catalog, { recursive: true });
    fs.mkdirSync(p.userCatalog, { recursive: true });
    fs.writeFileSync(path.join(p.catalog, 'a.json'), JSON.stringify({ name: 'a', entries: [] }));
    junk(p.catalog, 'a.json');
    junk(p.userCatalog, 'mine.json');
    const loaded = loadCatalog(p, { version: 1, catalogs: { a: true } } as never);
    expect(loaded.errors).toEqual([]);
    expect(loaded.sources.map((s) => s.file)).toEqual(['a.json']);
  });

  it('Converter.convert ignores non-empty `._` and `.DS_Store` files in single-step and multi-step conversions', async () => {
    const pandoc = releaseManifest({ id: 'pandoc', name: 'Pandoc', repo: 'acme/pandoc', asset: { pattern: '*.zip' }, launch: { kind: 'exe', path: 'pandoc.exe' } });
    const libreoffice = releaseManifest({ id: 'libreoffice', name: 'LibreOffice', repo: 'acme/lo', asset: { pattern: '*.zip' }, launch: { kind: 'exe', path: 'soffice.exe' } });
    const root = makeRoot([pandoc, libreoffice]);
    const engine = new Engine({ root, platform: 'win32', arch: 'x64' });
    for (const [m, bin] of [[pandoc, 'pandoc.exe'], [libreoffice, 'soffice.exe']] as const) {
      const dir = engine.appDir(m.id);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, bin), 'MZ');
      writeInstalled(dir, { id: m.id, type: m.type, version: '1', installedAt: new Date().toISOString(), method: 'release', manifest: m });
    }

    const seenInputs: string[] = [];
    const run: RunTool = async (file, args, { cwd }) => {
      const tool = path.basename(file).replace(/\.exe$/, '');
      if (tool === 'pandoc') {
        fs.writeFileSync(path.join(cwd, 'out.docx'), 'real docx');
        junk(cwd, 'out.docx');
        fs.writeFileSync(path.join(cwd, '.DS_Store'), 'Bud1finder-junk');
      } else {
        seenInputs.push(path.basename(args.at(-1)!));
        fs.writeFileSync(path.join(cwd, 'out.pdf'), '%PDF-1.4 real');
        junk(cwd, 'out.pdf');
        fs.writeFileSync(path.join(cwd, '.DS_Store'), 'Bud1finder-junk');
      }
      return '';
    };

    const converter = new Converter(engine, run);
    const src = path.join(tmpDir(), 'notes.md');
    fs.writeFileSync(src, '# hello');

    // Single-step: must return a single .docx file, not a multi-file folder containing ._out.docx
    const docx = await converter.convert(src, 'notes.md', 'docx');
    expect(fs.statSync(docx).isFile()).toBe(true);
    expect(path.basename(docx)).toBe('notes.docx');
    expect(fs.readFileSync(docx, 'utf8')).toBe('real docx');

    // Multi-step (md -> docx -> pdf): step 2 must receive out.docx, not ._out.docx
    const pdf = await converter.convert(src, 'notes.md', 'pdf');
    expect(seenInputs).toEqual(['out.docx']);
    expect(fs.statSync(pdf).isFile()).toBe(true);
    expect(path.basename(pdf)).toBe('notes.pdf');
    expect(fs.readFileSync(pdf, 'utf8')).toBe('%PDF-1.4 real');
  });

  it('prepareLaunch relocates a uv github-repo venv when the portable root moves', () => {
    const manifest = {
      id: 'meshcore-cli',
      name: 'MeshCore CLI',
      description: 'CLI',
      category: 'Radio & Hardware' as const,
      type: 'github-repo' as const,
      repo: 'meshcore-dev/meshcore-cli',
      track: 'release' as const,
      method: 'zipball' as const,
      setup: [{ command: 'uv', args: ['sync'] }],
      needs: ['uv'],
      env: { UV_PROJECT_ENVIRONMENT: '{cache}/venv' },
      launch: { kind: 'command' as const, command: 'uv', args: ['run', 'meshcli'], console: true },
    };

    // Windows drive letter change
    const winRoot = makeRoot([manifest]);
    const winEngine = new Engine({ root: winRoot, platform: 'win32', arch: 'x64' });
    const winApp = winEngine.appDir(manifest.id);
    fs.mkdirSync(winApp, { recursive: true });
    writeInstalled(winApp, { id: manifest.id, type: 'github-repo', version: '1.0', installedAt: new Date().toISOString(), method: 'zipball', manifest });
    const winVenv = path.join(winEngine.paths.data, manifest.id, '.cache', 'venv');
    fs.mkdirSync(winVenv, { recursive: true });
    fs.writeFileSync(path.join(winVenv, 'pyvenv.cfg'), 'home = X:\\OldDrive\\Data\\uv\\.cache\\python\\cpython-3.12\r\nversion_info = 3.12\r\n');
    winEngine.prepareLaunch(manifest.id);
    expect(fs.readFileSync(path.join(winVenv, 'pyvenv.cfg'), 'utf8')).toBe(
      `home = ${path.join(winEngine.paths.data, 'uv', '.cache', 'python', 'cpython-3.12')}\r\nversion_info = 3.12\r\n`,
    );

    // macOS volume rename
    const macRoot = makeRoot([manifest]);
    const macEngine = new Engine({ root: macRoot, platform: 'darwin', arch: 'arm64' });
    const macApp = macEngine.appDir(manifest.id);
    fs.mkdirSync(macApp, { recursive: true });
    writeInstalled(macApp, { id: manifest.id, type: 'github-repo', version: '1.0', installedAt: new Date().toISOString(), method: 'zipball', manifest });
    const macVenv = path.join(macEngine.placeholders(manifest.id).cache!, 'venv');
    fs.mkdirSync(macVenv, { recursive: true });
    fs.writeFileSync(
      path.join(macVenv, 'pyvenv.cfg'),
      'home = /Volumes/OLDUSB/VibeKey/Data/uv/.cache-mac-arm64/python/cpython-3.12/bin\nversion_info = 3.12\n',
    );
    macEngine.prepareLaunch(manifest.id);
    expect(fs.readFileSync(path.join(macVenv, 'pyvenv.cfg'), 'utf8')).toBe(
      `home = ${path.join(macEngine.paths.data, 'uv', '.cache-mac-arm64', 'python', 'cpython-3.12', 'bin')}\nversion_info = 3.12\n`,
    );
  });

  it('physically moving the portable root relocates uv venv paths & symlinks and keeps appEnv inside the new root', () => {
    const starter = JSON.parse(fs.readFileSync(path.join(programDir(), 'Catalog', 'starter.json'), 'utf8')) as { entries: unknown[] };
    const byId = new Map(starter.entries.map(assertManifest).map((m) => [m.id, m]));
    const uv = forPlatform(byId.get('uv')!, process.platform, process.arch)!;
    const mesh = forPlatform(byId.get('meshcore-cli')!, process.platform, process.arch)!;

    const parent = tmpDir();
    const oldRoot = path.join(parent, 'DriveD');
    const newRoot = path.join(parent, 'USB Drive E');
    const e1 = new Engine({ root: oldRoot });
    fs.writeFileSync(path.join(e1.paths.catalog, 'starter.json'), JSON.stringify({ name: 'starter', entries: [uv, mesh] }));
    e1.reload();

    for (const [m, files] of [
      [uv, [[process.platform === 'win32' ? 'uv.exe' : 'uv', 'uv']]],
      [mesh, [['pyproject.toml', '[project]\nname="mesh"\n']]],
    ] as const) {
      const dir = e1.appDir(m.id);
      fs.mkdirSync(dir, { recursive: true });
      for (const [name, data] of files) fs.writeFileSync(path.join(dir, name), data);
      writeInstalled(dir, { id: m.id, type: m.type, version: '1.0', installedAt: new Date().toISOString(), method: m.type === 'github-repo' ? 'zipball' : 'release', manifest: m });
    }

    const oldCache = e1.placeholders('meshcore-cli').cache!;
    const oldVenv = path.join(oldCache, 'venv');
    const oldPyDir = path.join(e1.placeholders('uv').cache!, 'python', 'cpython-3.12');
    fs.mkdirSync(oldVenv, { recursive: true });
    fs.mkdirSync(oldPyDir, { recursive: true });
    const oldExe = path.join(oldPyDir, process.platform === 'win32' ? 'python.exe' : 'bin/python3');
    fs.mkdirSync(path.dirname(oldExe), { recursive: true });
    fs.writeFileSync(oldExe, 'py');
    fs.writeFileSync(
      path.join(oldVenv, 'pyvenv.cfg'),
      `home = ${path.dirname(oldExe)}\nexecutable = ${oldExe}\ncommand = /keep/original/command\n`,
    );
    if (process.platform !== 'win32') {
      fs.mkdirSync(path.join(oldVenv, 'bin'), { recursive: true });
      fs.symlinkSync(oldExe, path.join(oldVenv, 'bin', 'python3'));
    }

    // Physically move the entire portable root folder.
    fs.renameSync(oldRoot, newRoot);

    const e2 = new Engine({ root: newRoot });
    e2.prepareLaunch('meshcore-cli');

    const newVenv = path.join(e2.placeholders('meshcore-cli').cache!, 'venv');
    const newExe = path.join(e2.placeholders('uv').cache!, 'python', 'cpython-3.12', process.platform === 'win32' ? 'python.exe' : 'bin/python3');
    const cfg = fs.readFileSync(path.join(newVenv, 'pyvenv.cfg'), 'utf8');
    expect(cfg).toBe(`home = ${path.dirname(newExe)}\nexecutable = ${newExe}\ncommand = /keep/original/command\n`);
    if (process.platform !== 'win32') {
      expect(fs.readlinkSync(path.join(newVenv, 'bin', 'python3'))).toBe(newExe);
    }

    const env = e2.appEnv('meshcore-cli');
    for (const key of ['VIBEKEY_ROOT', 'VIBEKEY_APP_DIR', 'VIBEKEY_DATA_DIR', 'UV_PROJECT_ENVIRONMENT', 'UV_CACHE_DIR', 'UV_PYTHON_INSTALL_DIR', 'UV_TOOL_DIR', 'UV_TOOL_BIN_DIR']) {
      expect(env[key], key).toContain(newRoot);
      expect(env[key], key).not.toContain(oldRoot);
    }
  });

  it.skipIf(process.platform === 'win32')('ripgrep-all bin/rga wrapper passes portable config/cache paths and survives root moves', () => {
    const starter = JSON.parse(fs.readFileSync(path.join(programDir(), 'Catalog', 'starter.json'), 'utf8')) as { entries: unknown[] };
    const rga = forPlatform(assertManifest(starter.entries.find((e) => (e as { id: string }).id === 'ripgrep-all')), 'darwin', 'arm64')!;
    const wrapperSource = rga.files!['bin/rga']!;

    const parent = tmpDir();
    const root1 = path.join(parent, 'USB One');
    const root2 = path.join(parent, 'USB Two');
    const appDir = path.join(root1, 'Apps-mac', 'ripgrep-all');
    const dataDir = path.join(root1, 'Data', 'ripgrep-all');
    fs.mkdirSync(path.join(appDir, 'bin'), { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });

    // Fake rga binary that prints each argument on its own line.
    fs.writeFileSync(path.join(appDir, 'rga'), '#!/bin/sh\nfor a in "$@"; do printf "%s\\n" "$a"; done\n');
    fs.chmodSync(path.join(appDir, 'rga'), 0o755);
    fs.writeFileSync(path.join(appDir, 'bin', 'rga'), wrapperSource);
    fs.chmodSync(path.join(appDir, 'bin', 'rga'), 0o755);

    const out1 = execFileSync(path.join(appDir, 'bin', 'rga'), ['solar panel', 'doc.pdf'], {
      env: { ...process.env, VIBEKEY_DATA_DIR: dataDir },
      encoding: 'utf8',
    }).trim().split('\n');
    expect(out1).toEqual([
      '--rga-no-cache',
      `--rga-config-file=${path.join(dataDir, 'config.jsonc')}`,
      `--rga-cache-path=${path.join(dataDir, 'cache')}`,
      'solar panel',
      'doc.pdf',
    ]);
    expect(fs.readFileSync(path.join(dataDir, 'config.jsonc'), 'utf8')).toBe('{}\n');
    expect(fs.existsSync(path.join(dataDir, 'cache'))).toBe(true);

    // Custom config must be preserved, and moving the portable root must resolve dynamically.
    fs.writeFileSync(path.join(dataDir, 'config.jsonc'), '{"custom":true}\n');
    fs.renameSync(root1, root2);
    const movedApp = path.join(root2, 'Apps-mac', 'ripgrep-all');
    const movedData = path.join(root2, 'Data', 'ripgrep-all');
    const out2 = execFileSync(path.join(movedApp, 'bin', 'rga'), ['--help'], {
      env: { ...process.env, VIBEKEY_DATA_DIR: movedData },
      encoding: 'utf8',
    }).trim().split('\n');
    expect(out2).toEqual([
      '--rga-no-cache',
      `--rga-config-file=${path.join(movedData, 'config.jsonc')}`,
      `--rga-cache-path=${path.join(movedData, 'cache')}`,
      '--help',
    ]);
    expect(fs.readFileSync(path.join(movedData, 'config.jsonc'), 'utf8')).toBe('{"custom":true}\n');
  });

  it('keeps Catalog/mine.json disabled by default through Engine and /api/state until opted in', async () => {
    const root = tmpDir();
    const engine = new Engine({ root });
    const srv = await startServer({ engine, port: 0 });
    try {
      const state1 = (await (await fetch(`${srv.url}/api/state`)).json()) as {
        apps: { id: string }[];
        catalogs: { name: string; enabled: boolean }[];
        catalogErrors: string[];
      };
      expect(state1.catalogErrors).toEqual([]);
      expect(state1.catalogs.find((c) => c.name === 'starter')?.enabled).toBe(true);
      expect(state1.catalogs.find((c) => c.name === 'mine')?.enabled).toBe(false);
      expect(state1.apps.some((a) => a.id === 'jardin')).toBe(false);
      expect(state1.apps.some((a) => a.id === 'thermal-printer-mcp')).toBe(false);

      const res = await fetch(`${srv.url}/api/catalogs`, {
        method: 'POST',
        headers: { 'x-vibekey': '1', 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'mine', enabled: true }),
      });
      expect(res.status).toBe(200);
      const state2 = (await res.json()) as typeof state1;
      expect(state2.catalogs.find((c) => c.name === 'mine')?.enabled).toBe(true);
      expect(state2.apps.some((a) => a.id === 'jardin')).toBe(true);
      if (process.platform === 'win32') expect(state2.apps.some((a) => a.id === 'thermal-printer-mcp')).toBe(true);
    } finally {
      await srv.close();
    }
  });
});
