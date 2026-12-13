import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { launchApp } from '../src/core/launch.js';
import type { Spawner } from '../src/core/proc.js';
import { APPS, cleanupTmp, makeEngine, makeRoot, releaseManifest, tmpDir } from './helpers/env.js';
import { MockGithub } from './helpers/mockgithub.js';
import { makeZip } from './helpers/zip.js';

const mock = new MockGithub();
beforeAll(async () => {
  await mock.start();
});
afterAll(() => mock.stop());
beforeEach(() => {
  mock.repos.clear();
  mock.log.length = 0;
  mock.failDownloads = false;
  mock.rateLimited = false;
});
afterEach(cleanupTmp);

const toolZip = (version: string, extra: { name: string; data: string }[] = []) =>
  makeZip([
    { name: `tool-${version}/` },
    { name: `tool-${version}/tool.exe`, data: `EXE-${version}` },
    { name: `tool-${version}/README.md`, data: `readme ${version}` },
    ...extra.map((e) => ({ name: `tool-${version}/${e.name}`, data: e.data })),
  ]);

function publish(tag: string, extra: { name: string; data: string }[] = []) {
  const repo = mock.repos.get('acme/tool') ?? mock.add({ full_name: 'acme/tool', description: 'x', license: 'MIT', releases: [] });
  const version = tag.replace(/^v/, '');
  repo.releases = [{ tag, assets: [{ name: `tool-${version}-win-x64.zip`, data: toolZip(version, extra) }, { name: `tool-${version}-linux.tar.gz`, data: Buffer.from('nope') }] }, ...(repo.releases ?? [])];
  return repo;
}

const read = (...p: string[]) => fs.readFileSync(path.join(...p), 'utf8');

describe('github-release install', () => {
  it('downloads, verifies SHA-256 + size, extracts into Apps/<id>, strips the top folder, records state', async () => {
    publish('v1.0.0');
    const root = makeRoot([releaseManifest()]);
    const engine = makeEngine(root, mock);
    const phases: string[] = [];
    const r = await engine.install('tool', (p) => phases.push(p.phase));
    expect(r).toMatchObject({ action: 'install', version: 'v1.0.0', warnings: [] });
    expect(read(root, APPS, 'tool', 'tool.exe')).toBe('EXE-1.0.0');
    expect(fs.existsSync(path.join(root, APPS, 'tool', 'tool-1.0.0'))).toBe(false);
    expect(fs.existsSync(path.join(root, 'Data', 'tool'))).toBe(true);
    expect(phases).toEqual(expect.arrayContaining(['resolve', 'download', 'verify', 'extract', 'swap', 'done']));
    const info = engine.getInstalled('tool')!;
    expect(info).toMatchObject({ version: 'v1.0.0', method: 'release', source: { repo: 'acme/tool', tag: 'v1.0.0', assetName: 'tool-1.0.0-win-x64.zip' } });
    expect(info.source?.sha256).toMatch(/^[a-f0-9]{64}$/);
    // staging is cleaned up
    expect(fs.readdirSync(path.join(root, APPS, '.staging'))).toEqual([]);
  });

  it('installs single-binary assets under asset.saveAs', async () => {
    mock.add({ full_name: 'acme/tool', releases: [{ tag: 'v2', assets: [{ name: 'tool-windows-amd64.exe', data: Buffer.from('MZ-binary') }] }] });
    const root = makeRoot([releaseManifest({ asset: { pattern: 'tool-windows-amd64.exe', saveAs: 'tool.exe' } })]);
    const engine = makeEngine(root, mock);
    await engine.install('tool');
    expect(read(root, APPS, 'tool', 'tool.exe')).toBe('MZ-binary');
  });

  it('refuses a download whose SHA-256 does not match the published digest', async () => {
    mock.add({ full_name: 'acme/tool', releases: [{ tag: 'v1', assets: [{ name: 'tool-1-win-x64.zip', data: toolZip('1'), digest: `sha256:${'0'.repeat(64)}` }] }] });
    const root = makeRoot([releaseManifest()]);
    const engine = makeEngine(root, mock);
    await expect(engine.install('tool')).rejects.toThrow(/SHA-256 mismatch/);
    expect(engine.getInstalled('tool')).toBeNull();
    expect(fs.existsSync(path.join(root, APPS, 'tool'))).toBe(false);
  });

  it('refuses a truncated download (size mismatch)', async () => {
    const data = toolZip('1');
    mock.add({ full_name: 'acme/tool', releases: [{ tag: 'v1', assets: [{ name: 'tool-1-win-x64.zip', data, size: data.length + 10, digest: false }] }] });
    const engine = makeEngine(makeRoot([releaseManifest()]), mock);
    await expect(engine.install('tool')).rejects.toThrow(/Size mismatch/);
  });

  it('honours a manifest-pinned sha256 and warns when none is published', async () => {
    const data = toolZip('1');
    mock.add({ full_name: 'acme/tool', releases: [{ tag: 'v1', assets: [{ name: 'tool-1-win-x64.zip', data, digest: false }] }] });
    const e1 = makeEngine(makeRoot([releaseManifest({ sha256: 'f'.repeat(64) })]), mock);
    await expect(e1.install('tool')).rejects.toThrow(/SHA-256 mismatch/);
    const e2 = makeEngine(makeRoot([releaseManifest()]), mock);
    const r = await e2.install('tool');
    expect(r.warnings.join(' ')).toMatch(/No SHA-256 published/);
  });

  it('rejects a Zip Slip release asset and leaves nothing behind', async () => {
    const evil = makeZip([{ name: 'tool.exe', data: 'x' }, { name: '../../pwned.txt', data: 'pwn' }]);
    mock.add({ full_name: 'acme/tool', releases: [{ tag: 'v1', assets: [{ name: 'tool-1-win-x64.zip', data: evil }] }] });
    const root = makeRoot([releaseManifest()]);
    const engine = makeEngine(root, mock);
    await expect(engine.install('tool')).rejects.toThrow(/Refusing to install/);
    expect(fs.existsSync(path.join(root, APPS, 'tool'))).toBe(false);
    expect(fs.existsSync(path.join(root, '..', 'pwned.txt'))).toBe(false);
    expect(fs.existsSync(path.join(root, 'pwned.txt'))).toBe(false);
  });

  it('fails clearly on ambiguous or missing asset matches', async () => {
    mock.add({ full_name: 'acme/tool', releases: [{ tag: 'v1', assets: [{ name: 'tool-1-win-x64.zip', data: toolZip('1') }, { name: 'tool-1-win-x64-extra.zip', data: toolZip('1') }] }] });
    const root = makeRoot([releaseManifest({ asset: { pattern: 'tool-*.zip' } }), releaseManifest({ id: 'other', asset: { pattern: 'nothing-*.zip' } })]);
    const engine = makeEngine(root, mock);
    await expect(engine.install('tool')).rejects.toThrow(/ambiguous/);
    await expect(engine.install('other')).rejects.toThrow(/no release asset matches/);
  });

  it('rejects unsupported archive types with a helpful message', async () => {
    mock.add({ full_name: 'acme/tool', releases: [{ tag: 'v1', assets: [{ name: 'tool-1-win-x64.rar', data: Buffer.from('rar') }] }] });
    const engine = makeEngine(makeRoot([releaseManifest({ asset: { pattern: '*.rar' } })]), mock);
    await expect(engine.install('tool')).rejects.toThrow(/Unsupported asset type/);
  });

  it('warns when the launch target is missing from the package', async () => {
    publish('v1.0.0');
    const engine = makeEngine(makeRoot([releaseManifest({ launch: { kind: 'exe', path: 'missing.exe' } })]), mock);
    const r = await engine.install('tool');
    expect(r.warnings.join(' ')).toMatch(/Launch target "missing.exe" was not found/);
  });

  it('unknown packages are a clear error', async () => {
    const engine = makeEngine(makeRoot([]), mock);
    await expect(engine.install('nope')).rejects.toThrow(/Unknown package "nope"/);
  });
});

describe('update detection, atomic swap and rollback', () => {
  it('check-updates reports available updates and caches them for the UI', async () => {
    publish('v1.0.0');
    const root = makeRoot([releaseManifest()]);
    const engine = makeEngine(root, mock);
    await engine.install('tool');
    expect((await engine.checkUpdates())[0]).toMatchObject({ id: 'tool', installed: 'v1.0.0', latest: 'v1.0.0', available: false, resolved: true });
    publish('v1.1.0');
    const [r] = await engine.checkUpdates();
    expect(r).toMatchObject({ latest: 'v1.1.0', available: true, assetName: 'tool-1.1.0-win-x64.zip' });
    expect(engine.listApps().find((a) => a.manifest.id === 'tool')?.update?.available).toBe(true);
    // a fresh engine (new process) sees the persisted check result
    expect(makeEngine(root, mock).listApps()[0]?.update?.latest).toBe('v1.1.0');
  });

  it('check-updates is cheap on repeat: ETag 304s do not count as fresh responses', async () => {
    publish('v1.0.0');
    const engine = makeEngine(makeRoot([releaseManifest()]), mock);
    await engine.install('tool');
    await engine.checkUpdates();
    const before = engine.github.stats.notModified;
    await engine.checkUpdates();
    expect(engine.github.stats.notModified).toBeGreaterThan(before);
  });

  it('update swaps atomically, keeps the old version in .rollback, and preserves Data/<id> and persisted paths', async () => {
    publish('v1.0.0', [{ name: 'UserData/settings.json', data: 'default' }]);
    const root = makeRoot([releaseManifest({ persist: ['UserData'] })]);
    const engine = makeEngine(root, mock);
    await engine.install('tool');
    fs.writeFileSync(path.join(root, 'Data', 'tool', 'notes.txt'), 'my precious data');
    fs.writeFileSync(path.join(root, APPS, 'tool', 'UserData', 'settings.json'), 'user edited');
    publish('v1.1.0', [{ name: 'UserData/settings.json', data: 'default' }]);

    const r = await engine.update('tool');
    expect(r).toMatchObject({ action: 'update', version: 'v1.1.0', previousVersion: 'v1.0.0' });
    expect(read(root, APPS, 'tool', 'tool.exe')).toBe('EXE-1.1.0');
    expect(read(root, 'Data', 'tool', 'notes.txt')).toBe('my precious data');
    expect(read(root, APPS, 'tool', 'UserData', 'settings.json')).toBe('user edited');
    expect(read(root, APPS, '.rollback', 'tool', 'tool.exe')).toBe('EXE-1.0.0');
    expect(engine.hasRollback('tool')).toBe(true);
    expect(engine.getInstalled('tool')?.previousVersion).toBe('v1.0.0');
  });

  it('update is a no-op when already current', async () => {
    publish('v1.0.0');
    const engine = makeEngine(makeRoot([releaseManifest()]), mock);
    await engine.install('tool');
    expect((await engine.update('tool')).action).toBe('noop');
    expect((await engine.install('tool')).action).toBe('noop');
  });

  it('a failed update (download error) leaves the installed version untouched', async () => {
    publish('v1.0.0');
    const root = makeRoot([releaseManifest()]);
    const engine = makeEngine(root, mock);
    await engine.install('tool');
    publish('v1.1.0');
    mock.failDownloads = true;
    await expect(engine.update('tool')).rejects.toThrow();
    expect(read(root, APPS, 'tool', 'tool.exe')).toBe('EXE-1.0.0');
    expect(engine.getInstalled('tool')?.version).toBe('v1.0.0');
    expect(fs.readdirSync(path.join(root, APPS, '.staging'))).toEqual([]);
    expect(engine.hasRollback('tool')).toBe(false);
  });

  it('a corrupt update archive is rejected without disturbing the working install', async () => {
    publish('v1.0.0');
    const root = makeRoot([releaseManifest()]);
    const engine = makeEngine(root, mock);
    await engine.install('tool');
    mock.repos.get('acme/tool')!.releases!.unshift({ tag: 'v1.1.0', assets: [{ name: 'tool-1.1.0-win-x64.zip', data: makeZip([{ name: '../evil.exe', data: 'x' }]) }] });
    await expect(engine.update('tool')).rejects.toThrow(/Refusing/);
    expect(engine.getInstalled('tool')?.version).toBe('v1.0.0');
    expect(read(root, APPS, 'tool', 'tool.exe')).toBe('EXE-1.0.0');
  });

  it('a mid-swap failure (new version cannot be moved into place) restores the previous version', async () => {
    publish('v1.0.0');
    const root = makeRoot([releaseManifest()]);
    const engine = makeEngine(root, mock);
    await engine.install('tool');
    publish('v1.1.0');
    const appDir = path.join(root, APPS, 'tool');
    const real = fs.renameSync.bind(fs);
    const spy = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      // Let the old version move to .rollback, then fail the staging -> Apps/<id> rename (e.g. AV lock).
      if (String(to) === appDir && String(from).includes('.staging')) throw Object.assign(new Error('EPERM: locked'), { code: 'EPERM' });
      return real(from, to);
    });
    try {
      await expect(engine.update('tool')).rejects.toThrow(/Could not move/);
    } finally {
      spy.mockRestore();
    }
    expect(read(root, APPS, 'tool', 'tool.exe')).toBe('EXE-1.0.0');
    expect(engine.getInstalled('tool')?.version).toBe('v1.0.0');
    expect(engine.hasRollback('tool')).toBe(false);
    expect(fs.readdirSync(path.join(root, APPS, '.rollback'))).toEqual([]);
  });

  it('rollback restores the previous version and is itself reversible', async () => {
    publish('v1.0.0');
    const root = makeRoot([releaseManifest()]);
    const engine = makeEngine(root, mock);
    await engine.install('tool');
    publish('v1.1.0');
    await engine.update('tool');
    const back = await engine.rollback('tool');
    expect(back).toMatchObject({ action: 'rollback', version: 'v1.0.0', previousVersion: 'v1.1.0' });
    expect(read(root, APPS, 'tool', 'tool.exe')).toBe('EXE-1.0.0');
    expect((await engine.checkUpdates())[0]?.available).toBe(true); // 1.1.0 is available again
    const fwd = await engine.rollback('tool');
    expect(fwd.version).toBe('v1.1.0');
    expect(read(root, APPS, 'tool', 'tool.exe')).toBe('EXE-1.1.0');
  });

  it('rollback without history is a clear error', async () => {
    publish('v1.0.0');
    const engine = makeEngine(makeRoot([releaseManifest()]), mock);
    await engine.install('tool');
    await expect(engine.rollback('tool')).rejects.toThrow(/No previous version/);
    await expect(engine.rollback('ghost')).rejects.toThrow(/not installed/);
  });

  it('keeps only one rollback generation', async () => {
    publish('v1.0.0');
    const root = makeRoot([releaseManifest()]);
    const engine = makeEngine(root, mock);
    await engine.install('tool');
    publish('v1.1.0');
    await engine.update('tool');
    publish('v1.2.0');
    await engine.update('tool');
    expect(read(root, APPS, '.rollback', 'tool', 'tool.exe')).toBe('EXE-1.1.0');
    expect(fs.readdirSync(path.join(root, APPS, '.rollback'))).toEqual(['tool']);
  });

  it('update --all updates every outdated app and reports failures per app', async () => {
    publish('v1.0.0');
    mock.add({ full_name: 'acme/other', releases: [{ tag: 'v1', assets: [{ name: 'other-1-win.zip', data: makeZip([{ name: 'other.exe', data: 'o1' }]) }] }] });
    const other = { id: 'other', repo: 'acme/other', asset: { pattern: 'other-*-win.zip' }, launch: { kind: 'exe', path: 'other.exe' } };
    const root = makeRoot([releaseManifest(), releaseManifest(other)]);
    const engine = makeEngine(root, mock);
    await engine.install('tool');
    await engine.install('other');
    publish('v1.1.0');
    mock.repos.get('acme/other')!.releases!.unshift({ tag: 'v2', assets: [{ name: 'other-2-win.zip', data: makeZip([{ name: 'other.exe', data: 'o2' }]), digest: `sha256:${'1'.repeat(64)}` }] });
    const results = await engine.updateAll();
    expect(results.find((r) => r.id === 'tool')).toMatchObject({ action: 'update', version: 'v1.1.0' });
    expect(results.find((r) => r.id === 'other')?.message).toMatch(/^other: .*SHA-256/);
    expect(engine.getInstalled('other')?.version).toBe('v1');
  });

  it('remove keeps user data unless purged', async () => {
    publish('v1.0.0');
    const root = makeRoot([releaseManifest()]);
    const engine = makeEngine(root, mock);
    await engine.install('tool');
    publish('v1.1.0');
    await engine.update('tool');
    fs.writeFileSync(path.join(root, 'Data', 'tool', 'keep.txt'), 'x');
    await engine.remove('tool');
    expect(fs.existsSync(path.join(root, APPS, 'tool'))).toBe(false);
    expect(fs.existsSync(path.join(root, APPS, '.rollback', 'tool'))).toBe(false);
    expect(fs.existsSync(path.join(root, 'Data', 'tool', 'keep.txt'))).toBe(true);
    await engine.install('tool');
    await engine.remove('tool', { purgeData: true });
    expect(fs.existsSync(path.join(root, 'Data', 'tool'))).toBe(false);
  });

  it('serializes concurrent operations on the same package', async () => {
    publish('v1.0.0');
    const engine = makeEngine(makeRoot([releaseManifest()]), mock);
    const [a, b] = await Promise.all([engine.install('tool'), engine.install('tool')]);
    expect([a.action, b.action].sort()).toEqual(['install', 'noop']);
  });
});

describe('local-app packages', () => {
  it('copy mode brings the project inside Apps/ (portable); reference mode runs the live folder', async () => {
    const root = makeRoot([]);
    const proj = path.join(root, 'proj');
    fs.mkdirSync(path.join(proj, 'dist'), { recursive: true });
    fs.mkdirSync(path.join(proj, 'node_modules', 'x'), { recursive: true });
    fs.writeFileSync(path.join(proj, 'dist', 'index.html'), '<h1>hi</h1>');
    fs.writeFileSync(path.join(proj, 'node_modules', 'x', 'big.js'), 'skip me');
    const base = { name: 'P', description: 'd', category: 'Creative & Retro', type: 'local-app' };
    fs.writeFileSync(
      path.join(root, 'Catalog', 'test.json'),
      JSON.stringify({ entries: [{ ...base, id: 'copyapp', mode: 'copy', source: { path: 'proj/dist' }, launch: { kind: 'static', path: 'index.html' } }, { ...base, id: 'refapp', mode: 'reference', source: { path: 'proj' }, launch: { kind: 'exe', path: 'run.cmd' } }] }),
    );
    const engine = makeEngine(root, mock);
    await engine.install('copyapp');
    expect(read(root, APPS, 'copyapp', 'index.html')).toBe('<h1>hi</h1>');
    await engine.install('refapp');
    expect(engine.getInstalled('refapp')?.reference).toBe('proj');
    expect(fs.existsSync(path.join(root, APPS, 'refapp', 'index.html'))).toBe(false);
    expect((await engine.health()).portable).toBe(true);
    // update for a copy re-copies, picking up changes, with rollback
    fs.writeFileSync(path.join(proj, 'dist', 'index.html'), '<h1>v2</h1>');
    await engine.update('copyapp');
    expect(read(root, APPS, 'copyapp', 'index.html')).toBe('<h1>v2</h1>');
    expect(read(root, APPS, '.rollback', 'copyapp', 'index.html')).toBe('<h1>hi</h1>');
    expect((await engine.update('refapp')).action).toBe('noop');
  });

  it('flags references outside the root in Portable Health', async () => {
    const root = makeRoot([]);
    const sibling = path.join(path.dirname(root), `${path.basename(root)}-sibling`);
    fs.mkdirSync(sibling);
    try {
      fs.writeFileSync(path.join(root, 'Catalog', 'test.json'), JSON.stringify({ entries: [{ id: 'ext', name: 'Ext', description: 'd', category: 'AI & Dev', type: 'local-app', mode: 'reference', source: { path: `../${path.basename(sibling)}` }, launch: { kind: 'exe', path: 'x.exe' } }] }));
      const engine = makeEngine(root, mock);
      await engine.install('ext');
      const h = await engine.health();
      expect(h.portable).toBe(false);
      expect(h.checks.find((c) => c.id === 'external')).toMatchObject({ ok: false });
    } finally {
      fs.rmSync(sibling, { recursive: true, force: true });
    }
  });

  it('reports a missing source folder clearly and URL apps need no files', async () => {
    const root = makeRoot([]);
    fs.writeFileSync(
      path.join(root, 'Catalog', 'test.json'),
      JSON.stringify({ entries: [{ id: 'gone', name: 'Gone', description: 'd', category: 'AI & Dev', type: 'local-app', mode: 'copy', source: { path: 'nope' }, launch: { kind: 'static', path: 'index.html' } }, { id: 'site', name: 'Site', description: 'd', category: 'AI & Dev', type: 'local-app', source: { url: 'http://127.0.0.1:3000/' } }] }),
    );
    const engine = makeEngine(root, mock);
    await expect(engine.install('gone')).rejects.toThrow(/folder not found/);
    await engine.install('site');
    const plan = await launchApp(engine, 'site', { dryRun: true });
    expect(plan).toMatchObject({ kind: 'url', url: 'http://127.0.0.1:3000/' });
  });
});

describe('launch', () => {
  it('resolves exe globs inside the app folder and starts them with the portable environment', async () => {
    publish('v1.0.0');
    const root = makeRoot([releaseManifest({ launch: { kind: 'exe', path: '**/tool.exe', args: ['--hello'] } })]);
    const engine = makeEngine(root, mock);
    await engine.install('tool');
    const calls: { file: string; args: string[]; env?: NodeJS.ProcessEnv; cwd?: string }[] = [];
    const spawner: Spawner = (file, args, o) => {
      calls.push({ file, args, env: o.env, cwd: o.cwd });
      return undefined;
    };
    const plan = await launchApp(engine, 'tool', { spawner });
    expect(plan.started).toBe(true);
    expect(calls[0]).toMatchObject({ file: path.join(root, APPS, 'tool', 'tool.exe'), args: ['--hello'], cwd: path.join(root, APPS, 'tool') });
    expect(calls[0]!.env).toMatchObject({ VIBEKEY_ROOT: root, VIBEKEY_DATA_DIR: path.join(root, 'Data', 'tool') });
  });

  it('dry run starts nothing; missing targets and uninstalled apps are errors', async () => {
    publish('v1.0.0');
    const root = makeRoot([releaseManifest(), releaseManifest({ id: 'tool2', launch: { kind: 'exe', path: 'ghost.exe' } })]);
    const engine = makeEngine(root, mock);
    await expect(launchApp(engine, 'tool', { dryRun: true })).rejects.toThrow(/not installed/);
    await engine.install('tool');
    let spawned = 0;
    const plan = await launchApp(engine, 'tool', { dryRun: true, spawner: () => ((spawned++), undefined) });
    expect(plan.started).toBe(false);
    expect(spawned).toBe(0);
    await engine.install('tool2');
    await expect(launchApp(engine, 'tool2', { dryRun: true })).rejects.toThrow(/Launch target "ghost.exe" not found/);
  });

  it('static apps open via the VibeKey server when running, otherwise via file://', async () => {
    const root = makeRoot([]);
    const proj = path.join(root, 'site');
    fs.mkdirSync(proj, { recursive: true });
    fs.writeFileSync(path.join(proj, 'index.html'), 'hi');
    fs.writeFileSync(path.join(root, 'Catalog', 'test.json'), JSON.stringify({ entries: [{ id: 'site', name: 'Site', description: 'd', category: 'AI & Dev', type: 'local-app', mode: 'copy', source: { path: 'site' }, launch: { kind: 'static', path: 'index.html' } }] }));
    const engine = makeEngine(root, mock);
    await engine.install('site');
    expect((await launchApp(engine, 'site', { dryRun: true, serverBase: 'http://127.0.0.1:4490' })).url).toBe('http://127.0.0.1:4490/app/site/index.html');
    expect((await launchApp(engine, 'site', { dryRun: true })).url).toMatch(/^file:\/\/.*index\.html$/);
  });
});

describe('profile export / import', () => {
  it('round-trips pins, catalog toggles and user manifests', async () => {
    publish('v1.0.0');
    const root = makeRoot([releaseManifest()]);
    const engine = makeEngine(root, mock);
    await engine.install('tool');
    engine.setPinned('tool', true);
    engine.addManifest({ id: 'mine', name: 'Mine', description: 'd', category: 'Productivity', type: 'github-repo', repo: 'me/mine', launch: { kind: 'static', path: 'index.html' } });
    const profile = engine.exportProfile();
    expect(profile).toMatchObject({ format: 'vibekey-profile', installed: [{ id: 'tool', version: 'v1.0.0' }], config: { pinned: ['tool'] } });

    const fresh = makeEngine(makeRoot([releaseManifest()]), mock);
    const r = await fresh.importProfile(JSON.parse(JSON.stringify(profile)), { install: true });
    expect(r).toMatchObject({ manifestsAdded: ['mine'], installed: ['tool'] });
    expect(fresh.config.pinned).toEqual(['tool']);
    expect(fresh.getInstalled('tool')?.version).toBe('v1.0.0');
    await expect(fresh.importProfile({ format: 'nope' })).rejects.toThrow(/Not a VibeKey profile/);
  });
});

describe('portable health', () => {
  it('reports footprint and a self-contained root', async () => {
    publish('v1.0.0');
    const root = makeRoot([releaseManifest()]);
    const engine = makeEngine(root, mock);
    await engine.install('tool');
    const h = await engine.health();
    expect(h.root).toBe(root);
    expect(h.portable).toBe(true);
    expect(h.installedCount).toBe(1);
    expect(h.bytes.apps).toBeGreaterThan(0);
    expect(h.checks.every((c) => c.ok)).toBe(true);
  });
});

describe('per-app health', () => {
  const local = (id: string, launch: Record<string, unknown>, over: Record<string, unknown> = {}) => ({
    id, name: id.toUpperCase(), description: 'd', category: 'AI & Dev', type: 'local-app', mode: 'copy', source: { path: `src-${id}` }, launch, ...over,
  });

  /** Install local apps (no network involved) from the given manifests. */
  async function setup(...entries: ReturnType<typeof local>[]) {
    const root = makeRoot(entries);
    for (const e of entries) {
      fs.mkdirSync(path.join(root, `src-${e.id}`, 'bin'), { recursive: true });
      for (const f of ['index.html', 'bin/app.exe']) fs.writeFileSync(path.join(root, `src-${e.id}`, f), 'x');
    }
    const engine = makeEngine(root, mock);
    for (const e of entries) await engine.install(e.id);
    return { root, engine };
  }

  const editState = (root: string, id: string, edit: (state: any) => void) => {
    const file = path.join(root, APPS, id, '.vibekey.json');
    const state = JSON.parse(fs.readFileSync(file, 'utf8'));
    edit(state);
    fs.writeFileSync(file, JSON.stringify(state));
  };

  const problemsOf = async (engine: ReturnType<typeof makeEngine>, id: string) => (await engine.health()).apps.find((a) => a.id === id)!.problems;

  /** Every file and folder under `dir`, with contents and mtimes. */
  function snapshot(dir: string): string[] {
    return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
      const p = path.join(dir, e.name);
      const stat = fs.lstatSync(p);
      if (e.isDirectory()) return [`${p}/ ${stat.mtimeMs}`, ...snapshot(p)];
      return [`${p} ${stat.mtimeMs} ${e.isFile() ? fs.readFileSync(p, 'base64') : 'link'}`];
    });
  }

  it('reports every healthy app as ok', async () => {
    const { engine } = await setup(local('web', { kind: 'static', path: 'index.html' }), local('tool', { kind: 'exe', path: '**/app.exe' }, { persist: ['settings/user.json'] }));
    const h = await engine.health();
    expect(h.healthy).toBe(true);
    expect(h.apps).toEqual([
      { id: 'tool', name: 'TOOL', ok: true, problems: [] },
      { id: 'web', name: 'WEB', ok: true, problems: [] },
    ]);
  });

  it('flags a missing exe or static launch target, including glob targets', async () => {
    const { root, engine } = await setup(local('web', { kind: 'static', path: 'index.html' }), local('tool', { kind: 'exe', path: '**/app.exe' }), local('plain', { kind: 'exe', path: 'bin/app.exe' }));
    fs.rmSync(path.join(root, APPS, 'web', 'index.html'));
    fs.rmSync(path.join(root, APPS, 'tool', 'bin', 'app.exe'));
    // a folder where the file should be is just as broken
    fs.rmSync(path.join(root, APPS, 'plain', 'bin', 'app.exe'));
    fs.mkdirSync(path.join(root, APPS, 'plain', 'bin', 'app.exe'));
    const h = await engine.health();
    expect(h.healthy).toBe(false);
    expect(await problemsOf(engine, 'web')).toEqual([{ kind: 'launch-target', message: 'launch target "index.html" is missing' }]);
    expect(await problemsOf(engine, 'tool')).toEqual([{ kind: 'launch-target', message: 'launch target "**/app.exe" is missing' }]);
    expect(await problemsOf(engine, 'plain')).toEqual([{ kind: 'launch-target', message: 'launch target "bin/app.exe" is missing' }]);
  });

  it('flags a missing reference folder', async () => {
    const { root, engine } = await setup(local('ref', { kind: 'static', path: 'index.html' }, { mode: 'reference' }));
    expect((await engine.health()).healthy).toBe(true);
    fs.rmSync(path.join(root, 'src-ref'), { recursive: true, force: true });
    expect(await problemsOf(engine, 'ref')).toEqual([{ kind: 'reference', message: 'reference folder "src-ref" is missing' }]);
  });

  it('flags persist paths that escape the app folder, by spelling or through a link', async () => {
    const { root, engine } = await setup(local('spelled', { kind: 'static', path: 'index.html' }), local('linked', { kind: 'static', path: 'index.html' }, { persist: ['settings/user.json'] }));
    editState(root, 'spelled', (s) => (s.manifest.persist = ['ok.json', '../../Data']));
    const outside = tmpDir();
    fs.writeFileSync(path.join(outside, 'user.json'), '{}');
    fs.symlinkSync(outside, path.join(root, APPS, 'linked', 'settings'), 'junction');

    const spelled = await problemsOf(engine, 'spelled');
    expect(spelled.map((p) => p.kind)).toEqual(['state', 'persist']);
    expect(spelled[1]!.message).toBe('persist path "../../Data" escapes the app folder');
    expect(await problemsOf(engine, 'linked')).toEqual([{ kind: 'persist', message: 'persist path "settings/user.json" escapes the app folder' }]);
  });

  it('names folders whose .vibekey.json is missing, corrupt or invalid instead of hiding them', async () => {
    const { root, engine } = await setup(...['corrupt', 'badmanifest', 'noversion', 'badid', 'moved'].map((id) => local(id, { kind: 'static', path: 'index.html' })));
    const state = (id: string) => path.join(root, APPS, id, '.vibekey.json');
    fs.mkdirSync(path.join(root, APPS, 'stray'));
    fs.writeFileSync(state('corrupt'), '{ nope');
    editState(root, 'badmanifest', (s) => (s.manifest.category = 'Nonsense'));
    editState(root, 'noversion', (s) => delete s.version);
    editState(root, 'badid', (s) => (s.id = 42));
    fs.renameSync(path.join(root, APPS, 'moved'), path.join(root, APPS, 'moved-copy'));
    fs.writeFileSync(path.join(root, APPS, 'not-a-folder.txt'), 'x');

    const h = await engine.health();
    expect(h.healthy).toBe(false);
    expect(Object.fromEntries(h.apps.map((a) => [a.id, a.problems.map((p) => p.message).join(' | ')]))).toEqual({
      badid: '.vibekey.json is invalid: id: does not match the manifest id',
      badmanifest: expect.stringMatching(/^\.vibekey\.json is invalid: category: must be one of/),
      corrupt: '.vibekey.json is corrupt (not valid JSON)',
      'moved-copy': '.vibekey.json belongs to package "moved", not to this folder',
      noversion: '.vibekey.json is invalid: version: must be a string',
      stray: '.vibekey.json is missing',
    });
  });

  it('is strictly read-only and makes no network calls', async () => {
    const { root, engine } = await setup(local('web', { kind: 'static', path: 'index.html' }));
    fs.mkdirSync(path.join(root, APPS, 'stray'));
    fs.rmSync(path.join(root, APPS, 'web', 'index.html'));
    const stale = path.join(root, APPS, '.staging', 'stale');
    fs.mkdirSync(stale, { recursive: true });
    const old = new Date(Date.now() - 3 * 3600_000);
    fs.utimesSync(stale, old, old);
    const before = snapshot(root);
    mock.log.length = 0;
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    try {
      expect((await engine.health()).healthy).toBe(false);
      expect((await makeEngine(root, mock, { readOnly: true }).health()).healthy).toBe(false);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
    expect(mock.log).toEqual([]);
    expect(snapshot(root)).toEqual(before);
  });
});

describe('staging hygiene', () => {
  it('only deletes stale staging folders, so a concurrent process is never sabotaged', async () => {
    const root = makeRoot([]);
    const staging = path.join(root, APPS, '.staging');
    fs.mkdirSync(path.join(staging, 'fresh'), { recursive: true });
    fs.mkdirSync(path.join(staging, 'stale'), { recursive: true });
    const old = new Date(Date.now() - 3 * 3600_000);
    fs.utimesSync(path.join(staging, 'stale'), old, old);
    makeEngine(root, mock);
    expect(fs.existsSync(path.join(staging, 'fresh'))).toBe(true);
    expect(fs.existsSync(path.join(staging, 'stale'))).toBe(false);
  });
});

describe('git installs never lose local data (issue #2)', () => {
  const run = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

  /** A real local repo served as `gitBase`, plus an installed app cloned from it. */
  async function setupSite(over: Record<string, unknown> = {}, extra: Record<string, string> = {}) {
    const base = tmpDir('vibekey-remote-');
    const remote = path.join(base, 'acme', 'site');
    fs.mkdirSync(remote, { recursive: true });
    const repo = mock.add({ full_name: 'acme/site', releases: [] });
    const push = (files: Record<string, string>) => {
      for (const [name, data] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(remote, name)), { recursive: true });
        fs.writeFileSync(path.join(remote, name), data);
      }
      run(remote, 'add', '-A', '-f');
      run(remote, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'c');
      const sha = run(remote, 'rev-parse', 'HEAD');
      repo.commits = { main: sha };
      return sha;
    };
    run(remote, 'init', '-q', '-b', 'main');
    // setup.js rewrites a tracked file (like npm install and its lockfile) and fails when the commit has fail.flag.
    const setupJs = "const fs=require('fs');fs.appendFileSync('lock.txt','built\\n');if(fs.existsSync('fail.flag'))process.exit(1);";
    const v1 = push({ '.gitattributes': '* -text\n', 'index.html': 'v1\n', 'other.txt': 'other v1\n', 'lock.txt': 'lock\n', 'setup.js': setupJs, ...extra });
    const manifest = { id: 'site', name: 'Site', description: 'd', category: 'AI & Dev', type: 'github-repo', repo: 'acme/site', track: 'branch', method: 'git', launch: { kind: 'static', path: 'index.html' }, ...over };
    const root = makeRoot([manifest]);
    const engine = makeEngine(root, mock, { gitBase: `${base}${path.sep}` });
    await engine.install('site');
    const app = path.join(root, APPS, 'site');
    const put = (name: string, data: string) => {
      fs.mkdirSync(path.dirname(path.join(app, name)), { recursive: true });
      fs.writeFileSync(path.join(app, name), data);
    };
    const backups = () => fs.readdirSync(path.join(root, 'Data', 'site')).filter((n) => n.startsWith('.git-backup-'));
    return { root, engine, app, push, put, v1, backups, head: () => run(app, 'rev-parse', 'HEAD') };
  }
  const withSetup = { setup: [{ command: 'node', args: ['setup.js'] }] };
  const edit = 'MY EDIT\r\nno trailing newline';

  it('refuses to update over a conflicting edit and keeps it byte-for-byte', async () => {
    const t = await setupSite();
    t.put('index.html', edit);
    t.push({ 'index.html': 'v2\n' });
    await expect(t.engine.update('site')).rejects.toThrow(/Tracked files with local changes:\n {2}index\.html/);
    expect(read(t.app, 'index.html')).toBe(edit);
    expect(t.head()).toBe(t.v1);
    expect(t.engine.getInstalled('site')?.source?.commit).toBe(t.v1);
    // staged edits are protected too
    run(t.app, 'add', 'index.html');
    await expect(t.engine.update('site')).rejects.toThrow(/index\.html/);
    expect(read(t.app, 'index.html')).toBe(edit);
  });

  it('a non-conflicting edit survives an update whose setup would fail', async () => {
    const t = await setupSite(withSetup);
    t.put('other.txt', edit);
    t.put('notes/mine.txt', 'untracked');
    t.push({ 'index.html': 'v2\n', 'fail.flag': 'x' });
    await expect(t.engine.update('site')).rejects.toThrow(/Refusing to update[\s\S]*other\.txt/);
    expect(read(t.app, 'other.txt')).toBe(edit);
    expect(read(t.app, 'notes', 'mine.txt')).toBe('untracked');
    expect(t.head()).toBe(t.v1);
  });

  it('a failed setup returns to the previous commit and keeps persisted edits and untracked files', async () => {
    const t = await setupSite({ ...withSetup, persist: ['other.txt'] });
    t.put('other.txt', edit);
    t.put('notes/mine.txt', 'untracked');
    const lockBefore = read(t.app, 'lock.txt');
    t.push({ 'index.html': 'v2\n', 'other.txt': 'other v2\n', 'fail.flag': 'x' });
    await expect(t.engine.update('site')).rejects.toThrow(/Update failed and was rolled back to/);
    expect(t.head()).toBe(t.v1);
    expect(read(t.app, 'index.html')).toBe('v1\n');
    expect(read(t.app, 'other.txt')).toBe(edit);
    expect(read(t.app, 'notes', 'mine.txt')).toBe('untracked');
    expect(read(t.app, 'lock.txt')).toBe(lockBefore);
    expect(fs.existsSync(path.join(t.app, 'fail.flag'))).toBe(false);
    expect(t.backups()).toEqual([]);
  });

  it('a failed update does not resurrect a persisted file the user had deleted', async () => {
    const t = await setupSite({ ...withSetup, persist: ['other.txt'] });
    fs.rmSync(path.join(t.app, 'other.txt'));
    t.push({ 'fail.flag': 'x' });
    await expect(t.engine.update('site')).rejects.toThrow(/rolled back/);
    expect(fs.existsSync(path.join(t.app, 'other.txt'))).toBe(false);
    expect(t.head()).toBe(t.v1);
  });

  it('a failed pull (diverged history) leaves the local commit and files alone', async () => {
    const t = await setupSite({ persist: ['other.txt'] });
    t.put('index.html', 'my commit\n');
    run(t.app, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qam', 'mine');
    const mine = t.head();
    t.put('other.txt', edit);
    t.push({ 'index.html': 'v2\n' });
    await expect(t.engine.update('site')).rejects.toThrow(/Update failed/);
    expect(t.head()).toBe(mine);
    expect(read(t.app, 'index.html')).toBe('my commit\n');
    expect(read(t.app, 'other.txt')).toBe(edit);
  });

  it('does not overwrite an untracked or ignored file that the new commit starts tracking', async () => {
    const t = await setupSite({}, { '.gitignore': 'local.env\n' });
    t.put('local.env', edit);
    t.push({ 'local.env': 'upstream\n' });
    await expect(t.engine.update('site')).rejects.toThrow(/would be overwritten:\n {2}local\.env/);
    expect(read(t.app, 'local.env')).toBe(edit);
    expect(t.head()).toBe(t.v1);
  });

  it('rollback refuses on a dirty tree and keeps the edit', async () => {
    const t = await setupSite();
    const v2 = t.push({ 'index.html': 'v2\n' });
    await t.engine.update('site');
    t.put('other.txt', edit); // identical in both commits
    await expect(t.engine.rollback('site')).rejects.toThrow(/Refusing to roll back[\s\S]*other\.txt/);
    t.put('other.txt', 'other v1\n');
    t.put('index.html', edit); // differs between the commits
    await expect(t.engine.rollback('site')).rejects.toThrow(/Refusing to roll back[\s\S]*index\.html/);
    expect(read(t.app, 'index.html')).toBe(edit);
    expect(t.head()).toBe(v2);
  });

  it('persisted paths, tracked or not, survive update and rollback', async () => {
    const t = await setupSite({ persist: ['cfg', 'later.json'] }, { 'cfg/settings.json': 'default\n', 'cfg/untouched.json': 'u1\n' });
    t.put('cfg/settings.json', edit);
    t.put('cfg/mine.db', 'untracked');
    t.put('later.json', 'created by the app');
    const expectKept = () => {
      expect(read(t.app, 'cfg', 'settings.json')).toBe(edit);
      expect(read(t.app, 'cfg', 'untouched.json')).toBe('u1\n');
      expect(read(t.app, 'cfg', 'mine.db')).toBe('untracked');
      expect(read(t.app, 'later.json')).toBe('created by the app');
      expect(t.backups()).toEqual([]);
    };
    const v2 = t.push({ 'index.html': 'v2\n', 'cfg/settings.json': 'default v2\n', 'cfg/untouched.json': 'u2\n', 'later.json': 'upstream\n' });
    expect((await t.engine.update('site')).action).toBe('update');
    expect(t.head()).toBe(v2);
    expect(read(t.app, 'index.html')).toBe('v2\n');
    expectKept();
    await t.engine.rollback('site');
    expect(t.head()).toBe(t.v1);
    expect(read(t.app, 'index.html')).toBe('v1\n');
    expectKept();
    await t.engine.rollback('site');
    expect(t.head()).toBe(v2);
    expectKept();
  });

  it('files rewritten by setup do not block update or rollback, until the user edits them', async () => {
    const t = await setupSite(withSetup);
    expect(read(t.app, 'lock.txt')).toBe('lock\nbuilt\n');
    t.push({ 'lock.txt': 'lock v2\n' });
    await t.engine.update('site');
    expect(read(t.app, 'lock.txt')).toBe('lock v2\nbuilt\n');
    await t.engine.rollback('site');
    expect(read(t.app, 'lock.txt')).toBe('lock\n');
    await t.engine.rollback('site');
    t.push({ 'index.html': 'v3\n' });
    await t.engine.update('site');
    t.put('lock.txt', edit);
    t.push({ 'index.html': 'v4\n' });
    await expect(t.engine.update('site')).rejects.toThrow(/lock\.txt/);
    expect(read(t.app, 'lock.txt')).toBe(edit);
  });
});
