import fs from 'node:fs';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { loadCatalog } from '../src/core/catalog.js';
import { Converter, type RunTool } from '../src/core/convert.js';
import { Engine, findByGlob } from '../src/core/engine.js';
import { gunzipFiles } from '../src/core/extract.js';
import { rootPaths } from '../src/core/paths.js';
import { writeInstalled } from '../src/core/state.js';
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

  it('a program is found by its own name, not by the `._` file beside it', () => {
    const dir = tmpDir();
    fs.mkdirSync(path.join(dir, 'ripgrep-14'));
    for (const d of ['', 'ripgrep-14']) {
      const at = path.join(dir, d);
      junk(at, 'rg');
      fs.writeFileSync(path.join(at, 'rg'), 'program');
    }
    expect(findByGlob(dir, '**/rg')).toBe(path.join(dir, 'rg'));
    expect(findByGlob(dir, '**/*rg')).toBe(path.join(dir, 'rg'));
    fs.rmSync(path.join(dir, 'rg'));
    expect(findByGlob(dir, '**/*rg')).toBe(path.join(dir, 'ripgrep-14', 'rg'));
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
});
