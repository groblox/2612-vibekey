// Apps that run on other software (Java, Node.js, uv): it is installed with them, used by them, and updated like any app.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Progress } from '../src/core/engine.js';
import { launchApp } from '../src/core/launch.js';
import { validateManifest } from '../src/core/manifest.js';
import { APPS, cleanupTmp, makeEngine, makeRoot, releaseManifest } from './helpers/env.js';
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

const runtime = (over: Record<string, unknown> = {}) =>
  releaseManifest({ id: 'runtime', name: 'Runtime', repo: 'acme/runtime', asset: { pattern: 'runtime.zip' }, launch: { kind: 'exe', path: '**/run.exe' }, env: { RUNTIME_HOME: '{app}', RUNTIME_CACHE: '{cache}/packages' }, ...over } as never);
const app = (over: Record<string, unknown> = {}) => releaseManifest({ needs: ['runtime'], asset: { pattern: 'tool.zip' }, ...over } as never);

function publish(repo: string, tag: string, file: string, program: string): void {
  const r = mock.repos.get(repo) ?? mock.add({ full_name: repo, releases: [] });
  r.releases = [{ tag, assets: [{ name: file, data: makeZip([{ name: program, data: `${repo} ${tag}` }, { name: 'LICENSE', data: 'x' }]) }] }, ...(r.releases ?? [])];
}
const publishBoth = () => {
  publish('acme/runtime', 'v1', 'runtime.zip', 'bin/run.exe');
  publish('acme/tool', 'v1', 'tool.zip', 'tool.exe');
};
const pathOf = (env: NodeJS.ProcessEnv) => env[Object.keys(env).find((k) => k.toLowerCase() === 'path')!]!.split(path.delimiter);

describe('software an app runs on', () => {
  it('is installed first, and its programs and settings reach the app', async () => {
    publishBoth();
    const root = makeRoot([app(), runtime()]);
    const engine = makeEngine(root, mock);
    const seen: Progress[] = [];
    const r = await engine.install('tool', (p) => seen.push(p));
    expect(r.message).toBe('Installed Tool v1. Also installed: Runtime.');
    expect(seen[0]).toMatchObject({ phase: 'resolve', part: 'Runtime' });
    expect(seen.filter((p) => p.phase === 'done')).toEqual([{ phase: 'done' }]);

    const calls: NodeJS.ProcessEnv[] = [];
    await launchApp(engine, 'tool', { spawner: (_f, _a, o) => void calls.push(o.env!) });
    const home = path.join(root, APPS, 'runtime');
    expect(pathOf(calls[0]!)).toContain(path.join(home, 'bin'));
    expect(calls[0]).toMatchObject({ RUNTIME_HOME: home, VIBEKEY_APP_DIR: path.join(root, APPS, 'tool') });
    expect(calls[0]!.RUNTIME_CACHE).toContain(path.join(root, 'Data', 'runtime', '.cache'));
  });

  it('is there for setup, with the app’s own settings on top', async () => {
    publishBoth();
    const write = "require('fs').writeFileSync('seen.json',JSON.stringify([process.env.RUNTIME_HOME,process.env.RUNTIME_CACHE]))";
    mock.add({ full_name: 'me/web', releases: [{ tag: 'v1', assets: [] }], zipballs: { v1: makeZip([{ name: 'w/index.html', data: 'hi' }]) } });
    const root = makeRoot([runtime(), { ...app(), id: 'web', type: 'github-repo', repo: 'me/web', track: 'release', launch: { kind: 'static', path: 'index.html' }, env: { RUNTIME_CACHE: 'mine' }, setup: [{ command: 'node', args: ['-e', write] }] }]);
    await makeEngine(root, mock).install('web');
    expect(JSON.parse(fs.readFileSync(path.join(root, APPS, 'web', 'seen.json'), 'utf8'))).toEqual([path.join(root, APPS, 'runtime'), 'mine']);
  });

  it('is shared, kept while something uses it, and left to the owner afterwards', async () => {
    publishBoth();
    const root = makeRoot([app(), app({ id: 'other', name: 'Other' }), runtime()]);
    const engine = makeEngine(root, mock);
    await engine.install('tool');
    expect((await engine.install('other')).message).toBe('Installed Other v1');
    expect(mock.count(/download\/acme\/runtime/)).toBe(1);
    await expect(engine.remove('runtime')).rejects.toThrow('Runtime is used by Other, Tool. Uninstall those first.');
    expect((await engine.remove('other')).message).not.toContain('Still installed');
    expect((await engine.remove('tool')).message).toMatch(/Still installed, though no other app here needs it: Runtime$/);
    const cache = path.join(root, 'Data', 'runtime', `.cache${APPS.slice('Apps'.length)}`);
    fs.mkdirSync(path.join(cache, 'packages'), { recursive: true });
    fs.writeFileSync(path.join(root, 'Data', 'runtime', 'mine.txt'), 'x');
    await engine.remove('runtime');
    expect(fs.readdirSync(path.join(root, 'Data', 'runtime'))).toEqual(['mine.txt']);
  });

  it('updates by itself, and is added to an app that was installed without it', async () => {
    publishBoth();
    const root = makeRoot([app({ needs: undefined }), runtime()]);
    await makeEngine(root, mock).install('tool');
    fs.writeFileSync(path.join(root, 'Catalog', 'test.json'), JSON.stringify({ name: 'test', entries: [app(), runtime()] }));
    const engine = makeEngine(root, mock);
    expect((await engine.install('tool')).message).toBe('Tool is already installed and up to date (v1). Also installed: Runtime.');
    expect(engine.appEnv('tool').RUNTIME_HOME).toBe(path.join(root, APPS, 'runtime'));
    publish('acme/runtime', 'v2', 'runtime.zip', 'bin/run.exe');
    expect((await engine.updateAll()).map((r) => r.message)).toEqual(['Updated Runtime: v1 → v2']);
  });

  it('stops the install with a clear reason when it cannot be had', async () => {
    publish('acme/tool', 'v1', 'tool.zip', 'tool.exe');
    const root = makeRoot([app(), runtime(), app({ id: 'lost', name: 'Lost', needs: ['nowhere'] })]);
    const engine = makeEngine(root, mock);
    await expect(engine.install('tool')).rejects.toThrow(/^Tool needs Runtime, which could not be installed: /);
    await expect(engine.install('lost')).rejects.toThrow('Lost needs "nowhere", which is in none of the catalogs that are turned on.');
    expect(engine.getInstalled('tool')).toBeNull();
  });

  it('survives two packages that need each other', async () => {
    publishBoth();
    const engine = makeEngine(makeRoot([app(), runtime({ needs: ['tool'] })]), mock);
    expect((await engine.install('tool')).action).toBe('install');
    expect(engine.appEnv('tool').RUNTIME_HOME).toBeTruthy();
  });
});

describe('a download named by a checksum list', () => {
  const zip = (v: string) => makeZip([{ name: `node-v${v}-win-x64/node.exe`, data: v }]);
  const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
  const manifest = () => ({ ...releaseManifest(), id: 'node', name: 'Node', type: 'download-list', repo: undefined, list: `${mock.base}/download/x/node/latest/SHASUMS256.txt`, asset: { pattern: 'node-v*-win-x64.zip' }, launch: { kind: 'exe', path: 'node.exe' } });
  const serve = (versions: string[], lie = false) => {
    const files = versions.map((v) => ({ name: `node-v${v}-win-x64.zip`, data: zip(v) }));
    const lines = files.map((f) => `${lie ? 'a'.repeat(64) : sha(f.data)}  ${f.name}`).concat(`${'b'.repeat(64)}  node-v99.0.0-win-arm64.zip`, `${'c'.repeat(64)}  win-x64/node.exe`);
    mock.add({ full_name: 'x/node', releases: [{ tag: 'latest', assets: [...files, { name: 'SHASUMS256.txt', data: Buffer.from(`${lines.join('\n')}\n`) }] }] });
  };

  it('installs the newest version listed, checks it, and sees the next one', async () => {
    serve(['26.9.0', '26.10.0']);
    const root = makeRoot([manifest()]);
    const engine = makeEngine(root, mock);
    expect(await engine.install('node')).toMatchObject({ version: '26.10.0', warnings: [] });
    expect(fs.readFileSync(path.join(root, APPS, 'node', 'node.exe'), 'utf8')).toBe('26.10.0');
    expect((await engine.checkUpdates())[0]).toMatchObject({ available: false, resolved: true });
    serve(['26.11.0']);
    expect((await engine.update('node')).message).toBe('Updated Node: 26.10.0 → 26.11.0');
  });

  it('refuses a file that does not match the list, and says when the list names none', async () => {
    serve(['26.9.0'], true);
    const engine = makeEngine(makeRoot([manifest()]), mock);
    await expect(engine.install('node')).rejects.toThrow(/SHA-256 mismatch/);
    serve([]);
    await expect(engine.install('node')).rejects.toThrow(/names no file like node-v\*-win-x64\.zip/);
  });

  it('is validated', () => {
    const errors = (over: object) => validateManifest({ ...manifest(), ...over }).errors.join(' ');
    expect(errors({})).toBe('');
    expect(errors({ list: 'http://example.org/sums' })).toMatch(/list: must be an https/);
    expect(errors({ asset: { pattern: 'node.zip' } })).toMatch(/one \*/);
    expect(errors({ asset: { pattern: 'a*/b.zip' } })).toMatch(/one \*/);
  });
});

describe('additions to a manifest', () => {
  it('writes the files a download is adapted with', async () => {
    publish('acme/tool', 'v1', 'tool.zip', 'lib/tool');
    const root = makeRoot([app({ needs: undefined, files: { 'bin/tool': '#!/bin/sh\necho hi\n' }, launch: { kind: 'exe', path: 'bin/tool' } })]);
    expect((await makeEngine(root, mock).install('tool')).warnings).toEqual([]);
    const file = path.join(root, APPS, 'tool', 'bin', 'tool');
    expect(fs.readFileSync(file, 'utf8')).toBe('#!/bin/sh\necho hi\n');
    if (process.platform !== 'win32') expect(fs.statSync(file).mode & 0o111).not.toBe(0);
  });

  it.each([
    [{ needs: ['../x'] }, /needs/],
    [{ needs: ['tool'] }, /needs/],
    [{ files: { '../evil': 'x' } }, /traversal/],
    [{ files: { a: 1 } }, /files\.a/],
    [{ type: 'github-repo', files: { a: 'x' } }, /only for downloaded programs/],
  ])('rejects %j', (over, why) => {
    expect(validateManifest({ ...releaseManifest(), ...over }).errors.join(' ')).toMatch(why);
  });
});

it('asks Apple for Rosetta only when an Intel program is opened on Apple silicon', async () => {
  const macho = (cpu: number) => {
    const b = Buffer.alloc(32);
    b.writeUInt32LE(0xfeedfacf, 0);
    b.writeUInt32LE(cpu, 4);
    return b;
  };
  const script = async (cpu: number, arch: string) => {
    mock.repos.clear();
    mock.add({ full_name: 'acme/tool', releases: [{ tag: 'v1', assets: [{ name: 'tool.zip', data: makeZip([{ name: 'tool', data: macho(cpu), mode: 0o100755 }, { name: 'x', data: 'x' }]) }] }] });
    const root = makeRoot([app({ needs: undefined, launch: { kind: 'exe', path: 'tool', console: true } })]);
    const engine = makeEngine(root, mock, { platform: 'darwin', arch });
    await engine.install('tool');
    await launchApp(engine, 'tool', { spawner: () => undefined });
    return fs.readFileSync(path.join(root, 'Data', 'tool', 'launch.command'), 'utf8');
  };
  expect(await script(0x01000007, 'arm64')).toContain('softwareupdate --install-rosetta');
  expect(await script(0x0100000c, 'arm64')).not.toContain('rosetta');
  expect(await script(0x01000007, 'x64')).not.toContain('rosetta');
});
