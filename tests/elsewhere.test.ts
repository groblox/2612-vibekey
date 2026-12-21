// One drive, several computers: what another system has here, and what a saved profile brings along.
import fs from 'node:fs';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { PackageManifest } from '../src/core/manifest.js';
import { cleanupTmp, makeEngine, makeRoot, releaseManifest } from './helpers/env.js';
import { MockGithub } from './helpers/mockgithub.js';
import { makeTar } from './helpers/tar.js';
import { makeZip } from './helpers/zip.js';

const mock = new MockGithub();
beforeAll(async () => {
  await mock.start();
});
afterAll(() => mock.stop());
beforeEach(() => mock.repos.clear());
afterEach(cleanupTmp);

const mac = { asset: { pattern: 'mac.tar.gz' }, launch: { kind: 'exe', path: '**/tool' } };
const entry = (id: string, over: Record<string, unknown> = {}) => releaseManifest({ id, name: id.toUpperCase(), asset: { pattern: 'win.zip' }, platforms: { win32: {}, darwin: mac }, ...over } as never);
const windowsOnly = (id: string, over: Record<string, unknown> = {}) => entry(id, { platforms: { win32: {} }, ...over });
const WIN = { platform: 'win32', arch: 'x64' } as const;
const MAC = { platform: 'darwin', arch: 'arm64' } as const;

function publish() {
  mock.add({
    full_name: 'acme/tool',
    releases: [{ tag: 'v1', assets: [{ name: 'win.zip', data: makeZip([{ name: 'tool.exe', data: 'win' }]) }, { name: 'mac.tar.gz', data: gzipSync(makeTar([{ name: 'tool', data: 'mac', mode: 0o755 }])) }] }],
  });
}

describe('apps of the other systems on this drive', () => {
  it('are offered here when they have a build for this system', async () => {
    publish();
    // `runtime` is there only because `app` needs it on Windows; on a Mac it does not.
    const root = makeRoot([entry('app', { needs: ['runtime'], platforms: { win32: {}, darwin: { ...mac, needs: [] } } }), entry('runtime'), entry('both'), windowsOnly('winonly'), entry('never')]);
    const windows = makeEngine(root, mock, WIN);
    for (const id of ['app', 'both', 'winonly']) await windows.install(id);
    expect(windows.elsewhere()).toEqual({ systems: [], missing: [], unavailable: [] });

    const here = makeEngine(root, mock, MAC);
    expect(here.elsewhere()).toEqual({ systems: ['Windows'], missing: [{ id: 'app', name: 'APP' }, { id: 'both', name: 'BOTH' }], unavailable: ['WINONLY'] });
    await here.install('app');
    expect(here.elsewhere().missing.map((a) => a.id)).toEqual(['both']);
    expect(fs.readFileSync(path.join(root, 'Apps-mac', 'app', 'tool'), 'utf8')).toBe('mac');
    expect(fs.readFileSync(path.join(root, 'Apps', 'app', 'tool.exe'), 'utf8')).toBe('win');
    // And the other way round: Windows has all of it.
    expect(windows.elsewhere()).toEqual({ systems: ['Macs with an Apple processor'], missing: [], unavailable: [] });
    // The third kind of system sees both, each app once.
    const intel = makeEngine(root, mock, { platform: 'darwin', arch: 'x64' });
    expect(intel.elsewhere()).toMatchObject({ systems: ['Windows', 'Macs with an Apple processor'], missing: [{ id: 'app' }, { id: 'both' }] });
  });

  it('skips what a Mac leaves on the drive and folders that cannot be read', async () => {
    const root = makeRoot([entry('app')]);
    for (const dir of ['app', '._app', '.staging/app-1', '.rollback/app']) fs.mkdirSync(path.join(root, 'Apps', dir), { recursive: true });
    fs.writeFileSync(path.join(root, 'Apps', 'app', '.vibekey.json'), '{ nope');
    fs.writeFileSync(path.join(root, 'Apps', '._x'), 'attributes');
    expect(makeEngine(root, mock, MAC).elsewhere()).toEqual({ systems: [], missing: [], unavailable: [] });
  });

  it('names one that is in no catalog that is on, and does not offer it', async () => {
    publish();
    const root = makeRoot([entry('app')]);
    await makeEngine(root, mock, WIN).install('app');
    const here = makeEngine(root, mock, MAC);
    here.setCatalogEnabled('test', false);
    expect(here.elsewhere()).toEqual({ systems: ['Windows'], missing: [], unavailable: ['APP'] });
  });
});

describe('importing a profile', () => {
  const own = { id: 'mine', name: 'Mine', description: 'd', category: 'Productivity', type: 'github-repo', repo: 'me/mine', launch: { kind: 'static', path: 'index.html' } };
  const profile = (over: Record<string, unknown> = {}) => ({ format: 'vibekey-profile', version: 1, ...over });

  it('carries over from Windows to a Mac what can run there, and names the rest', async () => {
    publish();
    const catalog = [entry('app'), windowsOnly('winonly')];
    const windows = makeEngine(makeRoot(catalog), mock, WIN);
    for (const id of ['app', 'winonly']) await windows.install(id);
    const here = makeEngine(makeRoot(catalog), mock, MAC);
    const r = await here.importProfile(JSON.parse(JSON.stringify(windows.exportProfile())));
    expect(r).toMatchObject({ missing: ['app'], unavailable: ['WINONLY'], installed: [], failed: [] });
  });

  it('never overwrites an entry that was changed here', async () => {
    const engine = makeEngine(makeRoot([]), mock);
    engine.addManifest({ ...own, description: 'edited here' });
    const saved = profile({ userManifests: [own, { ...own, id: 'second' }] });
    expect(await engine.importProfile(saved)).toMatchObject({ manifestsAdded: ['second'], manifestsKept: ['mine'], rejected: [] });
    expect((engine.findManifest('mine') as PackageManifest).description).toBe('edited here');
    // Importing the same thing twice changes nothing.
    expect(await engine.importProfile(saved)).toMatchObject({ manifestsAdded: ['second'], manifestsKept: ['mine'] });
  });

  it('copes with a file that was edited badly', async () => {
    const engine = makeEngine(makeRoot([entry('app')]), mock);
    const r = await engine.importProfile(profile({ userManifests: [{ id: '../evil' }, null, own], installed: [{ id: 'app' }, null, {}, { id: 7 }, 'x', { id: 'app' }], config: { pinned: 'app', catalogs: { test: true, starter: 'yes', other: 1 } } }));
    expect(r.manifestsAdded).toEqual(['mine']);
    expect(r.rejected).toHaveLength(2);
    expect(r.missing).toEqual(['app']);
    expect(engine.config.pinned).toEqual([]);
    expect(engine.config.catalogs).toMatchObject({ starter: false, test: true });
    expect(engine.config.catalogs).not.toHaveProperty('other');
    for (const bad of [profile({ userManifests: 'x', installed: 5, config: null }), profile()]) await expect(engine.importProfile(bad)).resolves.toMatchObject({ manifestsAdded: [], missing: [] });
    for (const bad of [null, [], {}, { format: 'vibekey-profile', version: 2 }]) await expect(engine.importProfile(bad)).rejects.toThrow(/Not a VibeKey profile/);
  });

  it('leaves the owner’s own catalog off unless the profile turns it on', async () => {
    const engine = makeEngine(makeRoot([]), mock);
    await engine.importProfile(profile({ config: { catalogs: { starter: false } } }));
    expect(engine.config.catalogs.mine).toBe(false);
  });
});
