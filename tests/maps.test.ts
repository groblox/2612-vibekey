import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, expect as pw } from '@playwright/test';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { Maps, parseIndex, readName, type MapsOptions } from '../src/core/maps.js';
import { startServer } from '../src/server/server.js';
import { cleanupTmp, makeEngine, makeRoot } from './helpers/env.js';
import { MockGithub } from './helpers/mockgithub.js';
import { makeZip } from './helpers/zip.js';

const sha = (b: Buffer): string => createHash('sha256').update(b).digest('hex');
const mock = new MockGithub();
const program = makeZip([{ name: 'kiwix/' }, { name: 'kiwix/kiwix-serve.exe', data: 'MZ' }]);
const kiwix = () => ({
  id: 'kiwix',
  name: 'Kiwix',
  description: 'Shows maps',
  category: 'Maps & 3D',
  type: 'download',
  url: `${mock.base}/download/acme/kiwix/v1/kiwix.zip`,
  version: '1',
  sha256: sha(program),
  launch: { kind: 'exe', path: '**/kiwix-serve.exe', workdir: 'data' },
});

/** A web server with a folder of maps. */
const site = {
  base: '',
  files: new Map<string, Buffer>(),
  /** Ranges asked for, in order. */
  asked: [] as string[],
  /** Break the connection after this many bytes, this many times. */
  cut: { after: 0, times: 0 },
  hang: false,
  ranges: true,
  down: false,
  wrongSum: false,
};
const listing = () => `<pre>${[...site.files.keys()].map((n) => `<a href="${n}">${n}</a>    2026-06-22 07:39  125M  `).join('\n')}</pre>`;
const server = http.createServer((req, res) => {
  const name = req.url!.slice(1);
  if (site.down) return void res.writeHead(503).end();
  if (!name) return void res.end(listing());
  const data = site.files.get(name.replace(/\.sha256$/, ''));
  if (!data) return void res.writeHead(404).end();
  if (name.endsWith('.sha256')) return void res.end(`${site.wrongSum ? '0'.repeat(64) : sha(data)}  ${name}\n`);
  site.asked.push(req.headers.range ?? 'all');
  const from = site.ranges ? Number(/bytes=(\d+)-/.exec(req.headers.range ?? '')?.[1] ?? 0) : 0;
  if (from >= data.length) return void res.writeHead(416, { 'content-range': `bytes */${data.length}` }).end();
  res.writeHead(from ? 206 : 200, { 'content-length': data.length - from, ...(from ? { 'content-range': `bytes ${from}-${data.length - 1}/${data.length}` } : {}) });
  if (site.hang) return void res.write(data.subarray(from, from + 1000));
  if (site.cut.times > 0) {
    site.cut.times--;
    return void res.write(data.subarray(from, from + site.cut.after), () => setTimeout(() => res.destroy(), 30));
  }
  res.end(data.subarray(from));
});

const ANDORRA = 'maps_en_andorra_2026-06.zim';
const USA = 'maps_en_united-states-of-america_2026-06.zim';
const data = randomBytes(300_000);

beforeAll(async () => {
  await mock.start();
  mock.add({ full_name: 'acme/kiwix', releases: [{ tag: 'v1', assets: [{ name: 'kiwix.zip', data: program }] }] });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  site.base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
});
afterEach(() => Object.assign(site, { files: new Map(), asked: [], cut: { after: 0, times: 0 }, hang: false, ranges: true, down: false, wrongSum: false }));
afterAll(async () => {
  await mock.stop();
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
  cleanupTmp();
});

const children: ChildProcess[] = [];
const fake = ((_file: string, args: string[], options: object) => {
  const child = spawn(process.execPath, [fileURLToPath(new URL('./helpers/fakekiwix.mjs', import.meta.url)), ...args], options);
  children.push(child);
  return child;
}) as unknown as typeof spawn;
const running = () => children.filter((c) => c.exitCode === null && c.signalCode === null).length;
const options = (): MapsOptions => ({ index: site.base, spawnImpl: fake, retryMs: 5 });

function setup(over: MapsOptions = {}) {
  site.files.set(ANDORRA, data);
  site.files.set(USA, Buffer.from('usa'));
  const engine = makeEngine(makeRoot([kiwix()]), mock);
  return { engine, maps: new Maps(engine, { ...options(), ...over }), dir: path.join(engine.paths.data, 'kiwix') };
}

describe('the list of maps', () => {
  it('reads the folder listing, keeps the newest of each place, and names them', () => {
    const row = (name: string, size: string) => `<a href="${name}">${name}</a>   2026-06-22 07:39  ${size}  `;
    const html = [
      '<a href="/zim/">Parent Directory</a>   -',
      row('maps_en_nordics_2026-08.zim', '9.0G'),
      row('maps_en_nordics_2026-08a.zim', '9.5G'),
      row('maps_en_nordics_2026-06.zim', '8.0G'),
      row(USA, '15G'),
      row('maps_en_isle-of-man_2026-06.zim', '100M'),
      row('maps_en_..%2f..%2fevil_2026-06.zim', '1M'),
      row('wikipedia_en_2026-06.zim', '1M'),
    ].join('\n');
    expect(parseIndex(html)).toMatchObject([
      { id: 'isle-of-man', name: 'Isle of Man', area: false, size: 100 * 1024 ** 2 },
      { id: 'nordics', name: 'Nordics', area: true, version: '2026-08a', size: 9.5 * 1024 ** 3 },
      { id: 'united-states-of-america', name: 'United States', area: false },
    ]);
    for (const bad of ['../maps_en_a_2026-06.zim', 'maps_en_a/b_2026-06.zim', 'maps_en_a_2026-06.zim.exe', 'maps_en__2026-06.zim']) expect(readName(bad)).toBeNull();
  });

  it('is kept for when there is no internet', async () => {
    const { maps } = setup();
    expect((await maps.places()).places).toHaveLength(2);
    site.down = true;
    expect(await maps.places()).not.toHaveProperty('error');
    const old = await maps.places(true);
    expect(old.places).toHaveLength(2);
    expect(old.error).toContain('it answered 503');
    expect((await new Maps(setup().engine, { index: 'http://127.0.0.1:9/' }).places()).error).toContain('there is no connection');
  });
});

describe('downloading a map', () => {
  it('installs Kiwix first, goes on after a broken connection, and checks the result', async () => {
    const { engine, maps, dir } = setup();
    site.cut = { after: 100_000, times: 2 };
    const phases = new Set<string>();
    expect(await maps.get('andorra', { onProgress: (p) => phases.add(p.phase) })).toMatchObject({ file: ANDORRA, name: 'Andorra', size: data.length });
    expect(engine.getInstalled('kiwix')).toBeTruthy();
    expect(site.asked).toHaveLength(3);
    expect(site.asked[0]).toBe('all');
    expect(site.asked[2]).toMatch(/^bytes=\d+-$/);
    expect(fs.readFileSync(path.join(dir, ANDORRA)).equals(data)).toBe(true);
    expect([...phases]).toEqual(['setup', 'download', 'verify']);
    expect(maps.local('.part')).toEqual([]);
  });

  it('keeps what arrived when stopped, and continues from there', async () => {
    const { maps } = setup();
    site.hang = true;
    const stop = new AbortController();
    await expect(maps.get('andorra', { signal: stop.signal, onProgress: (p) => p.phase === 'download' && p.received && setTimeout(() => stop.abort(), 50) })).rejects.toThrow('Stopped.');
    expect((await maps.status()).parts).toMatchObject([{ id: 'andorra', size: 1000 }]);
    site.hang = false;
    await maps.get('andorra');
    expect(site.asked).toEqual(['all', 'bytes=1000-']);
    expect((await maps.status()).maps).toMatchObject([{ id: 'andorra', newer: false }]);
  });

  it('copes with a complete part, a too long one, and a server that cannot continue', async () => {
    const { maps, dir } = setup();
    const part = path.join(dir, `${ANDORRA}.part`);
    const good = () => expect(fs.readFileSync(path.join(dir, ANDORRA)).equals(data)).toBe(true);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(part, data);
    await maps.get('andorra');
    good();
    await maps.delete(ANDORRA);
    fs.writeFileSync(part, Buffer.concat([data, data]));
    await maps.get('andorra');
    good();
    await maps.delete(ANDORRA);
    site.ranges = false;
    fs.writeFileSync(part, 'something');
    await maps.get('andorra');
    good();
  });

  it('gives up with a plain reason', async () => {
    const { maps } = setup({ stallMs: 40 });
    site.wrongSum = true;
    await expect(maps.get('andorra')).rejects.toThrow('arrived damaged');
    expect(maps.local('.part')).toEqual([]);
    site.wrongSum = false;
    site.cut = { after: 0, times: 99 };
    await expect(maps.get('andorra')).rejects.toThrow('The connection to the download was lost');
    await expect(maps.get('atlantis')).rejects.toThrow('no map called "atlantis"');
    site.files.delete(ANDORRA);
    await expect(maps.get('andorra')).rejects.toThrow('no longer offers this file');
  });

  it('replaces an older edition once the new one is complete', async () => {
    const { maps } = setup();
    await maps.get('andorra');
    const newer = 'maps_en_andorra_2026-08.zim';
    site.files.set(newer, Buffer.from('newer'));
    expect((await maps.status(true)).maps).toMatchObject([{ file: ANDORRA, newer: true }]);
    await maps.get('andorra');
    expect(maps.local()).toMatchObject([{ file: newer }]);
  });
});

describe('showing maps', () => {
  it('starts one server, again on the same port when there is a new map, and lets go of a deleted file', async () => {
    const { maps, dir } = setup();
    await maps.get('andorra');
    const first = await maps.open(ANDORRA);
    expect(first).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/viewer#maps_en_andorra_2026-06$/);
    expect(await maps.open(ANDORRA)).toBe(first);
    await maps.get('united-states-of-america');
    const second = await maps.open(USA);
    expect(new URL(second).port).toBe(new URL(first).port);
    expect(await (await fetch(first)).text()).toBe(`${ANDORRA},${USA}`);
    const starts = fs.readFileSync(path.join(dir, 'starts.log'), 'utf8').trim().split('\n');
    expect(starts).toHaveLength(2);
    expect(starts[0]).toContain(`--attachToProcess=${process.pid}`);
    expect(running()).toBe(1);
    await maps.delete(ANDORRA);
    expect(running()).toBe(0);
    await expect(maps.open(ANDORRA)).rejects.toThrow('no longer there');
    await expect(maps.delete('../../config.json')).rejects.toThrow('not a map');
    await maps.close();
  });
});

describe('the page', () => {
  it('finds, downloads, stops, continues, opens and deletes a map', async () => {
    const { engine } = setup();
    const opened: string[] = [];
    const srv = await startServer({ engine, port: 0, maps: options(), launchCtx: { spawner: (_f, args) => void opened.push(args.at(-1)!) } });
    const browser = await chromium.launch().catch(() => chromium.launch({ channel: 'msedge' }));
    try {
      const page = await browser.newPage();
      const problems: string[] = [];
      page.on('pageerror', (x) => problems.push(x.message));
      page.on('dialog', (d) => void d.accept());
      await page.goto(`${srv.url}/#/maps`);
      await page.fill('#map-find', 'Alabama');
      await pw(page.locator('.places li:visible .name')).toHaveText(['United States']);
      await page.fill('#map-find', 'nowhere');
      await pw(page.locator('#map-none')).toBeVisible();

      site.hang = true;
      await page.fill('#map-find', 'andorra');
      await page.getByRole('button', { name: 'Download: Andorra' }).click();
      await pw(page.locator('#map-progress')).toContainText('1000 B of 293 KB');
      await pw(page.locator('#map-find')).toHaveValue('andorra');
      const post = (p: string) => fetch(`${srv.url}/api/${p}`, { method: 'POST', headers: { 'x-vibekey': '1' }, body: '{}' });
      for (const p of ['map-get/andorra', 'remove/kiwix', `map-delete/${ANDORRA}.part`]) expect((await post(p)).status).toBe(409);
      await page.reload(); // a running download is found again
      await page.click('#map-stop');
      await pw(page.locator('#maps-here .size')).toHaveText('1000 B of 125 MB');
      site.hang = false;
      await page.locator('#maps-here').getByRole('button', { name: 'Continue: Andorra' }).click();
      await page.getByRole('button', { name: 'Open Andorra' }).click();
      await expect.poll(() => opened.length).toBe(1);
      expect(opened[0]).toMatch(/viewer#maps_en_andorra_2026-06$/);

      expect(running()).toBe(1);
      await page.locator('#maps-here').getByRole('button', { name: 'Delete: Andorra' }).click();
      await pw(page.locator('#maps-here')).toHaveCount(0);
      expect(running()).toBe(0);
      expect(problems).toEqual([]);
    } finally {
      await browser.close();
      await srv.close();
    }
  });
});
