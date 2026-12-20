import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ArchiveError, extractTar, extractZip, looksLikeZip } from '../src/core/extract.js';
import { PathSecurityError } from '../src/core/paths.js';
import { cleanupTmp, tmpDir } from './helpers/env.js';
import { makeTar } from './helpers/tar.js';
import { makeZip, type ZipEntry } from './helpers/zip.js';

afterEach(cleanupTmp);

function setup(entries: ZipEntry[]) {
  const work = tmpDir();
  const zip = path.join(work, 'a.zip');
  fs.writeFileSync(zip, makeZip(entries));
  const dest = path.join(work, 'dest');
  return { work, zip, dest };
}

function listAll(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => path.join(e.parentPath, e.name));
}

describe('extractZip', () => {
  it('extracts files and strips a single shared top-level folder', async () => {
    const { zip, dest } = setup([{ name: 'pkg-1.0/' }, { name: 'pkg-1.0/bin/tool.exe', data: 'EXE' }, { name: 'pkg-1.0/README.md', data: 'hi' }]);
    const r = await extractZip(zip, dest);
    expect(r.strippedTopLevel).toBe('pkg-1.0');
    expect(fs.readFileSync(path.join(dest, 'bin', 'tool.exe'), 'utf8')).toBe('EXE');
    expect(fs.existsSync(path.join(dest, 'pkg-1.0'))).toBe(false);
  });

  it('keeps layout when there is no shared top folder, or stripping is disabled', async () => {
    const a = setup([{ name: 'a.txt', data: '1' }, { name: 'sub/b.txt', data: '2' }]);
    await extractZip(a.zip, a.dest);
    expect(fs.existsSync(path.join(a.dest, 'sub', 'b.txt'))).toBe(true);
    const b = setup([{ name: 'top/a.txt', data: '1' }]);
    await extractZip(b.zip, b.dest, { stripTopLevel: false });
    expect(fs.existsSync(path.join(b.dest, 'top', 'a.txt'))).toBe(true);
  });

  it('does not strip a lone top-level file', async () => {
    const { zip, dest } = setup([{ name: 'only.exe', data: 'x' }]);
    await extractZip(zip, dest);
    expect(fs.existsSync(path.join(dest, 'only.exe'))).toBe(true);
  });

  it('ignores __MACOSX resource forks and .DS_Store without breaking stripTopLevel', async () => {
    const { zip, dest } = setup([
      { name: '.DS_Store', data: 'Bud1' },
      { name: '__MACOSX/._pkg-1.0', data: 'junk' },
      { name: 'pkg-1.0/' },
      { name: 'pkg-1.0/.DS_Store', data: 'Bud1' },
      { name: 'pkg-1.0/tool.exe', data: 'EXE' },
    ]);
    const r = await extractZip(zip, dest);
    expect(r.strippedTopLevel).toBe('pkg-1.0');
    expect(fs.readdirSync(dest)).toEqual(['tool.exe']);
    expect(fs.existsSync(path.join(dest, '__MACOSX'))).toBe(false);
    expect(fs.existsSync(path.join(dest, '.DS_Store'))).toBe(false);
  });

  it('ignores .DS_Store in tar archives without breaking stripTopLevel', async () => {
    const work = tmpDir();
    const tar = path.join(work, 'a.tar');
    fs.writeFileSync(
      tar,
      makeTar([
        { name: '.DS_Store', data: 'Bud1' },
        { name: 'pkg-1.0/' },
        { name: 'pkg-1.0/.DS_Store', data: 'Bud1' },
        { name: 'pkg-1.0/bin/tool', data: 'BIN', mode: 0o755 },
      ]),
    );
    const dest = path.join(work, 'dest');
    const r = await extractTar(tar, dest);
    expect(r.strippedTopLevel).toBe('pkg-1.0');
    expect(listAll(dest)).toEqual([path.join(dest, 'bin', 'tool')]);
  });
});

describe('Zip Slip & hostile archives', () => {
  const evil: [string, ZipEntry[]][] = [
    ['parent traversal', [{ name: 'ok.txt', data: 'ok' }, { name: '../evil.txt', data: 'pwn' }]],
    ['nested traversal', [{ name: 'a/b/../../../evil.txt', data: 'pwn' }]],
    ['backslash traversal', [{ name: '..\\..\\evil.txt', data: 'pwn' }]],
    ['absolute unix path', [{ name: '/etc/evil.txt', data: 'pwn' }]],
    ['windows drive path', [{ name: 'C:\\Windows\\evil.txt', data: 'pwn' }]],
    ['alternate data stream', [{ name: 'ok.txt:evil', data: 'pwn' }]],
    ['reserved device name', [{ name: 'dir/NUL', data: 'pwn' }]],
    ['symlink entry', [{ name: 'link', data: '../../outside', mode: 0o120777 }]],
    ['duplicate entries', [{ name: 'a.txt', data: '1' }, { name: 'A.TXT', data: '2' }]],
  ];

  for (const [label, entries] of evil) {
    it(`rejects ${label} and writes nothing`, async () => {
      const { work, zip, dest } = setup(entries);
      await expect(extractZip(zip, dest)).rejects.toSatisfy((e: unknown) => e instanceof ArchiveError || e instanceof PathSecurityError);
      expect(listAll(dest)).toEqual([]); // validation happens before any byte is written
      expect(fs.existsSync(path.join(work, 'evil.txt'))).toBe(false);
      expect(fs.existsSync(path.join(path.dirname(work), 'evil.txt'))).toBe(false);
    });
  }

  it('enforces the total size budget', async () => {
    const { zip, dest } = setup([{ name: 'big.bin', data: Buffer.alloc(2048) }]);
    await expect(extractZip(zip, dest, { maxTotalBytes: 1024 })).rejects.toThrow(/byte limit/);
  });

  it('enforces the entry-count budget', async () => {
    const { zip, dest } = setup(Array.from({ length: 5 }, (_, i) => ({ name: `f${i}.txt`, data: 'x' })));
    await expect(extractZip(zip, dest, { maxEntries: 3 })).rejects.toThrow(/more than 3 entries/);
  });

  it('rejects files that are not zips', async () => {
    const work = tmpDir();
    const f = path.join(work, 'bad.zip');
    fs.writeFileSync(f, 'definitely not a zip');
    await expect(extractZip(f, path.join(work, 'd'))).rejects.toBeInstanceOf(ArchiveError);
    expect(looksLikeZip(f)).toBe(false);
  });

  it('looksLikeZip recognises zips', () => {
    const { zip } = setup([{ name: 'a', data: 'b' }]);
    expect(looksLikeZip(zip)).toBe(true);
  });
});
