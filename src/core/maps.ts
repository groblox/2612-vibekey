import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { findByGlob, type Engine, type ProgressFn } from './engine.js';
import { discard, isAppleDouble } from './paths.js';
import { ended, freePort } from './proc.js';
import { looksWhole, SEARCH, TileMaps, type Found } from './tiles.js';

// Offline maps, from two places. Countries and larger areas are Kiwix's: they go into Data/kiwix/ and Kiwix's own
// server shows them. US states are Geofabrik's: they go into Data/maps/ and ui/map.html shows them, all in one map.
// Downloads survive a broken connection. Wikipedia and other .zim files are left to Kiwix's own entry.

export const KIWIX = 'kiwix';
const INDEX = 'https://download.kiwix.org/zim/maps/';
const STATES_AT = 'https://download.geofabrik.de/north-america/us/';
const STATE_FILE = /^(us-[a-z]+(?:-[a-z]+)*)_(\d{4}-\d{2}-\d{2}-\d{4})\.mbtiles$/;
/** Geofabrik makes new files every day, which nobody needs every day. */
const OLD_MS = 120 * 24 * 3600_000;
const FILE = /^maps_en_([a-z0-9]+(?:-[a-z0-9]+)*)_(\d{4}-\d{2}[a-z]?)\.zim$/;
const PART = '.part';
/** The list changes a few times a year. */
const FRESH_MS = 12 * 3600_000;
const GIB = 1024 ** 3;

/** A map that can be downloaded. */
export interface Place {
  id: string;
  name: string;
  group: 'state' | 'area' | 'country';
  /** Other words people look for it by. */
  find: string;
  /** Empty for states: their file is named once it is known from when it is. */
  file: string;
  version: string;
  /** Roughly, until the download starts. */
  size: number;
}

/** A map on this drive, or the part of one that has arrived. */
export interface LocalMap {
  file: string;
  id: string;
  name: string;
  version: string;
  size: number;
  /** A newer file for this place is listed and not here yet; for a state, this one is a few months old. */
  newer?: boolean;
}

export interface MapsStatus {
  /** Absent when this system has no Kiwix. */
  available: boolean;
  places: Place[];
  maps: LocalMap[];
  parts: LocalMap[];
  freeBytes: number;
  /** Why the list could not be fetched; `places` may then be an older copy. */
  error?: string;
}

export interface MapsOptions {
  /** Where the list and the files are. */
  index?: string;
  states?: string;
  fetchImpl?: typeof fetch;
  /** How Kiwix's server is started; replaced in tests. */
  spawnImpl?: typeof spawn;
  /** How macOS mount type is checked before a 4 GB+ map download; replaced in tests. */
  darwinFsType?: (dir: string) => string | null;
  stallMs?: number;
  /** Wait before trying again after a broken connection; doubles every time. */
  retryMs?: number;
}

const AREAS = new Set(['all', 'africa', 'andes', 'asia', 'australia-oceania', 'balkans', 'central-america', 'east-africa', 'europe', 'nordics', 'north-america', 'south-america', 'southeast-asia', 'southern-africa']);

const NAMES: Record<string, string> = {
  all: 'Whole world',
  'australia-oceania': 'Australia and Oceania',
  'bosnia-herzegovina': 'Bosnia and Herzegovina',
  comores: 'Comoros',
  'congo-democratic-republic-kinshasa': 'Congo, Democratic Republic (Kinshasa)',
  'congo-republic-brazzaville': 'Congo, Republic (Brazzaville)',
  'gcc-states': 'Gulf states',
  'guinea-bissau': 'Guinea-Bissau',
  'ile-de-clipperton': 'Clipperton Island',
  'indonesia-with-east-timor': 'Indonesia and East Timor',
  macedonia: 'North Macedonia',
  'malaysia-singapore-and-brunei': 'Malaysia, Singapore and Brunei',
  'myanmar-burma': 'Myanmar (Burma)',
  swaziland: 'Eswatini',
  'united-states-of-america': 'United States',
  'wallis-et-futuna': 'Wallis and Futuna',
};

const FIND: Record<string, string> = {
  all: 'planet earth global',
  'cape-verde': 'cabo verde',
  'czech-republic': 'czechia',
  'east-timor': 'timor-leste',
  'gcc-states': 'bahrain kuwait oman qatar saudi arabia united arab emirates uae dubai abu dhabi',
  'haiti-and-dominican-republic': 'hispaniola',
  'israel-and-palestine': 'gaza west bank jerusalem',
  'ivory-coast': "cote d'ivoire",
  macedonia: 'macedonia',
  netherlands: 'holland',
  nordics: 'scandinavia denmark finland iceland norway sweden',
  'south-atlantic': 'falkland islands saint helena',
  swaziland: 'swaziland',
  turkey: 'türkiye turkiye',
  'united-kingdom': 'uk great britain england scotland wales northern ireland london',
  'united-states-of-america': 'usa us america alaska',
};

/** Megabytes in December 2026, so that the list needs no internet. Alaska is missing on purpose: see docs/ARCHITECTURE.md. */
const STATES: Record<string, number> = {
  alabama: 264, arizona: 250, arkansas: 135, california: 815, colorado: 284, connecticut: 109, delaware: 33, 'district-of-columbia': 19,
  florida: 639, georgia: 390, hawaii: 168, idaho: 207, illinois: 349, indiana: 238, iowa: 185, kansas: 142, kentucky: 234, louisiana: 164,
  maine: 148, maryland: 268, massachusetts: 294, michigan: 643, minnesota: 422, mississippi: 129, missouri: 316, montana: 182, nebraska: 127,
  nevada: 198, 'new-hampshire': 100, 'new-jersey': 224, 'new-mexico': 151, 'new-york': 809, 'north-carolina': 502, 'north-dakota': 114, ohio: 364,
  oklahoma: 184, oregon: 260, pennsylvania: 345, 'puerto-rico': 40, 'rhode-island': 44, 'south-carolina': 212, 'south-dakota': 81, tennessee: 208,
  texas: 822, 'us-virgin-islands': 4, utah: 140, vermont: 75, virginia: 543, washington: 338, 'west-virginia': 306, wisconsin: 343, wyoming: 121,
};
const stateName = (id: string): string => (id === 'us-georgia' ? 'Georgia (US)' : id === 'us-us-virgin-islands' ? 'US Virgin Islands' : placeName(id.slice(3)));

/** The states, as they can always be listed. */
const states = (): Place[] => Object.entries(STATES).map(([s, mb]) => ({ id: `us-${s}`, name: stateName(`us-${s}`), group: 'state', find: s === 'district-of-columbia' ? 'washington dc' : '', file: '', version: '', size: mb * 1024 ** 2 }));

const placeName = (id: string): string =>
  NAMES[id] ??
  id
    .split('-')
    .map((w) => (/^(and|of|the|de)$/.test(w) ? w : w[0]!.toUpperCase() + w.slice(1)))
    .join(' ');

/** What a file name says, or null when it is not one of these maps. */
export function readName(file: string): { id: string; name: string; version: string } | null {
  const state = STATE_FILE.exec(file);
  if (state) return { id: state[1]!, name: stateName(state[1]!), version: state[2]! };
  const m = FILE.exec(file);
  return m ? { id: m[1]!, name: placeName(m[1]!), version: m[2]! } : null;
}

/** Reads the web server's folder listing: the newest file of every place, by name. */
export function parseIndex(html: string): Place[] {
  const newest = new Map<string, Place>();
  for (const m of html.matchAll(/href="([^"]+)"[^>]*>[^<]*<\/a>\s+\d{4}-\d{2}-\d{2} \d{2}:\d{2}\s+([\d.]+)([KMGT]?)/g)) {
    const known = readName(m[1]!);
    if (!known || (newest.get(known.id)?.version ?? '') >= known.version) continue;
    const size = Math.round(Number(m[2]) * 1024 ** ' KMGT'.indexOf(m[3] || ' '));
    newest.set(known.id, { ...known, group: AREAS.has(known.id) ? 'area' : 'country', find: FIND[known.id] ?? '', file: m[1]!, size });
  }
  return [...newest.values()].sort((a, b) => a.name.localeCompare(b.name, 'en'));
}

const isState = (file: string): boolean => file.startsWith('us-');

/** Trying again cannot help. */
class Final extends Error {}

const diskError = (e: unknown): boolean => typeof (e as NodeJS.ErrnoException).code === 'string' && /^(write|open|ftruncate)$/.test((e as NodeJS.ErrnoException).syscall ?? '');
const sizeOf = (file: string): number => fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0;
const gb = (n: number): string => (n < GIB ? `${Math.ceil(n / 1024 ** 2)} MB` : `${(n / GIB).toFixed(1)} GB`);

interface Source {
  file: string;
  url: URL;
  size: number;
  /** What marks this very edition of the file, where the server replaces it now and then. */
  same?: string;
}

interface Running {
  child: ChildProcess;
  port: number;
  files: string[];
}

export class Maps {
  private readonly dir: string;
  private readonly stateDir: string;
  private readonly tiles = new TileMaps();
  private readonly index: string;
  private readonly cacheFile: string;
  private readonly fetchImpl: typeof fetch;
  private running: Running | null = null;
  /** Starting and stopping the server, one after the other. */
  private turn: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly engine: Engine,
    private readonly opts: MapsOptions = {},
  ) {
    this.dir = path.join(engine.paths.data, KIWIX);
    this.stateDir = path.join(engine.paths.data, 'maps');
    this.cacheFile = path.join(engine.paths.cache, 'maps.json');
    this.index = opts.index ?? INDEX;
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  /** Where a map, or the part of one, is kept. */
  pathOf(file: string): string {
    return path.join(isState(file) ? this.stateDir : this.dir, file);
  }

  // ───────────── what there is ─────────────

  private cached(): { at: number; places: Place[] } {
    try {
      const c = JSON.parse(fs.readFileSync(this.cacheFile, 'utf8')) as { at: number; index: string; html: string };
      return { at: c.index === this.index ? c.at : 0, places: parseIndex(c.html) };
    } catch {
      return { at: 0, places: [] };
    }
  }

  /** Everything that can be downloaded, states first. */
  async places(fresh = false): Promise<{ places: Place[]; error?: string }> {
    const { places, error } = await this.countries(fresh);
    return { places: [...states(), ...places], ...(error ? { error } : {}) };
  }

  /** Kiwix's places: from the internet, or the last list seen together with what went wrong. */
  private async countries(fresh: boolean): Promise<{ places: Place[]; error?: string }> {
    const known = this.cached();
    if (!fresh && known.places.length && Date.now() - known.at < FRESH_MS) return { places: known.places };
    try {
      const res = await this.fetchImpl(this.index, { signal: AbortSignal.timeout(20_000) });
      if (!res.ok) throw new Final(`it answered ${res.status}`);
      const html = await res.text();
      const places = parseIndex(html);
      if (!places.length) throw new Final('its list has changed and VibeKey cannot read it');
      fs.mkdirSync(path.dirname(this.cacheFile), { recursive: true });
      fs.writeFileSync(this.cacheFile, JSON.stringify({ at: Date.now(), index: this.index, html }));
      return { places };
    } catch (e) {
      const why = e instanceof Final ? e.message : 'there is no connection to it';
      return { places: known.places, error: `The list of maps could not be fetched from Kiwix: ${why}.` };
    }
  }

  /** Maps in the folder, whoever put them there. */
  local(suffix: '' | typeof PART = ''): LocalMap[] {
    const names = [this.dir, this.stateDir].flatMap((dir) => {
      try {
        return fs.readdirSync(dir);
      } catch {
        return []; // nothing downloaded yet
      }
    });
    return names
      .filter((n) => !isAppleDouble(n) && (n.endsWith(`.zim${suffix}`) || n.endsWith(`.mbtiles${suffix}`)))
      .map((n) => ({ file: n, known: readName(n.slice(0, n.length - suffix.length)) }))
      .flatMap(({ file, known }) => (known ? [{ file, ...known, size: sizeOf(this.pathOf(file)) }] : []))
      .sort((a, b) => a.name.localeCompare(b.name, 'en') || b.version.localeCompare(a.version));
  }

  async status(fresh = false): Promise<MapsStatus> {
    const { places, error } = await this.places(fresh);
    const all = this.local();
    const here = new Set(all.map((m) => m.file));
    const maps = all.map((m) => {
      const listed = places.find((p) => p.id === m.id);
      return { ...m, newer: isState(m.file) ? Date.now() - Date.parse(m.version.slice(0, 10)) > OLD_MS && all.find((x) => x.id === m.id) === m : !!listed && listed.version > m.version && !here.has(listed.file) };
    });
    const disk = fs.statfsSync(this.engine.paths.data);
    return { available: this.engine.listApps().some((a) => a.manifest.id === KIWIX), places, maps, parts: this.local(PART), freeBytes: disk.bavail * disk.bsize, ...(error ? { error } : {}) };
  }

  // ───────────── getting one ─────────────

  /** Download the newest map of a place, going on where an earlier try stopped, and install Kiwix if it is missing. */
  async get(id: string, opts: { signal?: AbortSignal; onProgress?: ProgressFn } = {}): Promise<LocalMap> {
    const signal = opts.signal ?? new AbortController().signal;
    const report = opts.onProgress ?? (() => undefined);
    let file: string;
    try {
      file = STATES[id.slice(3)] && id.startsWith('us-') ? await this.getState(id, signal, report) : await this.getCountry(id, signal, report);
    } catch (e) {
      throw signal.aborted ? new Error('Stopped.') : e;
    }
    // Only now is the older edition no longer needed.
    const got = this.local().find((m) => m.file === file)!;
    for (const old of this.local()) if (old.id === id && old.version < got.version) await this.delete(old.file).catch(() => undefined);
    return got;
  }

  private async getCountry(id: string, signal: AbortSignal, report: ProgressFn): Promise<string> {
    const { places, error } = await this.countries(false);
    const place = places.find((p) => p.id === id);
    if (!place) throw new Error(error ?? `There is no map called "${id}".`);
    if (!this.engine.getInstalled(KIWIX)) await this.engine.install(KIWIX, (p) => report({ phase: 'setup', message: `Installing Kiwix${p.message ? `: ${p.message}` : ''}` }));
    if (fs.existsSync(this.pathOf(place.file))) return place.file;
    const sum = await this.checksum(place.file, signal);
    await this.download({ file: place.file, url: new URL(place.file, this.index), size: place.size }, signal, report, async (part) => (await this.hash(part, signal, report)) === sum);
    return place.file;
  }

  private async getState(id: string, signal: AbortSignal, report: ProgressFn): Promise<string> {
    const name = id.slice(3);
    const url = new URL(`${name}/${name}-shortbread-1.0.mbtiles`, this.opts.states ?? STATES_AT);
    const res = await this.fetchImpl(url, { method: 'HEAD', signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]) }).catch(() => {
      throw new Error('There is no connection to Geofabrik. Check the internet connection and try again.');
    });
    const made = new Date(res.headers.get('last-modified') ?? NaN);
    if (!res.ok || Number.isNaN(made.getTime())) throw new Error(`Geofabrik, which makes this map, answered ${res.status}. Try again later.`);
    const file = `${id}_${made.toISOString().slice(0, 16).replace('T', '-').replace(':', '')}.mbtiles`;
    if (!fs.existsSync(this.pathOf(file))) {
      const same = res.headers.get('etag') ?? res.headers.get('last-modified')!;
      await this.download({ file, url, size: Number(res.headers.get('content-length')), same }, signal, report, async (part) => looksWhole(part));
    }
    // Stopped here, the map can still be used: the search is then made ready when it is opened.
    await this.tiles.prepare(this.pathOf(file), { signal, onProgress: (received, total) => report({ phase: 'setup', message: 'Preparing the search', received, total }) });
    return file;
  }

  private async download(from: Source, signal: AbortSignal, report: ProgressFn, good: (part: string) => Promise<boolean>): Promise<void> {
    const target = this.pathOf(from.file);
    const part = target + PART;
    fs.mkdirSync(path.dirname(target), { recursive: true });
    // What is left of an older edition cannot be continued with this one.
    const id = readName(from.file)!.id;
    for (const old of this.local(PART)) if (old.id === id && old.file !== from.file + PART) await discard(this.pathOf(old.file));
    await this.fill(part, from, signal, report);
    if (!(await good(part))) {
      await discard(part);
      throw new Error('The map arrived damaged and was thrown away. Download it again.');
    }
    await fs.promises.rename(part, target);
  }

  private async checksum(file: string, signal: AbortSignal): Promise<string> {
    const res = await this.fetchImpl(new URL(`${file}.sha256`, this.index), { signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]) }).catch(() => {
      throw new Error('There is no connection to Kiwix. Check the internet connection and try again.');
    });
    const sum = res.ok ? /^[0-9a-f]{64}\b/i.exec((await res.text()).trim())?.[0] : undefined;
    if (sum) return sum.toLowerCase();
    fs.rmSync(this.cacheFile, { force: true }); // probably replaced by a newer file
    throw new Error('Kiwix no longer offers this file. Open this page again to see the current list.');
  }

  /** Until the file is complete. Hours of downloading should survive a short break in the connection. */
  private async fill(part: string, from: Source, signal: AbortSignal, report: ProgressFn): Promise<void> {
    for (let failed = 0; ; ) {
      const had = sizeOf(part);
      try {
        return await this.receive(part, from, signal, report);
      } catch (e) {
        if (signal.aborted || e instanceof Final) throw e;
        if (diskError(e)) throw new Error(this.explainDisk(e as NodeJS.ErrnoException, part));
        if (sizeOf(part) > had) failed = 0;
        if (++failed > 5) throw new Error('The connection to the download was lost. What has arrived is kept; press Continue to get the rest.');
        await new Promise<void>((resolve) => {
          const done = (): void => (clearTimeout(timer), signal.removeEventListener('abort', done), resolve());
          const timer = setTimeout(done, (this.opts.retryMs ?? 2000) * 2 ** (failed - 1));
          signal.addEventListener('abort', done, { once: true });
        });
      }
    }
  }

  /** One connection's worth; throws unless the file is complete afterwards. */
  private async receive(part: string, source: Source, signal: AbortSignal, report: ProgressFn): Promise<void> {
    const have = sizeOf(part);
    const stalled = new AbortController();
    const timer = setTimeout(() => stalled.abort(new Error('Nothing arrived for a while.')), this.opts.stallMs ?? 60_000);
    const either = AbortSignal.any([signal, stalled.signal]);
    try {
      const res = await this.fetchImpl(source.url, { headers: { 'accept-encoding': 'identity', ...(have ? { range: `bytes=${have}-`, ...(source.same ? { 'if-range': source.same } : {}) } : {}) }, signal: either });
      const range = /^bytes (?:(\d+)-\d+|\*)\/(\d+)$/.exec(res.headers.get('content-range') ?? '');
      if (res.status === 416) {
        if (range && Number(range[2]) === have) return;
        await fs.promises.rm(part, { force: true });
        throw new Error('The rest does not fit what is here.');
      }
      if (res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429) throw new Final(`The download was refused (${res.status}).`);
      if (!res.ok || !res.body) throw new Error(`The download answered ${res.status}.`);
      // A server that ignores the request for the rest, or has a newer file, sends everything from the start.
      const from = res.status === 206 && Number(range?.[1]) === have ? have : 0;
      if (res.status === 206 && from !== have) throw new Error('The download sent the wrong part.');
      const total = from ? Number(range![2]) : Number(res.headers.get('content-length')) || source.size;
      this.checkRoom(total, from);
      let received = from;
      const meter = new Transform({
        transform(chunk: Buffer, _enc, cb) {
          received += chunk.length;
          timer.refresh();
          report({ phase: 'download', received, total });
          cb(null, chunk);
        },
      });
      report({ phase: 'download', received, total });
      await pipeline(Readable.fromWeb(res.body as never), meter, fs.createWriteStream(part, { flags: from ? 'a' : 'w' }), { signal: either });
      if (received < total && res.headers.has('content-length')) throw new Error('The connection ended early.');
    } finally {
      clearTimeout(timer);
    }
  }

  private checkRoom(total: number, have: number): void {
    const disk = fs.statfsSync(this.engine.paths.data);
    const free = disk.bavail * disk.bsize;
    if (total - have > free) throw new Final(`This map needs ${gb(total - have)} and the drive has ${gb(free)} free.`);
    if (total < 4 * GIB) return;
    if (this.engine.platform === 'darwin') {
      // FAT32 (msdos) rejects 4 GB+ files; check mount type without writing a 4 GB file on exFAT sticks.
      if ((this.opts.darwinFsType ?? darwinFsType)(this.engine.paths.data) === 'msdos') throw new Final(LARGE_FILES);
      return;
    }
    if (this.engine.platform !== 'win32') return;
    // FAT32, on many USB sticks, has no files this large. Better to find out now than after four gigabytes.
    const probe = path.join(this.engine.paths.data, '.large');
    try {
      fs.writeFileSync(probe, '');
      fs.truncateSync(probe, 4 * GIB + 1);
    } catch {
      throw new Final(LARGE_FILES);
    } finally {
      fs.rmSync(probe, { force: true });
    }
  }

  private explainDisk(e: NodeJS.ErrnoException, part: string): string {
    if (e.code === 'EFBIG' || sizeOf(part) >= 4 * GIB - 1024 ** 2) return `${LARGE_FILES} (${e.code})`;
    if (e.code === 'ENOSPC') return 'The drive is full. What has arrived is kept; make room and press Continue.';
    return `The map could not be written to the drive: ${e.message}`;
  }

  private async hash(file: string, signal: AbortSignal, report: ProgressFn): Promise<string> {
    const total = sizeOf(file);
    const sum = createHash('sha256');
    let received = 0;
    for await (const chunk of fs.createReadStream(file, { signal, highWaterMark: 1024 ** 2 })) {
      sum.update(chunk as Buffer);
      received += (chunk as Buffer).length;
      report({ phase: 'verify', received, total });
    }
    return sum.digest('hex');
  }

  // ───────────── showing and deleting ─────────────

  /** The states on this drive, for the page that shows them. */
  states(): { file: string; name: string; bounds: number[] }[] {
    const files = this.local().filter((m) => isState(m.file)).map((m) => this.pathOf(m.file));
    return this.tiles.use(files).map(({ file, bounds }) => ({ file: path.basename(file), name: readName(path.basename(file))!.name, bounds }));
  }

  tile(z: number, x: number, y: number): Buffer | null {
    return this.tiles.tile(z, x, y);
  }

  search(text: string): { found: (Found & { state: string })[]; preparing: boolean } {
    const { found, preparing } = this.tiles.search(text);
    return { found: found.map(({ file, ...f }) => ({ ...f, state: readName(path.basename(file))!.name })), preparing };
  }

  /** The address of a map: for a country on Kiwix's server, which is started for it; for a state on VibeKey's own. */
  open(file: string): Promise<string> {
    return this.inTurn(async () => {
      if (!this.local().some((m) => m.file === file)) throw new Error('This map is no longer there.');
      if (isState(file)) {
        if (!this.states().some((s) => s.file === file)) throw new Error('This map cannot be read. Delete it and download it again.');
        return `/map.html?map=${encodeURIComponent(file)}`;
      }
      const files = this.local().filter((m) => !isState(m.file)).map((m) => m.file);
      const r = this.running;
      if (!r || ended(r.child) || !r.files.includes(file)) {
        await this.end();
        // On the same port if possible, so that maps already open in the browser go on working.
        this.running = await this.start(files, r?.port).catch((e: unknown) => (r ? this.start(files) : Promise.reject(e as Error)));
      }
      return `http://127.0.0.1:${this.running!.port}/viewer#${file.slice(0, -'.zim'.length)}`;
    });
  }

  /** Delete a map, or the part of one. */
  async delete(file: string): Promise<void> {
    if (!readName(file.endsWith(PART) ? file.slice(0, -PART.length) : file)) throw new Error(`"${file}" is not a map.`);
    if (this.running?.files.includes(file)) await this.closeKiwix(); // Windows does not delete a file that is in use
    try {
      if (isState(file)) {
        await this.tiles.release(this.pathOf(file));
        await fs.promises.rm(this.pathOf(file) + SEARCH, { force: true, maxRetries: 5, retryDelay: 100 });
      }
      await fs.promises.rm(this.pathOf(file), { force: true, maxRetries: 5, retryDelay: 100 });
    } catch (e) {
      if (['EBUSY', 'EPERM', 'EACCES'].includes((e as NodeJS.ErrnoException).code ?? '')) throw new Error('This map is in use by another program. Close that and try again.');
      throw e;
    }
  }

  /** Ends Kiwix's server. */
  closeKiwix(): Promise<void> {
    return this.inTurn(() => this.end());
  }

  /** Lets go of everything. */
  async close(): Promise<void> {
    await Promise.all([this.closeKiwix(), this.tiles.close()]);
  }

  private inTurn<T>(work: () => Promise<T>): Promise<T> {
    const now = this.turn.then(work);
    this.turn = now.catch(() => undefined);
    return now;
  }

  private async end(): Promise<void> {
    const child = this.running?.child;
    this.running = null;
    if (!child || ended(child)) return;
    const gone = new Promise<void>((resolve) => child.once('exit', () => resolve()));
    child.kill();
    await gone;
  }

  private async start(files: string[], port?: number): Promise<Running> {
    const info = this.engine.getInstalled(KIWIX);
    const { launch } = this.engine.requireManifest(KIWIX);
    const program = info && launch?.kind === 'exe' ? findByGlob(this.engine.resolveAppRoot(info), launch.path) : undefined;
    if (!program) throw new Error('Kiwix, which shows the maps, is not installed.');
    port ??= await freePort();
    // It ends by itself should VibeKey be killed.
    const args = ['--address=127.0.0.1', `--port=${port}`, `--attachToProcess=${process.pid}`, '--skipInvalid', ...files];
    const child = (this.opts.spawnImpl ?? spawn)(program, args, { cwd: this.dir, env: this.engine.appEnv(KIWIX), stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
    const kill = (): void => void child.kill();
    process.once('exit', kill);
    let log = '';
    child.stderr?.setEncoding('utf8').on('data', (d: string) => (log = (log + d).slice(-2000)));
    child.once('exit', () => process.off('exit', kill));
    child.once('error', (e) => (log = e.message));
    for (const stop = Date.now() + 60_000; Date.now() < stop && !ended(child); await new Promise((r) => setTimeout(r, 100))) {
      if (await fetch(`http://127.0.0.1:${port}/`).then((r) => r.ok, () => false)) return { child, port, files };
    }
    child.kill();
    throw new Error(`Kiwix did not start: ${log.trim().split('\n').slice(-3).join(' ') || 'it gave no reason'}`);
  }
}

/** Parse the filesystem type (e.g. `msdos`, `exfat`, `apfs`) for `dir` from macOS `df -P` and `mount` output. */
export function parseDarwinFsType(dfOut: string, mountOut: string): string | null {
  const row = dfOut.trim().split(/\r?\n/).at(-1);
  const m = row && /^(\S+)\s+\d+\s+\d+\s+\d+\s+\d+%\s+(.+)$/.exec(row);
  if (!m) return null;
  const [, dev, mountPoint] = m;
  for (const line of mountOut.split(/\r?\n/)) {
    if (!line.startsWith(`${dev} on ${mountPoint} (`)) continue;
    const type = /\(([^,)]+)/.exec(line.slice(dev!.length + 4 + mountPoint!.length))?.[1];
    if (type) return type.trim().toLowerCase();
  }
  return null;
}

function darwinFsType(dir: string): string | null {
  if (process.platform !== 'darwin') return null;
  try {
    const dfOut = execFileSync('/bin/df', ['-P', dir], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] });
    const mountOut = execFileSync('/sbin/mount', [], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] });
    return parseDarwinFsType(dfOut, mountOut);
  } catch {
    return null;
  }
}

const LARGE_FILES = 'This drive cannot hold files larger than 4 GB, because it is formatted as FAT32. Use a drive formatted as exFAT, or choose a smaller map.';
