import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { GithubClient } from '../src/core/github.js';
import { guessCategory, inspectGithub, scoreAsset, scoreMacAsset } from '../src/core/inspect.js';
import { validateManifest } from '../src/core/manifest.js';
import { matchAsset } from '../src/core/glob.js';
import { MockGithub, type MockRepo } from './helpers/mockgithub.js';

const mock = new MockGithub();
beforeAll(async () => {
  await mock.start();
});
afterAll(() => mock.stop());
afterEach(() => mock.repos.clear());

const gh = () => new GithubClient({ apiBase: mock.base, token: null, noGhFallback: true });
const buf = (s = 'x') => Buffer.from(s);
const add = (over: Partial<MockRepo>) => mock.add({ full_name: 'acme/widget', description: 'A widget', license: 'MIT', ...over });

describe('add-github auto-detection', () => {
  it('prefers a Windows x64 portable zip and generalises the version into a glob', async () => {
    add({
      releases: [{ tag: 'v1.2.3', assets: ['widget-1.2.3-linux-x64.tar.gz', 'widget-1.2.3-win-arm64.zip', 'widget-1.2.3-win-x64-portable.zip', 'widget-1.2.3-win-x64-setup.exe', 'widget-1.2.3-x64.msi', 'widget-1.2.3-macos.dmg'].map((name) => ({ name, data: buf() })) }],
    });
    const r = await inspectGithub(gh(), 'https://github.com/acme/widget');
    expect(r.detection.kind).toBe('github-release');
    expect(r.manifest).toMatchObject({ type: 'github-release', repo: 'acme/widget', license: 'MIT', asset: { pattern: 'widget-*-win-x64-portable.zip' }, launch: { kind: 'exe', path: '**/widget*.exe' } });
    // the generated pattern must resolve to exactly the chosen asset on the real release
    expect(r.detection.candidates[0]).toBe('widget-1.2.3-win-x64-portable.zip');
    expect(validateManifest(r.manifest).ok).toBe(true);
    expect(r.warnings.join(' ')).toMatch(/guess/);
  });

  it('handles single-exe releases and marks CLI tools as console apps', async () => {
    add({ description: 'A fast command-line tool', releases: [{ tag: '2026.1.1', assets: [{ name: 'widget.exe', data: buf() }, { name: 'widget_linux', data: buf() }, { name: 'widget_macos.zip', data: buf() }] }] });
    const r = await inspectGithub(gh(), 'acme/widget');
    expect(r.manifest).toMatchObject({ type: 'github-release', asset: { pattern: 'widget.exe', saveAs: 'widget.exe' }, launch: { kind: 'exe', path: 'widget.exe', console: true } });
  });

  it('falls back to the exact asset name if the generalised pattern would be ambiguous', async () => {
    add({ releases: [{ tag: 'v2', assets: [{ name: 'widget-v2-windows-x64.zip', data: buf() }, { name: 'widget-v2-windows-x64-lite.zip', data: buf() }] }] });
    const r = await inspectGithub(gh(), 'acme/widget');
    expect(r.manifest.type).toBe('github-release');
    if (r.manifest.type === 'github-release') {
      const rel = mock.repos.get('acme/widget')!.releases![0]!;
      const assets = rel.assets.map((a) => ({ name: a.name, size: 1, browser_download_url: '' }));
      expect(matchAsset(assets, r.manifest.asset.pattern).asset).toBeTruthy();
    }
  });

  it('detects a Node/Vite app and proposes install + dev commands', async () => {
    add({ files: { 'package.json': JSON.stringify({ scripts: { dev: 'vite', build: 'vite build' }, devDependencies: { vite: '^5' } }), 'index.html': '<div id=app>', 'src/': '' }, default_branch: 'main' });
    const r = await inspectGithub(gh(), 'acme/widget');
    expect(r.detection.kind).toBe('node');
    expect(r.manifest).toMatchObject({ type: 'github-repo', track: 'branch', setup: [{ command: 'npm', args: ['install'] }], launch: { kind: 'command', command: 'npm', args: ['run', 'dev'], openUrl: 'http://localhost:5173' } });
    expect(r.warnings.join(' ')).toMatch(/Install runs: npm install/);
  });

  it('says that a phone app is nothing for a computer', async () => {
    add({ files: { 'README.md': '# Widget', 'android/': '', 'iphone/': '' }, releases: [{ tag: 'v1', assets: [{ name: 'widget.apk', data: buf() }] }] });
    const r = await inspectGithub(gh(), 'acme/widget');
    expect(r.detection).toMatchObject({ kind: 'phone-app', reason: 'the source code of a phone app' });
    expect(r.manifest).toMatchObject({ launch: { kind: 'url', url: 'https://github.com/acme/widget' } });
  });

  it('prefers `npm start` when present', async () => {
    add({ files: { 'package.json': JSON.stringify({ scripts: { start: 'node server.js' } }) } });
    const r = await inspectGithub(gh(), 'acme/widget');
    expect(r.manifest).toMatchObject({ needs: ['nodejs'], launch: { kind: 'command', command: 'npm', args: ['start'] } });
  });

  it('detects a Python project with a console script (uv run)', async () => {
    add({ files: { 'pyproject.toml': '[project]\nname="widget"\n\n[project.scripts]\nwidget-web = "widget.main:main"\n' }, releases: [{ tag: 'v0.1', assets: [] }] });
    const r = await inspectGithub(gh(), 'acme/widget');
    expect(r.detection.kind).toBe('python');
    expect(r.manifest).toMatchObject({ type: 'github-repo', track: 'release', needs: ['uv'], setup: [{ command: 'uv', args: ['sync'] }], launch: { kind: 'command', command: 'uv', args: ['run', 'widget-web'] } });
  });

  it('detects plain Python scripts and static HTML apps', async () => {
    add({ files: { 'main.py': 'print(1)', 'requirements.txt': 'flask' } });
    const py = await inspectGithub(gh(), 'acme/widget');
    expect(py.manifest).toMatchObject({ needs: ['uv'], launch: { kind: 'command', command: 'uv', args: ['run', '--with-requirements', 'requirements.txt', 'main.py'] } });
    mock.repos.clear();
    add({ files: { 'index.html': '<html>', 'style.css': '' } });
    const web = await inspectGithub(gh(), 'acme/widget');
    expect(web.detection.kind).toBe('static-web');
    expect(web.manifest).toMatchObject({ launch: { kind: 'static', path: 'index.html' } });
  });

  it('degrades gracefully for repos with nothing runnable', async () => {
    add({ files: { 'README.md': '# hi' } });
    const r = await inspectGithub(gh(), 'acme/widget');
    expect(r.detection.kind).toBe('generic');
    expect(r.manifest.launch).toMatchObject({ kind: 'url', url: 'https://github.com/acme/widget' });
  });

  it('warns about archived or unlicensed repos', async () => {
    add({ archived: true, license: null, files: { 'index.html': 'x' } });
    const r = await inspectGithub(gh(), 'acme/widget');
    expect(r.warnings.join(' ')).toMatch(/archived/);
    expect(r.warnings.join(' ')).toMatch(/No license/);
  });

  it('rejects bad input and missing repos', async () => {
    await expect(inspectGithub(gh(), 'not a repo')).rejects.toThrow(/owner\/repo/);
    await expect(inspectGithub(gh(), 'acme/ghost')).rejects.toThrow(/not found/);
  });
});

describe('asset scoring and category guessing', () => {
  it('ranks 64-bit portable Windows builds highest and drops non-candidates', () => {
    expect(scoreAsset('app-portable-win-x64.zip')!).toBeGreaterThan(scoreAsset('app-win-x64.zip')!);
    expect(scoreAsset('app-win-x64.zip')!).toBeGreaterThan(scoreAsset('app-win-arm64.zip')!);
    for (const n of ['app-linux.zip', 'app-macos.zip', 'app-setup.exe', 'app.msi', 'app-win.zip.sha256', 'app-win-pdb.zip', 'app.txt', 'app-source.zip']) expect(scoreAsset(n)).toBeNull();
  });
  it('maps descriptions onto the six categories', () => {
    expect(guessCategory('GPS drone telemetry overlays')).toBe('Maps & 3D');
    expect(guessCategory('audio player and video transcoder')).toBe('Audio & Media');
    expect(guessCategory('retro pixel sprite editor')).toBe('Creative & Retro');
    expect(guessCategory('notes and budget tracker')).toBe('Productivity');
    expect(guessCategory('find files on disk')).toBe('System & Files');
    expect(guessCategory('a regex library')).toBe('AI & Dev');
  });
});

describe('macOS downloads', () => {
  const best = (names: string[], arch: 'arm64' | 'x64') =>
    names
      .map((n) => ({ n, s: scoreMacAsset(n, arch) }))
      .filter((x) => x.s !== null)
      .sort((a, b) => b.s! - a.s!)[0]?.n;

  it('picks the build for each CPU and never offers ARM to Intel', () => {
    const names = ['t-macos-arm64.tar.gz', 't-x86_64-apple-darwin.tar.gz', 't-windows-x64.zip', 't-linux.tar.gz', 't-macos-arm64.tar.gz.sha256', 't-macos.pkg'];
    expect(best(names, 'arm64')).toBe('t-macos-arm64.tar.gz');
    expect(best(names, 'x64')).toBe('t-x86_64-apple-darwin.tar.gz');
    expect(best(['t-macos-arm64.zip'], 'x64')).toBeUndefined();
    expect(scoreMacAsset('jq-macos-arm64', 'arm64')).not.toBeNull();
    expect(scoreMacAsset('App.dmg', 'x64')).not.toBeNull();
    expect(scoreMacAsset('app-ios.zip', 'arm64')).toBeNull();
  });
});
