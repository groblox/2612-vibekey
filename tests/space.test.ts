// Room on the drive: what takes it up, what may be deleted, and saying so before a download that cannot fit.
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { driveFormat, driveSpace, formatAdvice, isDiskFull } from '../src/core/drive.js';
import { APPS, cleanupTmp, makeEngine, makeRoot, releaseManifest, tmpDir } from './helpers/env.js';
import { MockGithub } from './helpers/mockgithub.js';
import { makeZip } from './helpers/zip.js';

const mock = new MockGithub();
beforeAll(async () => {
  await mock.start();
});
afterAll(() => mock.stop());
beforeEach(() => mock.repos.clear());
afterEach(() => {
  vi.restoreAllMocks();
  cleanupTmp();
});

function publish(tag: string) {
  const repo = mock.repos.get('acme/tool') ?? mock.add({ full_name: 'acme/tool', releases: [] });
  repo.releases = [{ tag, assets: [{ name: `tool-${tag}-win-x64.zip`, data: makeZip([{ name: 'tool.exe', data: `EXE-${tag}` }]) }] }, ...(repo.releases ?? [])];
}
async function updated(over: Record<string, unknown> = {}) {
  const root = makeRoot([releaseManifest(over)]);
  const engine = makeEngine(root, mock);
  publish('v1');
  await engine.install('tool');
  publish('v2');
  await engine.update('tool');
  return { root, engine, old: path.join(root, APPS, '.rollback', 'tool') };
}
const put = (file: string, bytes: number) => (fs.mkdirSync(path.dirname(file), { recursive: true }), fs.writeFileSync(file, Buffer.alloc(bytes)));
const withFree = (free: number) => vi.spyOn(fs.promises, 'statfs').mockResolvedValue({ bavail: free, blocks: free * 2, bsize: 1 } as fs.StatsFs);

/** A folder on a Windows drive. */
const on = (letter: string, ...folders: string[]) => path.win32.join(`${letter}:`, '\\', ...folders);

describe('what takes up the space', () => {
  it('lists the largest first, with data left by apps that are gone, and counts the other systems', async () => {
    const { root, engine } = await updated();
    put(path.join(root, APPS, 'tool', 'big.bin'), 3000);
    put(path.join(root, 'Data', 'tool', 'library.db'), 500);
    put(path.join(root, 'Data', 'old-app', 'model.gguf'), 9000);
    put(path.join(root, 'Data', 'converted', 'a.pdf'), 100);
    put(path.join(root, 'Data', '.vibekey', 'cache', 'x'), 50_000); // VibeKey's own: in the total, not in the list
    const [other, system] = APPS === 'Apps' ? ['Apps-mac', 'Macs with an Apple processor'] : ['Apps', 'Windows'];
    put(path.join(root, other, 'tool', 'tool'), 7000);
    const h = await engine.health({ fresh: true });
    expect(h.space.map((i) => i.name)).toEqual(['old-app', 'Tool', 'Converted files']);
    expect(h.space[0]).toEqual({ id: 'old-app', name: 'old-app', program: 0, data: 9000, previous: 0 });
    expect(h.space[1]).toMatchObject({ id: 'tool', data: 500 });
    expect(h.space[1]!.previous).toBe(h.bytes.rollback);
    expect(h.otherSystems).toEqual([{ system, bytes: 7000 }]);
    expect(h.bytes.otherSystems).toBe(7000);
    expect(h.bytes.total).toBeGreaterThan(h.bytes.apps + h.bytes.data + h.bytes.rollback + 7000);
    expect(h.drive).toMatchObject({ free: expect.any(Number), total: expect.any(Number) });
    expect(h.drive!.free).toBeLessThanOrEqual(h.drive!.total);
  });

  it('knows the room on a drive for a folder that does not exist yet', async () => {
    const there = tmpDir();
    expect((await driveSpace(path.join(there, 'not', 'yet')))!.total).toBe((await driveSpace(there))!.total);
  });
});

describe('deleting rollback copies', () => {
  it('frees their space and leaves the app and its data alone', async () => {
    const { root, engine, old } = await updated();
    put(path.join(root, 'Data', 'tool', 'keep.txt'), 10);
    const before = (await engine.health()).bytes.rollback;
    expect(before).toBeGreaterThan(0);
    expect(await engine.clean()).toEqual({ freed: before, removed: ['tool'], kept: [] });
    expect(fs.existsSync(old)).toBe(false);
    expect(engine.hasRollback('tool')).toBe(false);
    expect((await engine.health()).bytes.rollback).toBe(0);
    expect(fs.readFileSync(path.join(root, APPS, 'tool', 'tool.exe'), 'utf8')).toBe('EXE-v2');
    expect(fs.existsSync(path.join(root, 'Data', 'tool', 'keep.txt'))).toBe(true);
    expect(fs.readdirSync(engine.paths.staging)).toEqual([]);
    expect(await engine.clean()).toEqual({ freed: 0, removed: [], kept: [] });
  });

  it('keeps a copy that is all there is of an app', async () => {
    const { root, engine, old } = await updated();
    fs.rmSync(path.join(root, APPS, 'tool'), { recursive: true });
    fs.mkdirSync(path.join(root, APPS, '.rollback', 'tool.cur-1234'));
    const r = await engine.clean();
    expect(r).toMatchObject({ freed: 0, removed: [] });
    expect(r.kept.map((k) => k.id).sort()).toEqual(['tool', 'tool.cur-1234']);
    expect(fs.existsSync(path.join(old, 'tool.exe'))).toBe(true);
  });

  it('keeps a copy that holds newer settings than the version in use', async () => {
    const { root, engine, old } = await updated({ persist: ['settings'] });
    const mine = path.join(root, APPS, 'tool', 'settings', 'user.json');
    const older = path.join(old, 'settings', 'user.json');
    put(mine, 1);
    put(older, 2);
    const at = Date.now() / 1000;
    fs.utimesSync(mine, at - 100, at - 100);
    fs.utimesSync(older, at, at);
    expect((await engine.clean()).kept).toEqual([{ id: 'tool', reason: 'it holds newer settings than the version in use (settings)' }]);
    expect(fs.existsSync(older)).toBe(true);
    fs.utimesSync(mine, at + 100, at + 100);
    expect((await engine.clean()).removed).toEqual(['tool']);
    expect(fs.existsSync(mine)).toBe(true);
  });
});

describe('a drive that is too full', () => {
  it('is noticed before anything is downloaded or changed', async () => {
    const root = makeRoot([releaseManifest()]);
    const engine = makeEngine(root, mock);
    publish('v1');
    const size = mock.repos.get('acme/tool')!.releases![0]!.assets[0]!.data.length;
    const statfs = withFree(size * 2 - 1);
    await expect(engine.install('tool')).rejects.toThrow(/^Tool needs at least 1 MB of free space while it installs, and this drive has \d+ MB\. Nothing was downloaded\.$/);
    expect(engine.getInstalled('tool')).toBeNull();
    expect(fs.readdirSync(engine.paths.staging)).toEqual([]);
    statfs.mockRestore();
    withFree(size * 2);
    await engine.install('tool');
    expect(engine.getInstalled('tool')?.version).toBe('v1');
  });

  it('is explained when it fills up half way, and the installed version stays', async () => {
    const root = makeRoot([releaseManifest()]);
    const engine = makeEngine(root, mock);
    publish('v1');
    await engine.install('tool');
    publish('v2');
    const mkdir = fs.mkdirSync;
    vi.spyOn(fs, 'mkdirSync').mockImplementation(((p: fs.PathLike, o: fs.MakeDirectoryOptions) => {
      const made = mkdir(p, o);
      // From here on the archive is being written.
      if (/tool-[0-9a-f]{8}$/.test(String(p))) vi.spyOn(fs, 'createWriteStream').mockImplementation(() => { throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' }); });
      return made;
    }) as typeof fs.mkdirSync);
    await expect(engine.update('tool')).rejects.toThrow(/^The drive is full, so Tool was not changed\. Free some space/);
    vi.restoreAllMocks();
    expect(engine.getInstalled('tool')?.version).toBe('v1');
    expect(fs.readFileSync(path.join(root, APPS, 'tool', 'tool.exe'), 'utf8')).toBe('EXE-v1');
  });

  it('is recognised in what other programs say', () => {
    expect(isDiskFull(Object.assign(new Error('x'), { code: 'ENOSPC' }))).toBe(true);
    expect(isDiskFull(new Error('tar: write error: No space left on device'))).toBe(true);
    expect(isDiskFull(new Error('There is not enough space on the disk.'))).toBe(true);
    expect(isDiskFull(new Error('fatal: not enough memory'))).toBe(false);
    expect(isDiskFull(undefined)).toBe(false);
  });
});

describe('the format of the drive', () => {
  it('comes with advice only where it gets in the way', () => {
    const win = { SystemDrive: 'C:' };
    expect(formatAdvice('fat32', on('E', 'Vibe Key'), 'win32', win)).toMatch(/files above 4 GB/);
    expect(formatAdvice('msdos', '/Volumes/USB', 'darwin', {})).toMatch(/files above 4 GB/);
    expect(formatAdvice('exfat', on('E'), 'win32', win)).toBeNull();
    expect(formatAdvice('ntfs', on('E', 'VibeKey'), 'win32', win)).toMatch(/A Mac can read an NTFS drive but not write to it/);
    expect(formatAdvice('ntfs', on('c', 'Tools', 'VibeKey'), 'win32', win)).toBeNull(); // the computer's own drive
    expect(formatAdvice('apfs', '/Volumes/USB', 'darwin', {})).toMatch(/Windows cannot read/);
    expect(formatAdvice('apfs', '/Applications/VibeKey', 'darwin', {})).toBeNull();
    expect(formatAdvice(null, on('E'), 'win32', win)).toBeNull();
  });

  it.runIf(process.platform === 'win32' || process.platform === 'darwin')('is read from the system, once, and only for the full report', async () => {
    const dir = tmpDir();
    expect(await driveFormat(dir)).toMatch(/^[a-z0-9]+$/);
    expect(driveFormat(dir)).toBe(driveFormat(dir));
    const engine = makeEngine(makeRoot([]), mock);
    expect((await engine.health()).drive).not.toHaveProperty('format');
    expect((await engine.health({ format: true })).drive!.format).toMatch(/\w/);
  });

  it.runIf(process.platform === 'win32')('is left open for a network folder', async () => {
    expect(await driveFormat(['', '', 'server', 'share', 'VibeKey'].join('\\'))).toBeNull();
  });
});
