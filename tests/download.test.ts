import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { launchApp } from '../src/core/launch.js';
import { expandPlaceholders, validateManifest } from '../src/core/manifest.js';
import type { Spawner } from '../src/core/proc.js';
import { APPS, cleanupTmp, makeEngine, makeRoot } from './helpers/env.js';
import { MockGithub } from './helpers/mockgithub.js';
import { makeTar } from './helpers/tar.js';
import { makeZip } from './helpers/zip.js';

const mock = new MockGithub();
const sha = (b: Buffer): string => createHash('sha256').update(b).digest('hex');
const zip = makeZip([{ name: 'maps-1/' }, { name: 'maps-1/tool.exe', data: 'MZ' }]);
const zip2 = makeZip([{ name: 'maps-2/' }, { name: 'maps-2/tool.exe', data: 'MZ2' }]);

beforeAll(async () => {
  await mock.start();
  mock.add({
    full_name: 'acme/maps',
    releases: [
      { tag: 'v1', assets: [{ name: 'maps.zip', data: zip }] },
      { tag: 'v2', assets: [{ name: 'maps.zip', data: zip2 }] },
    ],
  });
});
afterAll(async () => {
  await mock.stop();
  cleanupTmp();
});

const download = (over: Record<string, unknown> = {}) => ({
  id: 'maps',
  name: 'Maps',
  description: 'A pinned download',
  category: 'Maps & 3D',
  type: 'download',
  url: `${mock.base}/download/acme/maps/v1/maps.zip`,
  version: '1.0',
  sha256: sha(zip),
  launch: { kind: 'exe', path: 'tool.exe' },
  ...over,
});

interface Spawned {
  file: string;
  args: string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}
const recorder = (): { calls: Spawned[]; spawner: Spawner } => {
  const calls: Spawned[] = [];
  return { calls, spawner: (file, args, opts) => void calls.push({ file, args, cwd: opts.cwd, env: opts.env }) };
};

describe('download manifests', () => {
  it('need an https URL, a version and a checksum', () => {
    expect(validateManifest(download()).ok).toBe(true);
    for (const bad of [{ url: 'http://example.com/a.zip' }, { url: 'https://example.com/' }, { version: undefined }, { sha256: undefined }, { launch: undefined }]) {
      expect(validateManifest(download(bad)).ok, JSON.stringify(bad)).toBe(false);
    }
  });

  it('may not set variables that decide where a tool reads and writes, in any casing', () => {
    for (const name of ['Path', 'home', 'AppData', 'NODE_OPTIONS', 'vibekey_root']) {
      expect(validateManifest(download({ env: { [name]: 'x' } })).errors.join(), name).toMatch(/not a variable a manifest may set/);
    }
    expect(validateManifest(download({ env: { npm_config_cache: '{data}/npm' } })).ok).toBe(true);
    expect(validateManifest(download({ launch: { kind: 'exe', path: 'tool.exe', workdir: 'root' } })).ok).toBe(false);
  });

  it('fills placeholders with native paths and leaves other braces alone', () => {
    const vars = { data: path.resolve('d'), app: path.resolve('a') };
    expect(expandPlaceholders('{data}', vars)).toBe(vars.data);
    expect(expandPlaceholders('--library={data}/books/en', vars)).toBe(`--library=${path.join(vars.data, 'books', 'en')}`);
    expect(expandPlaceholders('{home}/x {other}', vars)).toBe('{home}/x {other}');
  });
});

describe('download packages', () => {
  it('installs the pinned file without sending a token, and rejects a different one', async () => {
    const engine = makeEngine(makeRoot([download(), download({ id: 'tampered', sha256: 'a'.repeat(64) })]), mock);
    await engine.install('maps');
    expect(engine.getInstalled('maps')).toMatchObject({ version: '1.0', method: 'download' });
    expect(fs.readFileSync(path.join(engine.paths.root, APPS, 'maps', 'tool.exe'), 'utf8')).toBe('MZ');
    expect(mock.log.filter((l) => l.url.startsWith('/download/')).every((l) => !l.auth)).toBe(true);
    await expect(engine.install('tampered')).rejects.toThrow(/SHA-256 mismatch/);
    expect(fs.existsSync(path.join(engine.paths.root, APPS, 'tampered'))).toBe(false);
  });

  it('offers an update when the catalog pins a newer version, and can roll back', async () => {
    const root = makeRoot([download()]);
    await makeEngine(root, mock).install('maps');
    const newer = download({ url: `${mock.base}/download/acme/maps/v2/maps.zip`, version: '2.0', sha256: sha(zip2) });
    fs.writeFileSync(path.join(root, 'Catalog', 'test.json'), JSON.stringify({ name: 'test', entries: [newer] }));
    const engine = makeEngine(root, mock);
    expect(await engine.checkUpdates()).toMatchObject([{ id: 'maps', available: true, latest: '2.0' }]);
    await engine.update('maps');
    expect(engine.getInstalled('maps')?.version).toBe('2.0');
    await engine.rollback('maps');
    expect(engine.getInstalled('maps')?.version).toBe('1.0');
  });

  it('unpacks a .tar.bz2 with the system\'s own program', async () => {
    const tar = makeTar([{ name: 'disk-1/' }, { name: 'disk-1/scan', data: '#!/bin/sh\n', mode: 0o755 }]);
    const windows = process.platform === 'win32';
    const bz = windows ? execFileSync(path.join(process.env.SystemRoot!, 'System32', 'tar.exe'), ['-cjf', '-', '@-'], { input: tar }) : execFileSync('bzip2', ['-c'], { input: tar });
    mock.add({ full_name: 'acme/disk', releases: [{ tag: 'v1', assets: [{ name: 'disk.tar.bz2', data: bz }] }] });
    const m = download({ id: 'disk', url: `${mock.base}/download/acme/disk/v1/disk.tar.bz2`, sha256: sha(bz), launch: { kind: 'exe', path: 'scan' } });
    const engine = makeEngine(makeRoot([m]), mock);
    await engine.install('disk');
    expect(fs.readFileSync(path.join(engine.paths.apps, 'disk', 'scan'), 'utf8')).toContain('#!/bin/sh');
  });
});

describe('releases that point at a build', () => {
  const llama = {
    id: 'llama',
    name: 'Llama',
    description: 'Stable releases name their build',
    category: 'AI & Dev',
    type: 'github-release',
    repo: 'acme/llama',
    asset: { pattern: 'llama-*-win.zip', buildTagAsset: 'nightly-tag.txt' },
    launch: { kind: 'exe', path: 'tool.exe' },
  };
  const pointer = (tag: string) => ({ name: 'nightly-tag.txt', data: Buffer.from(`${tag}\n`) });

  it('installs from the named build and reports the stable version', async () => {
    mock.add({
      full_name: 'acme/llama',
      releases: [
        { tag: 'b9', prerelease: true, assets: [{ name: 'llama-b9-win.zip', data: zip2 }] },
        { tag: 'v1.0', assets: [pointer('b7')] },
        { tag: 'b7', prerelease: true, assets: [{ name: 'llama-b7-win.zip', data: zip }] },
      ],
    });
    const engine = makeEngine(makeRoot([llama]), mock);
    await engine.install('llama');
    expect(engine.getInstalled('llama')).toMatchObject({ version: 'v1.0', source: { assetName: 'llama-b7-win.zip' } });
    expect(await engine.checkUpdates()).toMatchObject([{ id: 'llama', available: false }]);
  });

  it('refuses a pointer that is not a plain tag', async () => {
    mock.add({ full_name: 'acme/llama', releases: [{ tag: 'v1.0', assets: [pointer('../../other/repo')] }] });
    await expect(makeEngine(makeRoot([llama]), mock).install('llama')).rejects.toThrow(/does not hold a release tag/);
  });
});

describe('launch', () => {
  it('passes the manifest env and filled-in arguments to the program', async () => {
    const m = download({ env: { TOOL_CONFIG: '{data}/config' }, launch: { kind: 'exe', path: 'tool.exe', args: ['--library={data}/library'] } });
    const engine = makeEngine(makeRoot([m]), mock);
    await engine.install('maps');
    const { calls, spawner } = recorder();
    await launchApp(engine, 'maps', { spawner });
    const data = path.join(engine.paths.data, 'maps');
    expect(calls).toHaveLength(1);
    expect(calls[0]!.args).toEqual([`--library=${path.join(data, 'library')}`]);
    expect(calls[0]!.env?.TOOL_CONFIG).toBe(path.join(data, 'config'));
  });

  it('starts in the data folder and lists the files an argument pattern matches', async () => {
    const m = download({ offlineNote: 'Get maps first.', launch: { kind: 'exe', path: 'tool.exe', args: ['--port=1', '*.zim'], workdir: 'data' } });
    const engine = makeEngine(makeRoot([m]), mock);
    await engine.install('maps');
    const { calls, spawner } = recorder();
    await expect(launchApp(engine, 'maps', { spawner })).rejects.toThrow(/put \*\.zim files in Data\/maps\/ first\. Get maps first\./);
    expect(calls).toEqual([]);
    const data = path.join(engine.paths.data, 'maps');
    for (const f of ['b.zim', 'a map.zim', 'notes.txt', '-x.zim']) fs.writeFileSync(path.join(data, f), '');
    fs.mkdirSync(path.join(data, 'folder.zim'));
    await launchApp(engine, 'maps', { spawner });
    expect(calls[0]!.args).toEqual(['--port=1', 'a map.zim', 'b.zim']);
    expect(calls[0]!.cwd).toBe(data);
  });

  it('runs setup with the manifest env, and only opens the page of a server that is already up', async () => {
    const sha1 = '2'.repeat(40);
    mock.add({
      full_name: 'acme/web',
      commits: { main: sha1 },
      zipballs: { [sha1]: makeZip([{ name: 'w/' }, { name: 'w/setup.js', data: "require('fs').writeFileSync('seen.txt', process.env.DATA_DIR)" }]) },
    });
    const m = {
      id: 'web',
      name: 'Web',
      description: 'A local web app',
      category: 'Productivity',
      type: 'github-repo',
      repo: 'acme/web',
      track: 'branch',
      method: 'zipball',
      setup: [{ command: 'node', args: ['setup.js'] }],
      env: { DATA_DIR: '{data}/garden' },
      launch: { kind: 'command', command: 'npm', args: ['start'], openUrl: `${mock.base}/`, console: true },
    };
    const engine = makeEngine(makeRoot([m]), mock);
    await engine.install('web');
    expect(fs.readFileSync(path.join(engine.paths.root, APPS, 'web', 'seen.txt'), 'utf8')).toBe(path.join(engine.paths.data, 'web', 'garden'));
    const { calls, spawner } = recorder();
    const plan = await launchApp(engine, 'web', { spawner });
    expect(plan.description).toBe(`open ${mock.base}/`);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.args.join(' ')).toContain(mock.base);
  });
});
