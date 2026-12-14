import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { gunzipSync, gzipSync } from 'node:zlib';

// Maps kept as one SQLite file of vector tiles (.mbtiles, Shortbread layers): hands out tiles, joins those of maps
// that meet, and builds the list of towns, streets and places that can be searched.

// ───────────── vector tiles: just enough of the format ─────────────

type Field = [number: number, value: number | Buffer];

function* fields(b: Buffer): Generator<Field> {
  let at = 0;
  const varint = (): number => {
    let n = 0;
    for (let mul = 1; ; mul *= 128) {
      const byte = b[at++];
      if (byte === undefined) throw new Error('This tile is damaged.');
      n += (byte & 127) * mul;
      if (byte < 128) return n;
    }
  };
  while (at < b.length) {
    const tag = varint();
    const type = tag & 7;
    if (type === 0) yield [tag >>> 3, varint()];
    else {
      const length = type === 2 ? varint() : type === 5 ? 4 : type === 1 ? 8 : NaN;
      if (!(at + length <= b.length)) throw new Error('This tile is damaged.');
      yield [tag >>> 3, b.subarray(at, (at += length))];
    }
  }
}

function numbers(b: Buffer): number[] {
  const out: number[] = [];
  let n = 0;
  let mul = 1;
  for (const byte of b) {
    n += (byte & 127) * mul;
    if (byte < 128) {
      out.push(n);
      n = 0;
      mul = 1;
    } else mul *= 128;
  }
  return out;
}

const varints = (list: number[]): Buffer => {
  const out: number[] = [];
  for (let n of list) {
    for (; n > 127; n = Math.floor(n / 128)) out.push((n % 128) | 128);
    out.push(n);
  }
  return Buffer.from(out);
};
const bytes = (field: number, b: Buffer): Buffer => Buffer.concat([varints([field * 8 + 2, b.length]), b]);

interface Layer {
  name: string;
  extent: number;
  version: number;
  keys: string[];
  values: Buffer[];
  features: Buffer[];
}

function readLayers(tile: Buffer): Layer[] {
  const out: Layer[] = [];
  for (const [f, body] of fields(tile)) {
    if (f !== 3) continue;
    const l: Layer = { name: '', extent: 4096, version: 2, keys: [], values: [], features: [] };
    for (const [n, v] of fields(body as Buffer)) {
      if (n === 1) l.name = (v as Buffer).toString('utf8');
      else if (n === 2) l.features.push(v as Buffer);
      else if (n === 3) l.keys.push((v as Buffer).toString('utf8'));
      else if (n === 4) l.values.push(v as Buffer);
      else if (n === 5) l.extent = v as number;
      else if (n === 15) l.version = v as number;
    }
    out.push(l);
  }
  return out;
}

/** One tile with everything in `tiles`. A reader takes only one layer of each name, so those are joined. */
export function mergeTiles(tiles: Buffer[]): Buffer {
  const layers = new Map<string, Layer>();
  for (const l of tiles.flatMap(readLayers)) {
    const first = layers.get(l.name);
    if (!first) layers.set(l.name, l);
    else if (first.extent === l.extent) {
      for (const feature of l.features) {
        const parts: Buffer[] = [];
        for (const [n, v] of fields(feature)) {
          if (typeof v === 'number') parts.push(varints([n * 8, v]));
          else parts.push(bytes(n, n === 2 ? varints(numbers(v).map((t, i) => t + (i % 2 ? first.values : first.keys).length)) : v));
        }
        first.features.push(Buffer.concat(parts));
      }
      first.keys.push(...l.keys);
      first.values.push(...l.values);
    }
  }
  return Buffer.concat(
    [...layers.values()].map((l) =>
      bytes(
        3,
        Buffer.concat([
          varints([15 * 8, l.version]),
          bytes(1, Buffer.from(l.name)),
          ...l.features.map((b) => bytes(2, b)),
          ...l.keys.map((k) => bytes(3, Buffer.from(k))),
          ...l.values.map((b) => bytes(4, b)),
          varints([5 * 8, l.extent]),
        ]),
      ),
    ),
  );
}

interface Thing {
  /** Text only; nothing here needs the numbers but a place's size. */
  about: Record<string, string>;
  population: number;
  lon: number;
  lat: number;
}

/** The named things of one layer that begin in this tile, with the point where they begin. */
function* named(l: Layer, z: number, x: number, y: number): Generator<Thing> {
  for (const feature of l.features) {
    let tags: number[] = [];
    let start: number[] = [];
    for (const [n, v] of fields(feature)) {
      if (n === 2) tags = numbers(v as Buffer);
      else if (n === 4) start = numbers((v as Buffer).subarray(0, 24)).slice(1, 3);
    }
    const [px, py] = start.map((n) => (n % 2 ? -(n + 1) / 2 : n / 2));
    // Beyond the edge is the same thing as in the next tile.
    if (px === undefined || py === undefined || px < 0 || py < 0 || px >= l.extent || py >= l.extent) continue;
    const thing: Thing = { about: {}, population: 0, lon: ((x + px / l.extent) / 2 ** z) * 360 - 180, lat: (Math.atan(Math.sinh(Math.PI * (1 - (2 * (y + py / l.extent)) / 2 ** z))) * 180) / Math.PI };
    for (let i = 0; i + 1 < tags.length; i += 2) {
      const key = l.keys[tags[i]!];
      const value = l.values[tags[i + 1]!];
      if (!key || !value) continue;
      for (const [n, v] of fields(value)) {
        if (n === 1) thing.about[key] = (v as Buffer).toString('utf8');
        else if (key === 'population') thing.population = typeof v === 'number' ? v : v.length === 4 ? v.readFloatLE() : v.readDoubleLE();
      }
    }
    if (thing.about.name || thing.about.name_en) yield thing;
  }
}

// ───────────── the search list ─────────────

/** How far a settlement reaches when something is said to be near it, and how early it is listed. */
const TOWNS: Record<string, [reach: number, weight: number]> = {
  capital: [4, 9],
  state_capital: [4, 9],
  city: [4, 8],
  town: [2, 7],
  village: [1.3, 6],
  hamlet: [0.6, 5],
  suburb: [0, 4],
  quarter: [0, 4],
  neighbourhood: [0, 3],
  locality: [0, 3],
  island: [0, 3],
};
const POI = ['amenity', 'shop', 'tourism', 'leisure', 'historic', 'office', 'man_made', 'emergency', 'highway'];
export const SEARCH = '.search';
const CELL = 0.1;
const cell = (n: number): number => Math.floor(n / CELL);

export interface Found {
  name: string;
  /** 'city', 'street', 'school'… */
  kind: string;
  near: string;
  lon: number;
  lat: number;
}

const pause = (): Promise<void> => new Promise((r) => setImmediate(r));

/** Writes `<map>.search`: towns, streets and named places. Takes seconds to a minute, without holding up anything else. */
export async function buildSearch(file: string, opts: { signal?: AbortSignal; onProgress?: (done: number, total: number) => void } = {}): Promise<void> {
  const target = file + SEARCH;
  const tmp = `${target}.tmp`;
  fs.rmSync(tmp, { force: true });
  const map = new DatabaseSync(file, { readOnly: true });
  const out = new DatabaseSync(tmp);
  try {
    out.exec('pragma journal_mode=off; pragma synchronous=off; begin');
    out.exec("create virtual table find using fts5(name, near, kind unindexed, weight unindexed, lon unindexed, lat unindexed, tokenize='unicode61 remove_diacritics 2', prefix='2 3')");
    const insert = out.prepare('insert into find values (?, ?, ?, ?, ?, ?)');
    const add = (name: string, near: string, kind: string, weight: number, t: Thing): void => void insert.run(name, near, kind, weight, Number(t.lon.toFixed(5)), Number(t.lat.toFixed(5)));
    const count = (z: number): number => map.prepare('select count(*) n from tiles where zoom_level = ?').get(z)!.n as number;
    const total = count(10) + count(14);
    let done = 0;
    const each = async (z: number, layers: string[], use: (t: Thing, layer: string) => void): Promise<void> => {
      for (const r of map.prepare('select tile_column x, tile_row y, tile_data d from tiles where zoom_level = ?').iterate(z)) {
        for (const l of readLayers(unzip(Buffer.from(r.d as Uint8Array)))) if (layers.includes(l.name)) for (const t of named(l, z, r.x as number, 2 ** z - 1 - (r.y as number))) use(t, l.name);
        if (++done % 50) continue;
        opts.onProgress?.(done, total);
        await pause();
        if (opts.signal?.aborted) throw new Error('Stopped.');
      }
    };

    const seen = new Set<string>();
    const fresh = (key: string): boolean => !seen.has(key) && !!seen.add(key);
    const towns = new Map<string, { name: string; lon: number; lat: number; reach: number }[]>();
    await each(10, ['place_labels'], (t) => {
      const [reach, weight] = TOWNS[t.about.kind ?? ''] ?? [0, 2];
      const name = t.about.name_en || t.about.name!;
      if (!fresh(`${name}\n${t.lon.toFixed(1)}\n${t.lat.toFixed(1)}`)) return;
      if (reach) {
        const key = `${cell(t.lon)},${cell(t.lat)}`;
        towns.set(key, [...(towns.get(key) ?? []), { name, lon: t.lon, lat: t.lat, reach }]);
      }
      add(name, '', (t.about.kind ?? 'place').replace(/^(state_)?capital$/, 'city').replaceAll('_', ' '), weight + Math.min(0.9, Math.log10(1 + t.population) / 10), t);
    });
    const nearest = ({ lon, lat }: Thing): [town: string, distance: number] => {
      let best = '';
      let score = Infinity;
      const squeeze = Math.cos((lat * Math.PI) / 180);
      for (let x = cell(lon) - 3; x <= cell(lon) + 3; x++) {
        for (let y = cell(lat) - 3; y <= cell(lat) + 3; y++) {
          for (const t of towns.get(`${x},${y}`) ?? []) {
            const d = Math.hypot((t.lon - lon) * squeeze, t.lat - lat) / t.reach;
            if (d < score) [best, score] = [t.name, d];
          }
        }
      }
      return [best, score];
    };
    seen.clear();
    // A street is in many tiles; people mean the part closest to the middle of town.
    const streets = new Map<string, { name: string; near: string; score: number; t: Thing }>();
    await each(14, ['street_labels', 'pois'], (t, layer) => {
      const name = t.about.name_en || t.about.name!;
      const [near, score] = nearest(t);
      if (layer === 'street_labels') {
        const key = `${name}\n${near}`;
        if (score < (streets.get(key)?.score ?? Infinity) || !streets.has(key)) streets.set(key, { name, near, score, t });
      } else if (fresh(`${name}\n${t.lon.toFixed(2)}\n${t.lat.toFixed(2)}`)) {
        const kind = POI.map((k) => t.about[k]).find(Boolean) ?? 'place';
        add(name, near, kind.replaceAll('_', ' '), 2, t);
      }
    });
    for (const { name, near, t } of streets.values()) add(name, near, 'street', 1, t);
    out.exec("commit; insert into find(find) values ('optimize')");
    out.close();
    fs.renameSync(tmp, target);
  } finally {
    map.close();
    if (out.isOpen) out.close();
    fs.rmSync(tmp, { force: true });
  }
}

/** How people write what the map spells out. Beginnings of words ("ave", "st", "n") already match. */
const SHORT: Record<string, string> = { rd: 'road', blvd: 'boulevard', hwy: 'highway', ln: 'lane', ct: 'court', pkwy: 'parkway', mt: 'mount', ft: 'fort', rte: 'route', trl: 'trail', plz: 'plaza', expy: 'expressway', ne: 'northeast', nw: 'northwest', se: 'southeast', sw: 'southwest' };

function searchIn(db: DatabaseSync, text: string): (Found & { weight: number })[] {
  const words = text.toLowerCase().match(/[\p{L}\p{N}]+/gu)?.slice(0, 12) ?? [];
  const run = (list: string[]): (Found & { weight: number })[] => {
    if (!list.length) return [];
    const terms = list.map((w) => (SHORT[w] ? `("${w}"* OR "${SHORT[w]}")` : `"${w}"*`));
    // The town may be among the words, but something has to be called this.
    const match = `name : (${terms.join(' OR ')}) AND ${terms.join(' AND ')}`;
    return db
      .prepare('select name, near, kind, lon, lat, weight + 20 * (lower(name) = ?) + 10 * (lower(name) like ?) weight from find where find match ? order by weight desc, length(name), rank limit 12')
      .all(list.join(' '), `${list[0]}%`, match) as unknown as (Found & { weight: number })[];
  };
  const found = run(words);
  // "2100 4th Avenue South": house numbers are on the map but belong to no street there.
  return found.length || !/^\d+$/.test(words[0] ?? '') ? found : run(words.slice(1));
}

// ───────────── the maps in a folder ─────────────

const unzip = (b: Buffer): Buffer => (b[0] === 0x1f && b[1] === 0x8b ? gunzipSync(b) : b);

/** Complete, as far as the file itself tells: SQLite notes how many pages it has. */
export function looksWhole(file: string): boolean {
  const head = Buffer.alloc(32);
  const fd = fs.openSync(file, 'r');
  try {
    fs.readSync(fd, head, 0, 32, 0);
  } finally {
    fs.closeSync(fd);
  }
  const page = head.readUInt16BE(16) === 1 ? 65536 : head.readUInt16BE(16);
  return head.toString('latin1', 0, 15) === 'SQLite format 3' && page * head.readUInt32BE(28) === fs.statSync(file).size;
}

interface Open {
  db: DatabaseSync;
  bounds: number[];
  search?: DatabaseSync;
}

export class TileMaps {
  private readonly opened = new Map<string, Open>();
  private readonly building = new Map<string, { done: Promise<void>; stop: AbortController }>();

  /** Use these files from now on. Those that cannot be read are left out. */
  use(files: string[]): { file: string; bounds: number[] }[] {
    for (const file of this.opened.keys()) if (!files.includes(file)) this.forget(file);
    for (const file of files) {
      if (this.opened.has(file)) continue;
      let db: DatabaseSync | undefined;
      try {
        db = new DatabaseSync(file, { readOnly: true });
        const bounds = String(db.prepare("select value from metadata where name = 'bounds'").get()?.value ?? '').split(',').map(Number);
        if (bounds.length !== 4 || !bounds.every(Number.isFinite)) throw new Error('no bounds');
        this.opened.set(file, { db, bounds });
      } catch {
        db?.close();
      }
    }
    return [...this.opened].map(([file, { bounds }]) => ({ file, bounds }));
  }

  /** The tile as it is sent, compressed, or null when no map has it. */
  tile(z: number, x: number, y: number): Buffer | null {
    const found: Buffer[] = [];
    for (const { db } of this.opened.values()) {
      const r = db.prepare('select tile_data d from tiles where zoom_level = ? and tile_column = ? and tile_row = ?').get(z, x, 2 ** z - 1 - y);
      const tile = r && Buffer.from(r.d as Uint8Array);
      if (tile && !found.some((f) => f.equals(tile))) found.push(tile); // far out, all have the same
    }
    if (found.length < 2) return found[0] ?? null;
    return gzipSync(mergeTiles(found.map(unzip)), { level: 1 });
  }

  /** Make a map searchable, once. */
  prepare(file: string, opts: { signal?: AbortSignal; onProgress?: (done: number, total: number) => void } = {}): Promise<void> {
    if (fs.existsSync(file + SEARCH)) return Promise.resolve();
    const running = this.building.get(file);
    if (running) return running.done;
    const stop = new AbortController();
    const signal = opts.signal ? AbortSignal.any([opts.signal, stop.signal]) : stop.signal;
    const done = buildSearch(file, { ...opts, signal }).finally(() => this.building.delete(file));
    this.building.set(file, { done, stop });
    return done;
  }

  /** Best first. `preparing`: some maps cannot be searched yet. */
  search(text: string): { found: (Found & { file: string })[]; preparing: boolean } {
    const found: (Found & { file: string; weight: number })[] = [];
    let preparing = false;
    for (const [file, map] of this.opened) {
      if (!map.search) {
        if (fs.existsSync(file + SEARCH)) map.search = new DatabaseSync(file + SEARCH, { readOnly: true });
        else {
          preparing = true;
          void this.prepare(file).catch(() => undefined);
          continue;
        }
      }
      for (const f of searchIn(map.search, text)) found.push({ ...f, file });
    }
    found.sort((a, b) => b.weight - a.weight);
    // Maps overlap a little at their borders.
    const seen = new Set<string>();
    const once = found.filter((f) => {
      const key = `${f.name}\n${f.kind}\n${f.lon.toFixed(2)}\n${f.lat.toFixed(2)}`;
      return !seen.has(key) && seen.add(key);
    });
    return { found: once.slice(0, 12).map(({ weight: _weight, ...f }) => f), preparing };
  }

  /** Let go of a file, so that it can be deleted. */
  async release(file: string): Promise<void> {
    const b = this.building.get(file);
    b?.stop.abort();
    await b?.done.catch(() => undefined);
    this.forget(file);
  }

  async close(): Promise<void> {
    await Promise.all([...new Set([...this.opened.keys(), ...this.building.keys()])].map((f) => this.release(f)));
  }

  private forget(file: string): void {
    const map = this.opened.get(file);
    map?.db.close();
    map?.search?.close();
    this.opened.delete(file);
  }
}

