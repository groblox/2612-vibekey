import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { runCli } from '../src/cli.js';
import { APPS, cleanupTmp, makeRoot, releaseManifest, tmpDir } from './helpers/env.js';
import { MockGithub } from './helpers/mockgithub.js';
import { makeZip } from './helpers/zip.js';

const mock = new MockGithub();
beforeAll(async () => {
  await mock.start();
});
afterAll(() => mock.stop());
beforeEach(() => {
  mock.repos.clear();
  publish('v1');
});
afterEach(cleanupTmp);

function publish(tag: string) {
  const repo = mock.repos.get('acme/tool') ?? mock.add({ full_name: 'acme/tool', description: 'x', license: 'MIT', releases: [] });
  repo.releases = [{ tag, assets: [{ name: `tool-${tag}-win-x64.zip`, data: makeZip([{ name: 'tool.exe', data: `EXE-${tag}` }]) }] }, ...(repo.releases ?? [])];
}

let gitBase: string | undefined;

async function cli(root: string, ...args: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const env = { ...process.env, VIBEKEY_GITHUB_API: mock.base, VIBEKEY_NO_GH_TOKEN: '1', GITHUB_TOKEN: '', GH_TOKEN: '', ...(gitBase ? { VIBEKEY_GIT_BASE: gitBase } : {}) };
  const code = await runCli(['--root', root, ...args], { out: (l) => out.push(l), err: (l) => err.push(l) }, env);
  return { code, out: out.join('\n'), err: err.join('\n') };
}

const root = () => makeRoot([releaseManifest({ asset: { pattern: 'tool-*-win-x64.zip' } })]);

describe('vibekey CLI', () => {
  it('prints help and rejects unknown commands / flags', async () => {
    const r = tmpDir();
    expect((await cli(r, '--help')).out).toContain('add-github');
    const unknown = await cli(r, 'frobnicate');
    expect(unknown.code).toBe(2);
    expect(unknown.err).toMatch(/Unknown command/);
    expect((await cli(r, '--bogus')).code).toBe(2);
  });

  it('list shows catalog entries and --json is machine readable', async () => {
    const r = root();
    expect((await cli(r, 'list')).out).toMatch(/tool\s+Tool\s+AI & Dev/);
    const j = JSON.parse((await cli(r, 'list', '--json')).out);
    expect(j).toEqual([expect.objectContaining({ id: 'tool', installed: null })]);
    expect((await cli(r, 'list', '--installed')).out).not.toContain('Tool');
    expect((await cli(r, 'list', '--category', 'audio & media')).out).not.toContain('Tool');
  });

  it('install → check-updates → update → rollback → remove', async () => {
    const r = root();
    const inst = await cli(r, 'install', 'tool');
    expect(inst.code).toBe(0);
    expect(inst.out).toContain('Installed Tool v1');
    expect(fs.readFileSync(path.join(r, APPS, 'tool', 'tool.exe'), 'utf8')).toBe('EXE-v1');

    publish('v2');
    const chk = JSON.parse((await cli(r, 'check-updates', '--json')).out);
    expect(chk.results[0]).toMatchObject({ id: 'tool', installed: 'v1', latest: 'v2', available: true });
    expect((await cli(r, 'check-updates')).out).toMatch(/update available/);

    const up = await cli(r, 'update', '--all');
    expect(up.out).toContain('Updated Tool: v1 → v2');
    expect((await cli(r, 'update', '--all')).out).toContain('Everything is up to date');

    expect((await cli(r, 'rollback', 'tool')).out).toContain('back to v1');
    expect(fs.readFileSync(path.join(r, APPS, 'tool', 'tool.exe'), 'utf8')).toBe('EXE-v1');
    expect((await cli(r, 'update', 'tool')).out).toContain('v1 → v2');

    expect((await cli(r, 'remove', 'tool')).out).toContain('Removed Tool');
    expect((await cli(r, 'remove', 'tool')).code).toBe(1);
  });

  it('check-updates --catalog exits non-zero when a catalog entry does not resolve', async () => {
    const r = makeRoot([releaseManifest({ asset: { pattern: 'does-not-exist-*.zip' } })]);
    const res = await cli(r, 'check-updates', '--catalog');
    expect(res.code).toBe(1);
    expect(res.out).toMatch(/ERROR: no release asset matches/);
  });

  it('errors carry exit code 1 and a readable message', async () => {
    const r = root();
    const res = await cli(r, 'install', 'nope');
    expect(res.code).toBe(1);
    expect(res.err).toMatch(/Unknown package "nope"/);
    expect((await cli(r, 'launch', 'tool')).err).toMatch(/not installed/);
    expect((await cli(r, 'info')).err).toMatch(/Usage/);
  });

  it('add-github previews, saves, and installs a repo', async () => {
    const r = root();
    // A real local git origin, so the default "auto" method (git clone) never touches the network.
    const gitRoot = tmpDir('vibekey-git-');
    const origin = path.join(gitRoot, 'me', 'site');
    fs.mkdirSync(origin, { recursive: true });
    fs.writeFileSync(path.join(origin, 'index.html'), 'hi');
    let sha = 'b'.repeat(40);
    try {
      const g = (...a: string[]) => execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@e.x', '-c', 'commit.gpgsign=false', ...a], { cwd: origin, encoding: 'utf8' }).trim();
      g('init', '-b', 'main');
      g('add', '-A');
      g('commit', '-m', 'init');
      sha = g('rev-parse', 'HEAD');
      gitBase = `${gitRoot.replace(/\\/g, '/')}/`;
    } catch {
      gitBase = undefined; // no git: the engine falls back to the zipball path below
    }
    mock.add({ full_name: 'me/site', description: 'My static site', license: 'MIT', releases: [], files: { 'index.html': '<html>' }, commits: { main: sha }, zipballs: { [sha]: makeZip([{ name: 't/' }, { name: 't/index.html', data: 'hi' }]) } });
    const preview = await cli(r, 'add-github', 'https://github.com/me/site');
    expect(preview.code, preview.err).toBe(0);
    expect(preview.out).toMatch(/static web app/);
    expect(preview.out).toMatch(/not saved/);
    expect(fs.existsSync(path.join(r, 'Catalog', 'user', 'site.json'))).toBe(false);
    const saved = await cli(r, 'add-github', 'me/site', '--install');
    expect(saved.code).toBe(0);
    expect(fs.existsSync(path.join(r, 'Catalog', 'user', 'site.json'))).toBe(true);
    expect(fs.readFileSync(path.join(r, APPS, 'site', 'index.html'), 'utf8')).toBe('hi');
    expect((await cli(r, 'list', '--installed')).out).toMatch(/site/);
  });

  it('health exits 1, names every broken app and writes nothing', async () => {
    const r = root();
    await cli(r, 'install', 'tool');
    const healthy = await cli(r, 'health');
    expect(healthy.code).toBe(0);
    expect(healthy.out).toMatch(/Apps:\s+1 checked, 0 broken/);

    fs.rmSync(path.join(r, APPS, 'tool', 'tool.exe'));
    fs.mkdirSync(path.join(r, APPS, 'stray'));
    // things a normal engine start would tidy up or create
    const stale = path.join(r, APPS, '.staging', 'stale');
    fs.mkdirSync(stale, { recursive: true });
    const old = new Date(Date.now() - 3 * 3600_000);
    fs.utimesSync(stale, old, old);
    fs.rmSync(path.join(r, 'Data'), { recursive: true, force: true });

    const res = await cli(r, 'health');
    expect(res.code).toBe(1);
    expect(res.out).toMatch(/Apps:\s+2 checked, 2 broken/);
    expect(res.out).toContain('[!!] stray — .vibekey.json is missing');
    expect(res.out).toContain('[!!] tool — launch target "tool.exe" is missing');

    const j = await cli(r, 'health', '--json');
    expect(j.code).toBe(1);
    expect(JSON.parse(j.out)).toMatchObject({
      healthy: false,
      apps: [
        { id: 'stray', name: 'stray', ok: false, problems: [{ kind: 'state' }] },
        { id: 'tool', name: 'Tool', ok: false, problems: [{ kind: 'launch-target' }] },
      ],
    });

    expect(fs.existsSync(stale)).toBe(true);
    expect(fs.existsSync(path.join(r, 'Data'))).toBe(false);
    expect(fs.readdirSync(path.join(r, APPS, 'stray'))).toEqual([]);
  });

  it('repair --all puts broken apps back, clean frees their previous versions', async () => {
    const r = root();
    await cli(r, 'install', 'tool');
    publish('v2');
    await cli(r, 'update', 'tool');
    expect((await cli(r, 'repair', '--all')).out).toBe('Nothing needs repair.');
    fs.rmSync(path.join(r, APPS, 'tool', 'tool.exe'));
    expect((await cli(r, 'health')).out).toContain('vibekey repair --all');
    expect(await cli(r, 'repair', '--all')).toMatchObject({ code: 0, out: 'Repaired Tool (v2)' });
    const health = await cli(r, 'health');
    expect(health.code).toBe(0);
    expect(health.out).toMatch(/Drive:\s+[\d.]+ [KMGT]B free of /);
    expect((await cli(r, 'repair')).err).toMatch(/Usage/);
    expect((await cli(r, 'repair', 'nope')).code).toBe(1);

    expect((await cli(r, 'clean')).out).toMatch(/^Freed [\d.]+ K?B: the previous version of tool$/);
    expect(JSON.parse((await cli(r, 'clean', '--json')).out)).toEqual({ freed: 0, removed: [], kept: [] });
    expect((await cli(r, 'rollback', 'tool')).code).toBe(1);
  });

  it('elsewhere lists and installs what the drive has for its other systems', async () => {
    const r = root();
    expect((await cli(r, 'elsewhere')).out).toBe('This drive holds no apps for another system.');
    await cli(r, 'install', 'tool');
    // As if it had been installed on the other kind of computer.
    const [other, system] = APPS === 'Apps' ? ['Apps-mac', 'Macs with an Apple processor'] : ['Apps', 'Windows'];
    fs.rmSync(path.join(r, other), { recursive: true, force: true });
    fs.renameSync(path.join(r, APPS), path.join(r, other));
    const listed = await cli(r, 'elsewhere');
    expect(listed.out).toContain(`Installed for ${system}, but not here:`);
    expect(listed.out).toMatch(/tool\s+Tool/);
    expect(JSON.parse((await cli(r, 'elsewhere', '--json')).out)).toEqual({ systems: [system], missing: [{ id: 'tool', name: 'Tool' }], unavailable: [] });
    expect((await cli(r, 'elsewhere', '--install')).out).toContain('Installed Tool v1');
    expect((await cli(r, 'elsewhere')).out).toContain('is installed here too');
  });

  it('pin/unpin, catalog toggles, health, export/import', async () => {
    const r = root();
    expect((await cli(r, 'pin', 'tool')).out).toContain('Pinned tool');
    expect(JSON.parse(fs.readFileSync(path.join(r, 'config.json'), 'utf8')).pinned).toEqual(['tool']);
    expect((await cli(r, 'unpin', 'tool')).code).toBe(0);
    const cat = await cli(r, 'catalog', 'list');
    expect(cat.out).toMatch(/test\s+yes/);
    expect((await cli(r, 'catalog', 'disable', 'test')).out).toContain('Disabled');
    expect((await cli(r, 'list')).out).not.toContain('Tool');
    await cli(r, 'catalog', 'enable', 'test');

    await cli(r, 'install', 'tool');
    const health = await cli(r, 'health');
    expect(health.code).toBe(0);
    expect(health.out).toMatch(/Portable:\s+YES/);
    expect(JSON.parse((await cli(r, 'health', '--json')).out)).toMatchObject({ portable: true, installedCount: 1 });

    const file = path.join(tmpDir(), 'profile.json');
    expect((await cli(r, 'export', file)).code).toBe(0);
    const fresh = root();
    const imp = await cli(fresh, 'import', file, '--install');
    expect(imp.code).toBe(0);
    expect(fs.existsSync(path.join(fresh, APPS, 'tool', 'tool.exe'))).toBe(true);
  });
});
