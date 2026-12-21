import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Spawner } from '../src/core/proc.js';
import { startServer, type RunningServer } from '../src/server/server.js';
import { APPS, cleanupTmp, makeEngine, makeRoot, releaseManifest } from './helpers/env.js';
import { MockGithub } from './helpers/mockgithub.js';
import { makeZip } from './helpers/zip.js';
import { CATEGORIES } from '../src/core/manifest.js';

const mock = new MockGithub();
beforeAll(async () => {
  await mock.start();
});
afterAll(() => mock.stop());

let srv: RunningServer;
let root: string;
let spawned: { file: string; args: string[] }[];

const toolZip = (v: string) => makeZip([{ name: 'tool.exe', data: `EXE-${v}` }]);
function publish(tag: string) {
  const repo = mock.repos.get('acme/tool') ?? mock.add({ full_name: 'acme/tool', description: 'x', license: 'MIT', releases: [] });
  repo.releases = [{ tag, assets: [{ name: `tool-${tag}-win-x64.zip`, data: toolZip(tag) }] }, ...(repo.releases ?? [])];
}

beforeEach(async () => {
  mock.repos.clear();
  spawned = [];
  publish('v1');
  root = makeRoot([releaseManifest({ asset: { pattern: 'tool-*-win-x64.zip' } })]);
  const spawner: Spawner = (file, args) => (spawned.push({ file, args }), undefined);
  srv = await startServer({ engine: makeEngine(root, mock), port: 0, launchCtx: { spawner } });
});
afterEach(async () => {
  await srv.close();
  cleanupTmp();
});

const POST = { 'x-vibekey': '1', 'content-type': 'application/json' };
const get = async (p: string) => (await fetch(`${srv.url}${p}`)).json();
const post = async (p: string, body: unknown = {}, headers: Record<string, string> = POST) => fetch(`${srv.url}${p}`, { method: 'POST', headers, body: JSON.stringify(body) });

async function waitJob(id: string) {
  for (let i = 0; i < 100; i++) {
    const j = await get(`/api/jobs/${id}`);
    if (j.status !== 'running') return j;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('job timed out');
}

function rawRequest(opts: http.RequestOptions & { body?: string }): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: srv.port, ...opts }, (res) => {
      let b = '';
      res.on('data', (c) => (b += c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: b }));
    });
    req.on('error', reject);
    req.end(opts.body);
  });
}

describe('API', () => {
  it('serves the launcher UI and a ping', async () => {
    expect(await get('/api/ping')).toEqual({ ok: true, app: 'vibekey', root });
    const html = await (await fetch(srv.url)).text();
    expect(html).toContain('<title>VibeKey</title>');
    expect((await fetch(`${srv.url}/app.js`)).headers.get('content-type')).toMatch(/javascript/);
    const csp = (await fetch(srv.url)).headers.get('content-security-policy');
    expect(csp).toContain("default-src 'self'");
  });

  it('GET /api/state lists categories, catalogs and apps', async () => {
    const s = await get('/api/state');
    expect(s.categories).toEqual([...CATEGORIES]);
    expect(s.apps).toHaveLength(1);
    expect(s.apps[0]).toMatchObject({ id: 'tool', installed: null, pinned: false, inCatalog: true });
    expect(s.catalogs.map((c: { name: string }) => c.name)).toContain('test');
    expect(s.root).toBe(root);
  });

  it('install runs as a job with progress, then shows up as installed', async () => {
    const res = await post('/api/install/tool');
    expect(res.status).toBe(202);
    const job = await res.json();
    const done = await waitJob(job.id);
    expect(done).toMatchObject({ status: 'done', results: [{ action: 'install', version: 'v1' }] });
    const s = await get('/api/state');
    expect(s.apps[0].installed).toMatchObject({ version: 'v1', method: 'release', path: `${APPS}/tool` });
    expect(fs.readFileSync(path.join(root, APPS, 'tool', 'tool.exe'), 'utf8')).toBe('EXE-v1');
  });

  it('install errors surface on the job instead of crashing the server', async () => {
    mock.repos.clear();
    const job = await (await post('/api/install/tool')).json();
    const done = await waitJob(job.id);
    expect(done.status).toBe('error');
    expect(done.error).toMatch(/no published releases/);
    expect((await fetch(`${srv.url}/api/ping`)).ok).toBe(true);
  });

  it('check-updates → update → rollback → remove', async () => {
    await waitJob((await (await post('/api/install/tool')).json()).id);
    publish('v2');
    const chk = await (await post('/api/check-updates')).json();
    expect(chk.results[0]).toMatchObject({ id: 'tool', available: true, latest: 'v2' });
    expect((await get('/api/state')).apps[0].update.available).toBe(true);
    expect((await waitJob((await (await post('/api/update/tool')).json()).id)).status).toBe('done');
    const s = await get('/api/state');
    expect(s.apps[0]).toMatchObject({ hasRollback: true, installed: { version: 'v2' } });
    expect((await (await post('/api/rollback/tool')).json()).version).toBe('v1');
    const rm = await (await post('/api/remove/tool')).json();
    expect(rm.message).toMatch(/Removed/);
    expect((await get('/api/state')).apps[0].installed).toBeNull();
  });

  it('update-all runs as one job', async () => {
    await waitJob((await (await post('/api/install/tool')).json()).id);
    publish('v2');
    const job = await waitJob((await (await post('/api/update-all')).json()).id);
    expect(job.results).toMatchObject([{ id: 'tool', action: 'update', version: 'v2' }]);
  });

  it('launch and open-folder go through the (injected) spawner', async () => {
    await waitJob((await (await post('/api/install/tool')).json()).id);
    const plan = await (await post('/api/launch/tool')).json();
    expect(plan).toMatchObject({ kind: 'exe', started: true });
    expect(spawned[0]?.file).toBe(path.join(root, APPS, 'tool', 'tool.exe'));
    const f = await (await post('/api/open-folder/tool')).json();
    expect(f.dir).toBe(path.join(root, APPS, 'tool'));
    expect(spawned.at(-1)?.args).toContain(path.join(root, APPS, 'tool'));
    expect((await post('/api/launch/ghost')).status).toBe(400);
  });

  it('pin toggles favorites and persists into config.json', async () => {
    await post('/api/pin/tool', { pinned: true });
    expect((await get('/api/state')).apps[0].pinned).toBe(true);
    expect(JSON.parse(fs.readFileSync(path.join(root, 'config.json'), 'utf8')).pinned).toEqual(['tool']);
    await post('/api/pin/tool', { pinned: false });
    expect((await get('/api/state')).apps[0].pinned).toBe(false);
  });

  it('inspect + add generate and save a manifest from a GitHub repo', async () => {
    mock.add({ full_name: 'me/site', description: 'Static site', license: 'MIT', files: { 'index.html': '<html>' } });
    const r = await (await post('/api/inspect', { input: 'me/site' })).json();
    expect(r.manifest).toMatchObject({ id: 'site', type: 'github-repo', launch: { kind: 'static', path: 'index.html' } });
    const add = await post('/api/add', { manifest: r.manifest });
    expect(add.status).toBe(200);
    expect(fs.existsSync(path.join(root, 'Catalog', 'user', 'site.json'))).toBe(true);
    const s = await get('/api/state');
    expect(s.apps.map((a: { id: string }) => a.id)).toEqual(expect.arrayContaining(['site', 'tool']));
    expect((await post('/api/add', { manifest: { id: 'bad' } })).status).toBe(400);
    expect((await post('/api/inspect', { input: 'nonsense' })).status).toBe(400);
  });

  it('add with install:true returns a job', async () => {
    const m = releaseManifest({ id: 'tool-b' });
    const res = await post('/api/add', { manifest: m, install: true });
    expect(res.status).toBe(202);
    const body = await res.json();
    expect((await waitJob(body.job.id)).status).toBe('done');
    expect(fs.existsSync(path.join(root, APPS, 'tool-b', 'tool.exe'))).toBe(true);
  });

  it('catalog toggles are applied and saved', async () => {
    const s = await (await post('/api/catalogs', { name: 'test', enabled: false })).json();
    expect(s.apps).toHaveLength(0);
    expect((await post('/api/catalogs', { name: 'nope', enabled: true })).status).toBe(400);
  });

  it('health reports portable state; export returns a downloadable profile', async () => {
    const h = await get('/api/health');
    expect(h).toMatchObject({ root, portable: true });
    expect(h.checks.length).toBeGreaterThan(3);
    const res = await fetch(`${srv.url}/api/export`);
    expect(res.headers.get('content-disposition')).toMatch(/attachment; filename="vibekey-profile-/);
    expect((await res.json()).format).toBe('vibekey-profile');
  });

  it('repair runs as a job; the full report has the drive and what takes up the space', async () => {
    await waitJob((await (await post('/api/install/tool')).json()).id);
    fs.writeFileSync(path.join(root, APPS, 'tool', 'tool.exe'), '');
    expect((await get('/api/health')).apps[0]).toMatchObject({ id: 'tool', ok: false, repairable: true });
    const done = await waitJob((await (await post('/api/repair/tool')).json()).id);
    expect(done).toMatchObject({ kind: 'repair', status: 'done', results: [{ action: 'repair', version: 'v1' }] });
    const h = await get('/api/health?fresh');
    expect(h).toMatchObject({ healthy: true, drive: { free: expect.any(Number) }, space: [{ id: 'tool', name: 'Tool' }] });
    expect((await waitJob((await (await post('/api/repair/ghost')).json()).id)).error).toMatch(/Unknown package/);
  });

  it('clean deletes rollback copies', async () => {
    await waitJob((await (await post('/api/install/tool')).json()).id);
    publish('v2');
    await waitJob((await (await post('/api/update/tool')).json()).id);
    expect(await (await post('/api/clean')).json()).toMatchObject({ removed: ['tool'], kept: [] });
    expect((await get('/api/state')).apps[0].hasRollback).toBe(false);
  });

  it('import takes a whole profile and says what is still to install', async () => {
    const profile = { format: 'vibekey-profile', version: 1, installed: [{ id: 'tool' }, { id: 'gone', name: 'Gone' }], config: { pinned: ['tool'] }, padding: 'x'.repeat(300_000) };
    expect(await (await post('/api/import', profile)).json()).toMatchObject({ missing: [{ id: 'tool', name: 'Tool' }], unavailable: ['Gone'], manifestsAdded: [] });
    expect((await get('/api/state')).apps[0]).toMatchObject({ pinned: true, installed: null });
    const bad = await post('/api/import', { hello: 1 });
    expect(bad.status).toBe(400);
    expect((await bad.json()).error).toMatch(/Not a VibeKey profile/);
  });

  it('repair, clean and import need the X-VibeKey header like every other change', async () => {
    for (const p of ['/api/repair/tool', '/api/clean', '/api/import']) expect((await post(p, {}, { 'content-type': 'application/json' })).status, p).toBe(403);
  });

  it('unknown routes and jobs 404', async () => {
    expect((await fetch(`${srv.url}/api/nope`)).status).toBe(404);
    expect((await fetch(`${srv.url}/api/jobs/zzz`)).status).toBe(404);
  });
});

describe('request hardening (CSRF / DNS rebinding / traversal)', () => {
  it('refuses mutating requests without the X-VibeKey header', async () => {
    const res = await post('/api/pin/tool', { pinned: true }, { 'content-type': 'application/json' });
    expect(res.status).toBe(403);
    expect(JSON.parse(fs.readFileSync(path.join(root, 'config.json'), 'utf8')).pinned ?? []).toEqual([]);
  });

  it('refuses cross-origin requests even with the header', async () => {
    const res = await post('/api/pin/tool', { pinned: true }, { ...POST, origin: 'https://evil.example' });
    expect(res.status).toBe(403);
  });

  it('accepts same-origin requests', async () => {
    const res = await post('/api/pin/tool', { pinned: true }, { ...POST, origin: srv.url });
    expect(res.status).toBe(200);
  });

  it('refuses unexpected Host headers (DNS rebinding)', async () => {
    expect((await rawRequest({ path: '/api/state', headers: { host: 'evil.example' } })).status).toBe(403);
    expect((await rawRequest({ path: '/api/state', headers: { host: `evil.example:${srv.port}` } })).status).toBe(403);
    expect((await rawRequest({ path: '/api/state', headers: { host: `localhost:${srv.port}` } })).status).toBe(200);
  });

  it('rejects oversized or malformed bodies', async () => {
    expect((await rawRequest({ method: 'POST', path: '/api/pin/tool', headers: { ...POST, host: `127.0.0.1:${srv.port}` }, body: '{not json' })).status).toBe(400);
    expect((await rawRequest({ method: 'POST', path: '/api/pin/tool', headers: { ...POST, host: `127.0.0.1:${srv.port}` }, body: JSON.stringify({ x: 'a'.repeat(300_000) }) })).status).toBe(413);
  });

  it('does not allow path traversal out of the UI folder', async () => {
    for (const p of ['/..%2f..%2fpackage.json', '/%2e%2e/package.json', '/..%5cpackage.json']) {
      const r = await rawRequest({ path: p, headers: { host: `127.0.0.1:${srv.port}` } });
      expect([403, 404]).toContain(r.status);
      expect(r.body).not.toContain('"name": "vibekey"');
    }
  });
});

describe('static app hosting (/app/<id>/)', () => {
  async function installSite() {
    const site = path.join(root, 'site');
    fs.mkdirSync(path.join(site, 'sub'), { recursive: true });
    fs.writeFileSync(path.join(site, 'index.html'), '<h1>site</h1>');
    fs.writeFileSync(path.join(site, 'sub', 'a.js'), 'console.log(1)');
    fs.writeFileSync(path.join(root, 'secret.txt'), 'top secret');
    fs.writeFileSync(path.join(root, 'Catalog', 'test.json'), JSON.stringify({ entries: [{ id: 'site', name: 'Site', description: 'd', category: 'AI & Dev', type: 'local-app', mode: 'copy', source: { path: 'site' }, launch: { kind: 'static', path: 'index.html' } }] }));
    await post('/api/catalogs', { name: 'test', enabled: true });
    expect(await waitJob((await (await post('/api/install/site')).json()).id)).toMatchObject({ status: 'done' });
  }

  it('serves installed apps sandboxed, and launch resolves to the served URL', async () => {
    await installSite();
    const res = await fetch(`${srv.url}/app/site/`);
    expect(await res.text()).toBe('<h1>site</h1>');
    expect(res.headers.get('content-security-policy')).toMatch(/^sandbox/);
    expect((await fetch(`${srv.url}/app/site/sub/a.js`)).headers.get('content-type')).toMatch(/javascript/);
    const plan = await (await post('/api/launch/site')).json();
    expect(plan.url).toBe(`${srv.url}/app/site/index.html`);
    expect(spawned[0]?.args.join(' ')).toContain('/app/site/index.html');
  });

  it('blocks traversal and unknown apps', async () => {
    await installSite();
    for (const p of ['/app/site/..%2f..%2fsecret.txt', '/app/site/%2e%2e/%2e%2e/secret.txt', '/app/site/..%5c..%5csecret.txt']) {
      const r = await rawRequest({ path: p, headers: { host: `127.0.0.1:${srv.port}` } });
      expect([403, 404]).toContain(r.status);
      expect(r.body).not.toContain('top secret');
    }
    expect((await fetch(`${srv.url}/app/ghost/`)).status).toBe(404);
  });
});
