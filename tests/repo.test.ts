import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { cleanupTmp, makeEngine, makeRoot, tmpDir } from './helpers/env.js';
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
});
afterEach(cleanupTmp);

const read = (...p: string[]) => fs.readFileSync(path.join(...p), 'utf8');
const repoManifest = (over: Record<string, unknown> = {}) => ({
  id: 'webapp',
  name: 'Web App',
  description: 'vibe-coded web app',
  category: 'Creative & Retro',
  type: 'github-repo',
  repo: 'me/webapp',
  launch: { kind: 'static', path: 'index.html' },
  ...over,
});
const archive = (top: string, files: Record<string, string>) => makeZip([{ name: `${top}/` }, ...Object.entries(files).map(([name, data]) => ({ name: `${top}/${name}`, data }))]);

describe('github-repo via release archive (zipball)', () => {
  it('installs the tagged archive, runs setup, then updates with rollback', async () => {
    const setup = [{ command: 'node', args: ['-e', "require('fs').writeFileSync('built.txt','built-ok')"] }];
    const repo = mock.add({
      full_name: 'me/webapp',
      releases: [{ tag: 'v1', assets: [] }],
      zipballs: { v1: archive('me-webapp-abc123', { 'index.html': '<h1>v1</h1>' }) },
    });
    const root = makeRoot([repoManifest({ track: 'release', setup })]);
    const engine = makeEngine(root, mock);
    const r = await engine.install('webapp');
    expect(r.version).toBe('v1');
    expect(r.warnings.join(' ')).toMatch(/Ran setup/);
    expect(read(root, 'Apps', 'webapp', 'index.html')).toBe('<h1>v1</h1>');
    expect(read(root, 'Apps', 'webapp', 'built.txt')).toBe('built-ok');
    expect(engine.getInstalled('webapp')?.method).toBe('zipball');

    repo.releases!.unshift({ tag: 'v2', assets: [] });
    repo.zipballs!.v2 = archive('me-webapp-def456', { 'index.html': '<h1>v2</h1>' });
    expect((await engine.checkUpdates())[0]).toMatchObject({ available: true, latest: 'v2' });
    await engine.update('webapp');
    expect(read(root, 'Apps', 'webapp', 'index.html')).toBe('<h1>v2</h1>');
    await engine.rollback('webapp');
    expect(read(root, 'Apps', 'webapp', 'index.html')).toBe('<h1>v1</h1>');
  });

  it('a failing setup step aborts the install and leaves nothing behind', async () => {
    mock.add({ full_name: 'me/webapp', releases: [{ tag: 'v1', assets: [] }], zipballs: { v1: archive('x', { 'index.html': 'hi' }) } });
    const root = makeRoot([repoManifest({ track: 'release', setup: [{ command: 'node', args: ['-e', 'process.exit(3)'] }] })]);
    const engine = makeEngine(root, mock);
    await expect(engine.install('webapp')).rejects.toThrow(/failed/);
    expect(fs.existsSync(path.join(root, 'Apps', 'webapp'))).toBe(false);
  });

  it('rejects a hostile repo archive', async () => {
    mock.add({ full_name: 'me/webapp', releases: [{ tag: 'v1', assets: [] }], zipballs: { v1: makeZip([{ name: 'top/index.html', data: 'x' }, { name: 'top/../../evil', data: 'x' }]) } });
    const engine = makeEngine(makeRoot([repoManifest({ track: 'release' })]), mock);
    await expect(engine.install('webapp')).rejects.toThrow(/Refusing/);
  });

  it('branch tracking with method "zipball" pins to the commit archive', async () => {
    mock.add({ full_name: 'me/webapp', default_branch: 'main', commits: { main: 'a'.repeat(40) }, zipballs: { ['a'.repeat(40)]: archive('t', { 'index.html': 'c1' }) } });
    const root = makeRoot([repoManifest({ track: 'branch', method: 'zipball' })]);
    const engine = makeEngine(root, mock);
    const r = await engine.install('webapp');
    expect(r.version).toBe('main@aaaaaaa');
    expect(engine.getInstalled('webapp')?.source?.commit).toBe('a'.repeat(40));
    expect(read(root, 'Apps', 'webapp', 'index.html')).toBe('c1');
  });
});

const gitOk = (() => {
  try {
    execFileSync('git', ['--version']);
    return true;
  } catch {
    return false;
  }
})();

describe.skipIf(!gitOk)('github-repo via git (fast-forward updates)', () => {
  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

  function origin() {
    const gitRoot = tmpDir('vibekey-git-');
    const dir = path.join(gitRoot, 'me', 'webapp');
    fs.mkdirSync(dir, { recursive: true });
    git(dir, 'init', '-b', 'main');
    const commit = (files: Record<string, string>, msg: string) => {
      for (const [n, c] of Object.entries(files)) fs.writeFileSync(path.join(dir, n), c);
      git(dir, 'add', '-A');
      git(dir, 'commit', '-m', msg);
      const sha = git(dir, 'rev-parse', 'HEAD');
      mock.repos.get('me/webapp')!.commits!.main = sha;
      return sha;
    };
    mock.add({ full_name: 'me/webapp', default_branch: 'main', commits: {} });
    return { gitBase: `${gitRoot.replace(/\\/g, '/')}/`, dir, commit };
  }

  it('clones, detects new commits, pulls with --ff-only, and can roll back / forward', async () => {
    const o = origin();
    const c1 = o.commit({ 'index.html': 'one' }, 'c1');
    const root = makeRoot([repoManifest({ track: 'branch', method: 'git' })]);
    const engine = makeEngine(root, mock, { gitBase: o.gitBase });
    const r = await engine.install('webapp');
    expect(r.version).toBe(`main@${c1.slice(0, 7)}`);
    expect(fs.existsSync(path.join(root, 'Apps', 'webapp', '.git'))).toBe(true);
    expect(engine.getInstalled('webapp')).toMatchObject({ method: 'git', source: { commit: c1, branch: 'main' } });
    expect((await engine.checkUpdates())[0]?.available).toBe(false);

    const c2 = o.commit({ 'index.html': 'two' }, 'c2');
    expect((await engine.checkUpdates())[0]).toMatchObject({ available: true, latest: `main@${c2.slice(0, 7)}` });
    const u = await engine.update('webapp');
    expect(u).toMatchObject({ action: 'update', version: `main@${c2.slice(0, 7)}` });
    expect(read(root, 'Apps', 'webapp', 'index.html')).toBe('two');
    expect(engine.hasRollback('webapp')).toBe(true);

    const back = await engine.rollback('webapp');
    expect(back.version).toBe(`main@${c1.slice(0, 7)}`);
    expect(read(root, 'Apps', 'webapp', 'index.html')).toBe('one');
    const fwd = await engine.rollback('webapp');
    expect(fwd.version).toBe(`main@${c2.slice(0, 7)}`);
    expect(read(root, 'Apps', 'webapp', 'index.html')).toBe('two');
  });

  it('refuses a non-fast-forward update and leaves the working tree as it was', async () => {
    const o = origin();
    o.commit({ 'index.html': 'one' }, 'c1');
    const root = makeRoot([repoManifest({ track: 'branch', method: 'git' })]);
    const engine = makeEngine(root, mock, { gitBase: o.gitBase });
    await engine.install('webapp');
    const app = path.join(root, 'Apps', 'webapp');
    // The user commits locally; origin moves on independently => diverged history.
    fs.writeFileSync(path.join(app, 'local.txt'), 'mine');
    git(app, 'add', 'local.txt');
    git(app, 'commit', '-m', 'local work');
    const localHead = git(app, 'rev-parse', 'HEAD');
    o.commit({ 'index.html': 'two' }, 'c2');
    await expect(engine.update('webapp')).rejects.toThrow(/rolled back/);
    expect(git(app, 'rev-parse', 'HEAD')).toBe(localHead);
    expect(read(app, 'index.html')).toBe('one');
  });

  it('rolls the repo back when a post-pull setup step fails', async () => {
    const o = origin();
    const c1 = o.commit({ 'index.html': 'one' }, 'c1');
    const setup = [{ command: 'node', args: ['-e', "if(require('fs').existsSync('FAIL'))process.exit(1)"] }];
    const root = makeRoot([repoManifest({ track: 'branch', method: 'git', setup })]);
    const engine = makeEngine(root, mock, { gitBase: o.gitBase });
    await engine.install('webapp');
    o.commit({ 'index.html': 'two', FAIL: 'x' }, 'breaks setup');
    await expect(engine.update('webapp')).rejects.toThrow(/rolled back to/);
    const app = path.join(root, 'Apps', 'webapp');
    expect(git(app, 'rev-parse', 'HEAD')).toBe(c1);
    expect(fs.existsSync(path.join(app, 'FAIL'))).toBe(false);
    expect(engine.getInstalled('webapp')?.version).toBe(`main@${c1.slice(0, 7)}`);
  });
});
