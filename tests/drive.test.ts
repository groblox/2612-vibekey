import fs from 'node:fs';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { loadCatalog } from '../src/core/catalog.js';
import { findByGlob } from '../src/core/engine.js';
import { gunzipFiles } from '../src/core/extract.js';
import { rootPaths } from '../src/core/paths.js';
import { cleanupTmp, tmpDir } from './helpers/env.js';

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
});
