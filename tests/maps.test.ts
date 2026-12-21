import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, expect as pw } from '@playwright/test';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildSearch, mergeTiles, TileMaps } from '../src/core/tiles.js';
import { parseDarwinFsType } from '../src/core/drive.js';
import { Maps, parseIndex, readName, type MapsOptions } from '../src/core/maps.js';
import { startServer } from '../src/server/server.js';
import { cleanupTmp, makeEngine, makeRoot } from './helpers/env.js';
import { MockGithub } from './helpers/mockgithub.js';
import { makeMap } from './helpers/mbtiles.js';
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
  made: 'Sun, 13 Dec 2026 04:11:29 GMT',
};
const listing = () => `<pre>${[...site.files.keys()].map((n) => `<a href="${n}">${n}</a>    2026-06-22 07:39  125M  `).join('\n')}</pre>`;
const server = http.createServer((req, res) => {
  const name = req.url!.slice(1);
  if (site.down) return void res.writeHead(503).end();
  if (!name) return void res.end(listing());
  const data = site.files.get(name.replace(/\.sha256$/, ''));
  if (!data) return void res.writeHead(404).end();
  const etag = `"${sha(data)}"`;
  if (req.method === 'HEAD') return void res.writeHead(200, { 'content-length': data.length, 'last-modified': site.made, etag }).end();
  if (name.endsWith('.sha256')) return void res.end(`${site.wrongSum ? '0'.repeat(64) : sha(data)}  ${name}\n`);
  site.asked.push(req.headers.range ?? 'all');
  const same = !req.headers['if-range'] || req.headers['if-range'] === etag;
  const from = site.ranges && same ? Number(/bytes=(\d+)-/.exec(req.headers.range ?? '')?.[1] ?? 0) : 0;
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
afterEach(() => Object.assign(site, { files: new Map(), asked: [], cut: { after: 0, times: 0 }, hang: false, ranges: true, down: false, wrongSum: false, made: 'Sun, 13 Dec 2026 04:11:29 GMT' }));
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
const options = (): MapsOptions => ({ index: site.base, states: site.base, spawnImpl: fake, retryMs: 5 });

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
      { id: 'isle-of-man', name: 'Isle of Man', group: 'country', size: 100 * 1024 ** 2 },
      { id: 'nordics', name: 'Nordics', group: 'area', version: '2026-08a', size: 9.5 * 1024 ** 3 },
      { id: 'united-states-of-america', name: 'United States', group: 'country' },
    ]);
    for (const bad of ['../maps_en_a_2026-06.zim', 'maps_en_a/b_2026-06.zim', 'maps_en_a_2026-06.zim.exe', 'maps_en__2026-06.zim']) expect(readName(bad)).toBeNull();
  });

  it('is kept for when there is no internet', async () => {
    const { maps } = setup();
    const { places } = await maps.places();
    expect(places.filter((p) => p.group === 'state')).toHaveLength(52);
    expect(places.filter((p) => p.group === 'country')).toHaveLength(2);
    site.down = true;
    expect(await maps.places()).not.toHaveProperty('error');
    const old = await maps.places(true);
    expect(old.places).toHaveLength(54);
    expect(old.error).toContain('it answered 503');
    const offline = await new Maps(setup().engine, { index: 'http://127.0.0.1:9/' }).places();
    expect(offline.error).toContain('there is no connection');
    expect(offline.places).toHaveLength(52);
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

  it('detects FAT32 (msdos) on macOS before downloading a 4 GB+ map without touching exFAT/APFS', async () => {
    const dfFat32 = 'Filesystem   512-blocks     Used Available Capacity  Mounted on\n/dev/disk4s1   20967424      128  20967296     1%    /Volumes/My USB Stick\n';
    const mountOut = [
      '/dev/disk3s1s1 on / (apfs, sealed, local, read-only, journaled)',
      '/dev/disk4s1 on /Volumes/My USB Stick (msdos, local, nodev, nosuid, noowners)',
      '/dev/disk5s1 on /Volumes/EXFAT (exfat, local, nodev, nosuid, noowners)',
    ].join('\n');
    expect(parseDarwinFsType(dfFat32, mountOut)).toBe('msdos');
    expect(parseDarwinFsType('Filesystem 512-blocks Used Available Capacity Mounted on\n/dev/disk5s1 1 1 1 1% /Volumes/EXFAT\n', mountOut)).toBe('exfat');
    expect(parseDarwinFsType('Filesystem 512-blocks Used Available Capacity Mounted on\n/dev/disk3s1s1 1 1 1 1% /\n', mountOut)).toBe('apfs');

    const root = makeRoot([kiwix()]);
    const macEngine = makeEngine(root, mock, { platform: 'darwin', arch: 'arm64' });
    await macEngine.install('kiwix');
    const big = 'maps_en_andorra_2026-06.zim';
    const FIVE_GIB = 5 * 1024 ** 3;
    let bodyPulled = false;
    const fakeFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url === site.base) return new Response(`<a href="${big}">${big}</a> 2026-06-22 07:39 5.0G`);
      if (url.endsWith('.sha256')) return new Response(`${'a'.repeat(64)}  ${big}\n`);
      return new Response(
        new ReadableStream(
          {
            pull(ctrl) {
              bodyPulled = true;
              ctrl.close();
            },
          },
          { highWaterMark: 0 },
        ),
        { status: 200, headers: { 'content-length': String(FIVE_GIB) } },
      );
    };
    const statSpy = vi.spyOn(fs, 'statfsSync').mockReturnValue({ bavail: 100 * 1024 ** 3 / 4096, bsize: 4096 } as fs.StatsFs);
    try {
      const fatMaps = new Maps(macEngine, { index: site.base, fetchImpl: fakeFetch, retryMs: 5, darwinFsType: () => 'msdos' });
      await expect(fatMaps.get('andorra')).rejects.toThrow(/FAT32/);
      expect(bodyPulled).toBe(false);
      expect(fatMaps.local('.part')).toEqual([]);

      const exfatMaps = new Maps(macEngine, { index: site.base, fetchImpl: fakeFetch, retryMs: 5, darwinFsType: () => 'exfat' });
      // Passes the FAT32 check (reaches the stream and fails on short read / checksum instead of FAT32).
      await expect(exfatMaps.get('andorra')).rejects.not.toThrow(/FAT32/);
      expect(bodyPulled).toBe(true);
    } finally {
      statSpy.mockRestore();
    }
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

const HUNTSVILLE = [-86.5861, 34.7304] as const;
const tennessee = () => makeMap([{ z: 10, layer: 'place_labels', at: [-86.5, 35.05], tags: { name: 'Ardmore', kind: 'town' } }]);
const alabama = () =>
  makeMap([
    { z: 10, layer: 'place_labels', at: HUNTSVILLE, tags: { name: 'Huntsville', kind: 'city', population: 215000 } },
    { z: 10, layer: 'place_labels', at: [-86.5, 35.05], tags: { name: 'Ardmore', kind: 'town' } },
    { z: 14, layer: 'street_labels', at: [-86.6, 34.74], tags: { name: 'Holmes Avenue Northwest', kind: 'primary' } },
    { z: 14, layer: 'street_labels', at: [-86.587, 34.731], tags: { name: 'Holmes Avenue Northwest', kind: 'primary' } },
    { z: 14, layer: 'street_labels', at: [-86.59, 34.72], tags: { name: 'Governors House Road', kind: 'primary' } },
    { z: 14, layer: 'pois', at: [-86.59, 34.72], tags: { name: 'Café <b>Lumière</b>', amenity: 'fast_food' } },
  ]);

describe('maps of US states', () => {
  const at = 'alabama/alabama-shortbread-1.0.mbtiles';
  const file = 'us-alabama_2026-12-13-0411.mbtiles';

  it('are downloaded without Kiwix, continued only while the file is the same, and searched', async () => {
    const { engine, maps } = setup();
    site.files.set(at, alabama());
    site.cut = { after: 5000, times: 1 };
    expect(await maps.get('us-alabama')).toMatchObject({ file, name: 'Alabama' });
    expect(site.asked).toHaveLength(2);
    expect(engine.getInstalled('kiwix')).toBeFalsy();
    expect(maps.states()).toMatchObject([{ file, name: 'Alabama' }]);
    const names = (q: string) => maps.search(q).found.map((f) => `${f.name}, ${f.kind}, ${f.near}, ${f.state}`);
    expect(names('hunts')).toEqual(['Huntsville, city, , Alabama']);
    expect(names('huntsville school')).toEqual([]);
    expect(names('2100 holmes ave nw')).toEqual(['Holmes Avenue Northwest, street, Huntsville, Alabama']);
    expect(maps.search('holmes').found[0]!.lon).toBeCloseTo(-86.587, 3);
    expect(names('governors house rd')).toHaveLength(1);
    expect(names('cafe lumiere huntsville')).toEqual(['Café <b>Lumière</b>, fast food, Huntsville, Alabama']);
    for (const odd of ['"', '*', 'a" OR "b', 'near:x', ' ']) expect(maps.search(odd).found).toEqual([]);
    expect(await maps.open(file)).toBe(`/map.html?map=${file}`);

    // A newer edition takes the place of this one, also while this one is shown.
    site.made = 'Mon, 14 Dec 2026 04:11:29 GMT';
    await maps.get('us-alabama');
    expect(maps.states()).toMatchObject([{ file: 'us-alabama_2026-12-14-0411.mbtiles' }]);
    expect(fs.readdirSync(path.join(engine.paths.data, 'maps'))).toHaveLength(2);
    await maps.delete('us-alabama_2026-12-14-0411.mbtiles');
    expect(fs.readdirSync(path.join(engine.paths.data, 'maps'))).toEqual([]);
    await maps.close();
  });

  it('say so when the file is damaged, and make a missing search list when it is needed', async () => {
    const { maps } = setup();
    site.files.set(at, Buffer.concat([alabama(), Buffer.from('x')]));
    await expect(maps.get('us-alabama')).rejects.toThrow('arrived damaged');
    site.files.set(at, alabama());
    await maps.get('us-alabama');
    maps.states();
    fs.rmSync(`${maps.pathOf(file)}.search`);
    expect(maps.search('huntsville')).toMatchObject({ found: [], preparing: true });
    await expect.poll(() => maps.search('huntsville').found.length).toBe(1);
    await maps.close();
  });

  it('are joined where they meet', async () => {
    const { engine } = setup();
    const files = [alabama(), tennessee()].map((data, i) => {
      const f = path.join(engine.paths.data, `${i}.mbtiles`);
      fs.writeFileSync(f, data);
      return f;
    });
    const tiles = new TileMaps();
    expect(tiles.use(files)).toHaveLength(2);
    for (const f of files) await buildSearch(f);
    const [x, y] = [265, 405];
    const joined = tiles.tile(10, x, y)!;
    // Read back by writing it into a map of its own.
    const both = path.join(engine.paths.data, 'both.mbtiles');
    fs.writeFileSync(both, makeMap([], [{ z: 10, x, y, data: joined }]));
    await buildSearch(both);
    const one = new TileMaps();
    one.use([both]);
    expect(one.search('ardmore').found).toMatchObject([{ name: 'Ardmore', kind: 'town' }]);
    expect(tiles.search('ardmore').found).toHaveLength(1);
    expect(tiles.tile(3, 0, 0)).toBeNull();
    expect(() => mergeTiles([Buffer.from([0x1a, 0xff, 0x01])])).toThrow('damaged');
    await Promise.all([tiles.close(), one.close()]);
  });

  it('are shown on a page of their own', async () => {
    const { engine } = setup();
    site.files.set(at, alabama());
    const srv = await startServer({ engine, port: 0, maps: options(), launchCtx: { spawner: () => undefined } });
    const browser = await chromium.launch().catch(() => chromium.launch({ channel: 'msedge' }));
    try {
      const page = await browser.newPage();
      const problems: string[] = [];
      page.on('pageerror', (x) => problems.push(x.message));
      page.on('request', (r) => !/^(blob:|data:|http:\/\/127\.0\.0\.1)/.test(r.url()) && problems.push(r.url()));
      page.on('response', (r) => r.status() >= 400 && problems.push(`${r.status()} ${r.url()}`));
      await page.goto(`${srv.url}/#/maps`);
      await page.fill('#map-find', 'alabama');
      await page.getByRole('button', { name: 'Download: Alabama' }).click();
      const opening = page.waitForResponse((r) => r.url().includes('map-open'));
      await page.getByRole('button', { name: 'Open Alabama' }).click();
      const { url } = (await (await opening).json()) as { url: string };
      expect(url).toBe(`${srv.url}/map.html?map=${file}`);
      await page.goto(url);
      await pw(page).toHaveTitle('Alabama · VibeKey');
      await page.fill('#query', 'lumiere');
      await pw(page.locator('#found button')).toHaveText('Café <b>Lumière</b>Fast food near Huntsville, Alabama');
      await page.keyboard.press('Enter');
      await pw(page.locator('#found')).toBeHidden();
      await pw(page.locator('.maplibregl-marker')).toBeVisible();
      await page.fill('#query', 'zzz');
      await pw(page.locator('#note')).toHaveText('Nothing with this name is on the map.');
      expect(problems).toEqual([]);
      expect((await fetch(`${srv.url}/api/map-tile/10/265/x`)).status).toBe(400);
      expect((await fetch(`${srv.url}/api/map-tile/10/0/0`)).status).toBe(204);
    } finally {
      await browser.close();
      await srv.close();
    }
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
      await page.fill('#map-find', 'alaska');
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
