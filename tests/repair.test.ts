// Apps whose files went missing or arrived empty: found by the health check, put back by a repair.
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { APPS, cleanupTmp, makeEngine, makeRoot, releaseManifest, tmpDir } from './helpers/env.js';
import { MockGithub } from './helpers/mockgithub.js';
import { makeTar } from './helpers/tar.js';
import { makeZip } from './helpers/zip.js';

const mock = new MockGithub();
beforeAll(async () => {
  await mock.start();
});
afterAll(() => mock.stop());
beforeEach(() => {
  mock.repos.clear();
  mock.log.length = 0;
});
afterEach(cleanupTmp);

const read = (...p: string[]) => fs.readFileSync(path.join(...p), 'utf8');
const manifest = () => releaseManifest({ persist: ['settings'] });

function publish(tag: string) {
  const repo = mock.repos.get('acme/tool') ?? mock.add({ full_name: 'acme/tool', releases: [] });
  repo.releases = [{ tag, assets: [{ name: `tool-${tag}-win-x64.zip`, data: makeZip([{ name: 'tool.exe', data: `EXE-${tag}` }, { name: 'lib/a.dll', data: 'dll' }]) }] }, ...(repo.releases ?? [])];
}

async function installed(...tags: string[]) {
  const root = path.join(tmpDir(), 'USB drive & more'); // spaces and an ampersand on the way
  fs.renameSync(makeRoot([manifest()]), root);
  const engine = makeEngine(root, mock);
  for (const [i, tag] of tags.entries()) {
    publish(tag);
    await (i ? engine.update('tool') : engine.install('tool'));
  }
  return { root, engine, app: path.join(root, APPS, 'tool') };
}
const healthOf = async (engine: ReturnType<typeof makeEngine>, id = 'tool') => (await engine.health()).apps.find((a) => a.id === id)!;

describe('repair', () => {
  it('puts a missing program back and keeps the data, the settings and the version to roll back to', async () => {
    const { root, engine, app } = await installed('v1', 'v2');
    fs.mkdirSync(path.join(app, 'settings'));
    fs.writeFileSync(path.join(app, 'settings', 'user.json'), 'mine');
    fs.writeFileSync(path.join(root, 'Data', 'tool', 'notes.txt'), 'notes');
    const before = engine.getInstalled('tool')!;
    fs.rmSync(path.join(app, 'tool.exe'));
    fs.rmSync(path.join(app, 'lib'), { recursive: true });
    expect(await healthOf(engine)).toMatchObject({ ok: false, repairable: true });

    expect(await engine.repair('tool')).toMatchObject({ action: 'repair', version: 'v2', message: 'Repaired Tool (v2)' });
    expect(read(app, 'tool.exe')).toBe('EXE-v2');
    expect(read(app, 'lib', 'a.dll')).toBe('dll');
    expect(read(app, 'settings', 'user.json')).toBe('mine');
    expect(read(root, 'Data', 'tool', 'notes.txt')).toBe('notes');
    expect(await healthOf(engine)).toEqual({ id: 'tool', name: 'Tool', ok: true, problems: [] });
    expect(engine.getInstalled('tool')).toMatchObject({ installedAt: before.installedAt, previousVersion: 'v1' });
    // The damaged copy did not push out the good one.
    expect(read(root, APPS, '.rollback', 'tool', 'tool.exe')).toBe('EXE-v1');
    expect((await engine.rollback('tool')).version).toBe('v1');
    expect(fs.readdirSync(engine.paths.staging)).toEqual([]);
  });

  it('notices a program that is there but empty, as after a drive was pulled out too early', async () => {
    const { engine, app } = await installed('v1');
    fs.writeFileSync(path.join(app, 'tool.exe'), '');
    expect(await healthOf(engine)).toMatchObject({ repairable: true, problems: [{ kind: 'launch-target', message: 'launch target "tool.exe" is empty' }] });
    await engine.repair('tool');
    expect(read(app, 'tool.exe')).toBe('EXE-v1');
  });

  it('is also what installing or updating a damaged app does, instead of calling it up to date', async () => {
    const { engine, app } = await installed('v1');
    for (const again of ['install', 'update'] as const) {
      fs.rmSync(path.join(app, 'tool.exe'));
      expect((await engine[again]('tool')).action).toBe('repair');
      expect(read(app, 'tool.exe')).toBe('EXE-v1');
      expect((await engine[again]('tool')).action).toBe('noop');
    }
    expect(engine.hasRollback('tool')).toBe(false);
  });

  it('works when the note VibeKey keeps in the folder is damaged, and saves the settings beside it', async () => {
    const { root, engine, app } = await installed('v1', 'v2');
    fs.mkdirSync(path.join(app, 'settings'));
    fs.writeFileSync(path.join(app, 'settings', 'user.json'), 'mine');
    fs.writeFileSync(path.join(app, '.vibekey.json'), '{"id": "to');
    expect(engine.getInstalled('tool')).toBeNull();
    expect(await healthOf(engine)).toMatchObject({ name: 'Tool', repairable: true });
    await engine.install('tool'); // the only button its card shows
    expect(engine.getInstalled('tool')?.version).toBe('v2');
    expect(read(app, 'settings', 'user.json')).toBe('mine');
    expect(read(root, APPS, '.rollback', 'tool', 'tool.exe')).toBe('EXE-v1');
  });

  it('gets the newest version and says so', async () => {
    const { engine, app } = await installed('v1');
    publish('v2');
    fs.rmSync(path.join(app, 'tool.exe'));
    fs.writeFileSync(path.join(app, 'my-list.txt'), 'mine');
    expect((await engine.repair('tool')).message).toBe('Repaired Tool (v1 → v2)');
    // Another version is an update like any other: what was in the old folder is still in the copy kept of it.
    expect(engine.getInstalled('tool')).toMatchObject({ version: 'v2', previousVersion: 'v1' });
    expect(read(engine.paths.rollback, 'tool', 'my-list.txt')).toBe('mine');
  });

  it('keeps files the program wrote beside itself, though the manifest does not name them', async () => {
    const { engine, app } = await installed('v1');
    const damage = () => {
      fs.rmSync(path.join(app, 'tool.exe'));
      fs.writeFileSync(path.join(app, 'lib', 'a.dll'), '');
    };
    damage();
    fs.mkdirSync(path.join(app, 'profiles', 'a'), { recursive: true });
    fs.writeFileSync(path.join(app, 'profiles', 'a', 'user.ini'), 'mine');
    fs.writeFileSync(path.join(app, 'lib', 'plugin.dll'), 'added');
    fs.writeFileSync(path.join(app, 'lib', '._a.dll'), 'mac');
    await engine.repair('tool');
    expect(read(app, 'lib', 'a.dll')).toBe('dll'); // a file that came with the program is always the fresh one
    expect(read(app, 'profiles', 'a', 'user.ini')).toBe('mine');
    expect(read(app, 'lib', 'plugin.dll')).toBe('added');
    expect(fs.existsSync(path.join(app, 'lib', '._a.dll'))).toBe(false);

    // Without VibeKey's note the version is unknown, so programs stay behind and everything else comes along.
    damage();
    fs.writeFileSync(path.join(app, '.vibekey.json'), '');
    await engine.install('tool');
    expect(read(app, 'profiles', 'a', 'user.ini')).toBe('mine');
    expect(fs.existsSync(path.join(app, 'lib', 'plugin.dll'))).toBe(false);
    expect(engine.getInstalled('tool')?.version).toBe('v1');
  });

  it('leaves everything as it was when the download fails', async () => {
    const { root, engine, app } = await installed('v1', 'v2');
    fs.rmSync(path.join(app, 'tool.exe'));
    mock.failDownloads = true;
    try {
      await expect(engine.repair('tool')).rejects.toThrow();
    } finally {
      mock.failDownloads = false;
    }
    expect(read(app, 'lib', 'a.dll')).toBe('dll');
    expect(engine.getInstalled('tool')?.version).toBe('v2');
    expect(read(root, APPS, '.rollback', 'tool', 'tool.exe')).toBe('EXE-v1');
  });

  it('puts the damaged folder back when the new one cannot take its place', async () => {
    const { engine, app } = await installed('v1');
    fs.rmSync(path.join(app, 'tool.exe'));
    const rename = fs.renameSync;
    const spy = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (String(to) === app && !/-broken-/.test(String(from))) throw Object.assign(new Error('locked'), { code: 'EBUSY' });
      return rename(from, to);
    });
    try {
      await expect(engine.repair('tool')).rejects.toThrow(/still running/);
    } finally {
      spy.mockRestore();
    }
    expect(read(app, 'lib', 'a.dll')).toBe('dll');
    expect(engine.getInstalled('tool')?.version).toBe('v1');
  });

  it('is not offered for what it cannot put right', async () => {
    const link = { id: 'ref', name: 'Ref', description: 'd', category: 'AI & Dev', type: 'local-app', mode: 'reference', source: { path: 'my-folder' }, launch: { kind: 'static', path: 'index.html' } };
    const root = makeRoot([link]);
    fs.mkdirSync(path.join(root, 'my-folder'));
    fs.writeFileSync(path.join(root, 'my-folder', 'index.html'), 'x');
    const engine = makeEngine(root, mock);
    await engine.install('ref');
    fs.rmSync(path.join(root, 'my-folder', 'index.html'));
    fs.mkdirSync(path.join(root, APPS, 'stray'));
    for (const id of ['ref', 'stray']) expect((await healthOf(engine, id)).repairable, id).toBeUndefined();
    await expect(engine.repair('ref')).rejects.toThrow(/link to the folder "my-folder"/);
    await expect(engine.repair('stray')).rejects.toThrow(/Unknown package/);
    await expect(engine.repair('gone')).rejects.toThrow(/Unknown package/);
  });

  it('refuses an app that is not installed', async () => {
    publish('v1');
    await expect(makeEngine(makeRoot([manifest()]), mock).repair('tool')).rejects.toThrow(/not installed/);
  });

  it.skipIf(process.platform !== 'win32')('refuses while the program is running', async () => {
    const { engine, app } = await installed('v1');
    fs.copyFileSync(process.execPath, path.join(app, 'zz.exe'));
    const child = spawn(path.join(app, 'zz.exe'), ['-e', 'console.log("up"); setTimeout(() => {}, 60000)'], { stdio: ['ignore', 'pipe', 'ignore'] });
    try {
      await new Promise((r) => child.stdout.once('data', r));
      await expect(engine.repair('tool')).rejects.toThrow(/still in use.*Nothing was changed/);
    } finally {
      const closed = new Promise((r) => child.once('close', r));
      child.kill();
      await closed;
    }
  });
});

describe('repair of the other kinds of install', () => {
  it('copies a local app again from its folder, and keeps what was added to the copy', async () => {
    const entry = { id: 'notes', name: 'Notes', description: 'd', category: 'AI & Dev', type: 'local-app', mode: 'copy', source: { path: 'my-notes' }, launch: { kind: 'static', path: 'index.html' } };
    const root = makeRoot([entry]);
    fs.mkdirSync(path.join(root, 'my-notes', 'css'), { recursive: true });
    fs.writeFileSync(path.join(root, 'my-notes', 'index.html'), 'page');
    fs.writeFileSync(path.join(root, 'my-notes', 'css', 'a.css'), 'style');
    const engine = makeEngine(root, mock);
    await engine.install('notes');
    const app = engine.appDir('notes');
    fs.rmSync(path.join(app, 'index.html'));
    fs.rmSync(path.join(app, 'css'), { recursive: true });
    fs.writeFileSync(path.join(app, 'saved.json'), 'mine');
    expect(await healthOf(engine, 'notes')).toMatchObject({ ok: false, repairable: true });

    expect(await engine.repair('notes')).toMatchObject({ action: 'repair', version: 'local-copy' });
    expect(read(app, 'index.html')).toBe('page');
    expect(read(app, 'css', 'a.css')).toBe('style');
    expect(read(app, 'saved.json')).toBe('mine');
    expect(await healthOf(engine, 'notes')).toMatchObject({ ok: true });
    expect(engine.hasRollback('notes')).toBe(false);
    expect(read(root, 'my-notes', 'index.html')).toBe('page'); // the source is only read
  });

  it('downloads a repository that was installed from an archive again, and runs its setup', async () => {
    const zip = (text: string) => makeZip([{ name: 'w/' }, { name: 'w/index.html', data: text }, { name: 'w/setup.js', data: "require('fs').writeFileSync('built.txt', 'built')" }]);
    mock.add({ full_name: 'me/site', releases: [{ tag: 'v1', assets: [] }], zipballs: { v1: zip('page') } });
    const entry = { id: 'site', name: 'Site', description: 'd', category: 'AI & Dev', type: 'github-repo', repo: 'me/site', method: 'zipball', setup: [{ command: 'node', args: ['setup.js'] }], launch: { kind: 'static', path: 'index.html' } };
    const engine = makeEngine(makeRoot([entry]), mock);
    await engine.install('site');
    const app = engine.appDir('site');
    expect(engine.getInstalled('site')?.method).toBe('zipball');
    fs.rmSync(path.join(app, 'index.html'));
    fs.rmSync(path.join(app, 'built.txt'));
    fs.writeFileSync(path.join(app, 'mine.txt'), 'mine');

    expect(await engine.repair('site')).toMatchObject({ action: 'repair', version: 'v1', message: 'Repaired Site (v1)' });
    expect(read(app, 'index.html')).toBe('page');
    expect(read(app, 'built.txt')).toBe('built');
    expect(read(app, 'mine.txt')).toBe('mine');
    expect(mock.count(/zipball/)).toBe(2);
  });

  it('puts a fresh Mac application bundle in place without carrying anything into it', async () => {
    const bundle = makeTar([
      { name: 'Tool.app/Contents/MacOS/Tool', data: 'program', mode: 0o755 },
      { name: 'Tool.app/Contents/Info.plist', data: 'plist' },
      { name: 'readme.txt', data: 'read me' },
    ]);
    mock.add({ full_name: 'acme/tool', releases: [{ tag: 'v1', assets: [{ name: 'Tool-mac.tar.gz', data: gzipSync(bundle) }] }] });
    const root = makeRoot([releaseManifest({ asset: { pattern: 'Tool-mac.tar.gz' }, stripTopLevel: false, launch: { kind: 'exe', path: 'Tool.app' } })]);
    const engine = makeEngine(root, mock, { platform: 'darwin', arch: 'arm64' });
    await engine.install('tool');
    const app = engine.appDir('tool');
    const inside = path.join(app, 'Tool.app', 'Contents');
    fs.rmSync(path.join(inside, 'MacOS', 'Tool'));
    fs.writeFileSync(path.join(inside, 'stray.txt'), 'would break the seal');
    fs.writeFileSync(path.join(app, 'beside.ini'), 'mine');

    expect(await engine.repair('tool')).toMatchObject({ action: 'repair', version: 'v1' });
    expect(read(inside, 'MacOS', 'Tool')).toBe('program');
    expect(fs.existsSync(path.join(inside, 'stray.txt'))).toBe(false);
    expect(read(app, 'beside.ini')).toBe('mine');
  });

  it('lets the fresh copy win where a file and a folder of the same name collide', async () => {
    mock.add({ full_name: 'acme/tool', releases: [{ tag: 'v1', assets: [{ name: 'tool-v1-win-x64.zip', data: makeZip([{ name: 'tool.exe', data: 'exe' }, { name: 'extras', data: 'a file' }, { name: 'lib/a.dll', data: 'dll' }]) }] }] });
    const engine = makeEngine(makeRoot([manifest()]), mock);
    await engine.install('tool');
    const app = engine.appDir('tool');
    for (const gone of ['tool.exe', 'extras', 'lib']) fs.rmSync(path.join(app, gone), { recursive: true });
    fs.mkdirSync(path.join(app, 'extras', 'deep'), { recursive: true });
    fs.writeFileSync(path.join(app, 'extras', 'deep', 'x.txt'), 'x');
    fs.writeFileSync(path.join(app, 'lib'), 'now a file');

    expect(await engine.repair('tool')).toMatchObject({ action: 'repair' });
    expect(read(app, 'extras')).toBe('a file');
    expect(read(app, 'lib', 'a.dll')).toBe('dll');
    expect(await healthOf(engine)).toMatchObject({ ok: true });
  });
});

const hasGit = (() => {
  try {
    execFileSync('git', ['--version']);
    return true;
  } catch {
    return false;
  }
})();

describe.skipIf(!hasGit)('repairing a git install', () => {
  it('brings missing files back and never touches the person’s own edits', async () => {
    const base = tmpDir('vibekey-git-');
    const origin = path.join(base, 'me', 'site');
    fs.mkdirSync(origin, { recursive: true });
    for (const f of ['index.html', 'style.css', 'app.js']) fs.writeFileSync(path.join(origin, f), `original ${f}`);
    const g = (...a: string[]) => execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...a], { cwd: origin, encoding: 'utf8' }).trim();
    g('init', '-b', 'main');
    g('add', '-A');
    g('commit', '-m', 'init');
    mock.add({ full_name: 'me/site', releases: [], commits: { main: g('rev-parse', 'HEAD') } });
    const entry = { id: 'site', name: 'Site', description: 'd', category: 'AI & Dev', type: 'github-repo', repo: 'me/site', track: 'branch', ref: 'main', method: 'git', launch: { kind: 'static', path: 'index.html' } };
    const engine = makeEngine(makeRoot([entry]), mock, { gitBase: `${base.replace(/\\/g, '/')}/` });
    await engine.install('site');
    const dir = engine.appDir('site');
    fs.rmSync(path.join(dir, 'index.html'));
    fs.writeFileSync(path.join(dir, 'style.css'), 'my colours');
    fs.writeFileSync(path.join(dir, 'untracked.txt'), 'my notes');

    expect(await engine.repair('site')).toMatchObject({ action: 'repair' });
    expect(read(dir, 'index.html')).toBe('original index.html');
    expect(read(dir, 'style.css')).toBe('my colours');
    expect(read(dir, 'untracked.txt')).toBe('my notes');
    expect((await engine.health()).healthy).toBe(true);
    // Your own edits still count as yours afterwards.
    expect(execFileSync('git', ['status', '--porcelain'], { cwd: dir, encoding: 'utf8' })).toContain('style.css');
  });
});
