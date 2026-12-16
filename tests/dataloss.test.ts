// Regressions from the December 2026 review: ways VibeKey could lose settings, or stop answering.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { GithubClient } from '../src/core/github.js';
import { ensureRoot, programDir } from '../src/core/paths.js';
import { serveStatic } from '../src/core/staticserve.js';
import { APPS, cleanupTmp, makeEngine, makeRoot, releaseManifest, tmpDir } from './helpers/env.js';
import { MockGithub } from './helpers/mockgithub.js';
import { makeZip } from './helpers/zip.js';

const mock = new MockGithub();
beforeAll(async () => {
  await mock.start();
});
afterAll(() => mock.stop());
beforeEach(() => mock.repos.clear());
afterEach(cleanupTmp);

function publish(tag: string, name = 'tool') {
  mock.repos.delete(`acme/${name}`);
  mock.add({
    full_name: `acme/${name}`,
    releases: [{ tag, assets: [{ name: `tool-${tag}-win-x64.zip`, data: makeZip([{ name: 'tool.exe', data: tag }, { name: 'UserData/settings.json', data: 'default' }, { name: 'lib/a.dll', data: 'a' }]) }] }],
  });
}
const withSettings = releaseManifest({ persist: ['UserData'] });
const settings = (root: string, ...where: string[]) => path.join(root, APPS, ...where, 'UserData', 'settings.json');
const read = (f: string) => fs.readFileSync(f, 'utf8');

describe('settings kept inside the app folder (persist)', () => {
  it('survive uninstall and come back with the next install', async () => {
    publish('v1');
    const root = makeRoot([withSettings]);
    const engine = makeEngine(root, mock);
    await engine.install('tool');
    fs.writeFileSync(settings(root, 'tool'), 'mine');
    await engine.remove('tool');
    expect(fs.existsSync(path.join(root, APPS, 'tool'))).toBe(false);
    expect(read(path.join(root, 'Data', 'tool', '.persist', 'UserData', 'settings.json'))).toBe('mine');
    await engine.install('tool');
    expect(read(settings(root, 'tool'))).toBe('mine');
    expect(fs.existsSync(path.join(root, 'Data', 'tool', '.persist'))).toBe(false);
    await engine.remove('tool', { purgeData: true });
    expect(fs.existsSync(path.join(root, 'Data', 'tool'))).toBe(false);
  });

  it('follow a rollback, and the next update does not lose them', async () => {
    publish('v1');
    const root = makeRoot([withSettings]);
    const engine = makeEngine(root, mock);
    await engine.install('tool');
    fs.writeFileSync(settings(root, 'tool'), 'older');
    publish('v2');
    await engine.update('tool');
    fs.writeFileSync(settings(root, 'tool'), 'newest');

    expect((await engine.rollback('tool')).warnings).toEqual([]);
    expect(read(path.join(root, APPS, 'tool', 'tool.exe'))).toBe('v1');
    expect(read(settings(root, 'tool'))).toBe('newest');
    expect(read(settings(root, '.rollback', 'tool'))).toBe('older'); // still there if v1 cannot read the newer file
    await engine.update('tool');
    expect(read(path.join(root, APPS, 'tool', 'tool.exe'))).toBe('v2');
    expect(read(settings(root, 'tool'))).toBe('newest');
  });
});

describe.skipIf(process.platform !== 'win32')('uninstalling a program that is running', () => {
  it('is refused in plain words and removes nothing', async () => {
    publish('v1');
    const root = makeRoot([releaseManifest()]);
    const engine = makeEngine(root, mock);
    await engine.install('tool');
    const dir = path.join(root, APPS, 'tool');
    fs.copyFileSync(process.execPath, path.join(dir, 'zz.exe'));
    const child = spawn(path.join(dir, 'zz.exe'), ['-e', 'console.log("up"); setTimeout(() => {}, 60000)'], { stdio: ['ignore', 'pipe', 'ignore'] });
    try {
      await new Promise((r) => child.stdout.once('data', r));
      const before = fs.readdirSync(dir, { recursive: true });
      await expect(engine.remove('tool')).rejects.toThrow(/Tool is still in use.*Nothing was removed/);
      expect(fs.readdirSync(dir, { recursive: true })).toEqual(before);
      expect(engine.getInstalled('tool')).not.toBeNull();
    } finally {
      const closed = new Promise((r) => child.once('close', r));
      child.kill();
      await closed;
    }
    await engine.remove('tool');
    expect(fs.existsSync(dir)).toBe(false);
  });
});

describe('two VibeKey processes on one folder', () => {
  it('keep each other\'s favorites and catalog choices', () => {
    const root = makeRoot([releaseManifest(), releaseManifest({ id: 'other' })]);
    const ui = makeEngine(root, mock);
    const cli = makeEngine(root, mock);
    cli.setPinned('other', true);
    cli.setCatalogEnabled('examples-ben-vibe', true);
    ui.setPinned('tool', true);
    const config = JSON.parse(read(path.join(root, 'config.json')));
    expect(config.pinned.sort()).toEqual(['other', 'tool']);
    expect(config.catalogs['examples-ben-vibe']).toBe(true);
  });
});

describe('batches', () => {
  it('a profile import carries on past an app that fails', async () => {
    publish('v1');
    const root = makeRoot([releaseManifest({ id: 'bad', repo: 'acme/missing' }), releaseManifest()]);
    const r = await makeEngine(root, mock).importProfile({ format: 'vibekey-profile', version: 1, installed: [{ id: 'bad' }, { id: 'tool' }] }, { install: true });
    expect(r.installed).toEqual(['tool']);
    expect(r.failed).toEqual([expect.stringMatching(/^bad: /)]);
  });
});

describe('a separate root', () => {
  const file = 'starter.json';
  const shipped = read(path.join(programDir(), 'Catalog', file));
  const copyOf = (root: string) => path.join(root, 'Catalog', file);
  const record = (root: string) => path.join(root, 'Data', '.vibekey', 'catalog-copies.json');

  it('receives catalog changes, but never over the user\'s own edits', () => {
    const root = tmpDir();
    ensureRoot(root);
    expect(read(copyOf(root))).toBe(shipped);

    // The copy is an older shipped version: replaced.
    fs.writeFileSync(copyOf(root), '{"entries":[]}');
    fs.writeFileSync(record(root), JSON.stringify({ [file]: createHash('sha256').update('{"entries":[]}').digest('hex') }));
    ensureRoot(root);
    expect(read(copyOf(root))).toBe(shipped);
    expect(fs.existsSync(`${copyOf(root)}.bak`)).toBe(false);

    // Edited since it was copied: left alone.
    fs.writeFileSync(copyOf(root), '{"entries":[],"mine":true}');
    ensureRoot(root);
    expect(read(copyOf(root))).toBe('{"entries":[],"mine":true}');

    // From before the record existed, so nobody knows: replaced, with a backup.
    fs.rmSync(record(root));
    ensureRoot(root);
    expect(read(copyOf(root))).toBe(shipped);
    expect(read(`${copyOf(root)}.bak`)).toBe('{"entries":[],"mine":true}');
  });
});

describe('downloads', () => {
  const serve = async (handler: http.RequestListener) => {
    const server = http.createServer(handler);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/file`, close: () => (server.closeAllConnections(), server.close()) };
  };

  it('may take longer than the stall limit while data arrives, and stop with a reason when it does not', async () => {
    const gh = new GithubClient({ token: null, stallMs: 1000 });
    const slow = await serve((_req, res) => {
      let n = 0;
      const t = setInterval(() => (++n > 8 ? (clearInterval(t), res.end()) : res.write('x')), 200);
    });
    const stuck = await serve((_req, res) => void res.write('x'));
    try {
      expect((await gh.download(slow.url, path.join(tmpDir(), 'f'))).size).toBe(8);
      await expect(gh.download(stuck.url, path.join(tmpDir(), 'f'))).rejects.toThrow(/nothing arrived/);
    } finally {
      slow.close();
      stuck.close();
    }
  });

  it('write the GitHub cache once per burst of requests', async () => {
    for (const n of ['a', 'b', 'c', 'd', 'e', 'f']) publish('v1', n);
    const root = makeRoot(['a', 'b', 'c', 'd', 'e', 'f'].map((id) => releaseManifest({ id, repo: `acme/${id}` })));
    const engine = makeEngine(root, mock);
    const write = vi.spyOn(fs, 'writeFileSync');
    await engine.checkUpdates({ catalog: true });
    const writes = write.mock.calls.filter(([f]) => String(f).includes('etags.json'));
    write.mockRestore();
    expect(writes.length).toBeLessThanOrEqual(2);
    const cache = JSON.parse(read(path.join(root, 'Data', '.vibekey', 'cache', 'etags.json')));
    expect(Object.keys(cache)).toHaveLength(6);
  });
});

describe('static files', () => {
  it('a file that fails while being read does not stop the server', async () => {
    const dir = tmpDir();
    fs.writeFileSync(path.join(dir, 'index.html'), 'ok');
    const real = fs.createReadStream;
    const server = http.createServer((_req, res) => serveStatic(res, dir, ''));
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
    const broken = vi.spyOn(fs, 'createReadStream').mockImplementationOnce((f) => real(`${String(f)}.gone`));
    try {
      await expect(fetch(url).then((r) => r.text())).rejects.toThrow();
      expect(await (await fetch(url)).text()).toBe('ok');
    } finally {
      broken.mockRestore();
      server.close();
    }
  });
});
