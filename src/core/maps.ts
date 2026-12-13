import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { findByGlob, type Engine, type ProgressFn } from './engine.js';
import { discard } from './paths.js';
import { ended, freePort } from './proc.js';

// Offline maps: the list of places Kiwix publishes, downloads into Data/kiwix/ that survive a broken connection,
// and Kiwix's own server to show them. Wikipedia and other .zim files in that folder are left to Kiwix's own entry.

export const KIWIX = 'kiwix';
const INDEX = 'https://download.kiwix.org/zim/maps/';
const FILE = /^maps_en_([a-z0-9]+(?:-[a-z0-9]+)*)_(\d{4}-\d{2}[a-z]?)\.zim$/;
const PART = '.part';
/** The list changes a few times a year. */
const FRESH_MS = 12 * 3600_000;
const GIB = 1024 ** 3;

/** A map that can be downloaded. */
export interface Place {
  id: string;
  name: string;
  /** Several countries in one file. */
  area: boolean;
  /** Other words people look for it by. */
  find: string;
  file: string;
  version: string;
  /** As the index gives it, to two digits. */
  size: number;
}

/** A map in Data/kiwix/, or the part of one that has arrived. */
export interface LocalMap {
  file: string;
  id: string;
  name: string;
  version: string;
  size: number;
  /** A newer file for this place is listed and not here yet. */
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
  fetchImpl?: typeof fetch;
  /** How Kiwix's server is started; replaced in tests. */
  spawnImpl?: typeof spawn;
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
  'united-states-of-america':
    'usa us america alabama alaska arizona arkansas california colorado connecticut delaware florida georgia hawaii idaho illinois indiana iowa kansas kentucky louisiana maine maryland massachusetts michigan minnesota mississippi missouri montana nebraska nevada new hampshire new jersey new mexico new york north carolina north dakota ohio oklahoma oregon pennsylvania rhode island south carolina south dakota tennessee texas utah vermont virginia washington west virginia wisconsin wyoming',
};

const placeName = (id: string): string =>
  NAMES[id] ??
  id
    .split('-')
    .map((w) => (/^(and|of|the|de)$/.test(w) ? w : w[0]!.toUpperCase() + w.slice(1)))
    .join(' ');

/** What a file name says, or null when it is not one of these maps. */
export function readName(file: string): { id: string; name: string; version: string } | null {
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
    newest.set(known.id, { ...known, area: AREAS.has(known.id), find: FIND[known.id] ?? '', file: m[1]!, size });
  }
  return [...newest.values()].sort((a, b) => a.name.localeCompare(b.name, 'en'));
}

/** Trying again cannot help. */
class Final extends Error {}

const diskError = (e: unknown): boolean => typeof (e as NodeJS.ErrnoException).code === 'string' && /^(write|open|ftruncate)$/.test((e as NodeJS.ErrnoException).syscall ?? '');
const sizeOf = (file: string): number => fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0;
const gb = (n: number): string => (n < GIB ? `${Math.ceil(n / 1024 ** 2)} MB` : `${(n / GIB).toFixed(1)} GB`);

interface Running {
  child: ChildProcess;
  port: number;
  files: string[];
}

export class Maps {
  readonly dir: string;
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
    this.cacheFile = path.join(engine.paths.cache, 'maps.json');
    this.index = opts.index ?? INDEX;
    this.fetchImpl = opts.fetchImpl ?? fetch;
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

  /** The places that can be downloaded: from the internet, or the last list seen together with what went wrong. */
  async places(fresh = false): Promise<{ places: Place[]; error?: string }> {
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
    let names: string[] = [];
    try {
      names = fs.readdirSync(this.dir).filter((n) => n.endsWith(`.zim${suffix}`));
    } catch {
      /* nothing downloaded yet */
    }
    return names
      .map((n) => ({ file: n, known: readName(n.slice(0, n.length - suffix.length)) }))
      .flatMap(({ file, known }) => (known ? [{ file, ...known, size: sizeOf(path.join(this.dir, file)) }] : []))
      .sort((a, b) => a.name.localeCompare(b.name, 'en') || b.version.localeCompare(a.version));
  }

  async status(fresh = false): Promise<MapsStatus> {
    const { places, error } = await this.places(fresh);
    const all = this.local();
    const here = new Set(all.map((m) => m.file));
    const maps = all.map((m) => {
      const listed = places.find((p) => p.id === m.id);
      return { ...m, newer: !!listed && listed.version > m.version && !here.has(listed.file) };
    });
    const disk = fs.statfsSync(this.engine.paths.data);
    return { available: this.engine.listApps().some((a) => a.manifest.id === KIWIX), places, maps, parts: this.local(PART), freeBytes: disk.bavail * disk.bsize, ...(error ? { error } : {}) };
  }

  // ───────────── getting one ─────────────

  /** Download the newest map of a place, going on where an earlier try stopped, and install Kiwix if it is missing. */
  async get(id: string, opts: { signal?: AbortSignal; onProgress?: ProgressFn } = {}): Promise<LocalMap> {
    const signal = opts.signal ?? new AbortController().signal;
    const report = opts.onProgress ?? (() => undefined);
    const { places, error } = await this.places();
    const place = places.find((p) => p.id === id);
    if (!place) throw new Error(error ?? `Kiwix has no map called "${id}".`);
    if (!this.engine.getInstalled(KIWIX)) await this.engine.install(KIWIX, (p) => report({ phase: 'setup', message: p.message ?? 'Kiwix' }));
    const target = path.join(this.dir, place.file);
    if (!fs.existsSync(target)) {
      const part = target + PART;
      fs.mkdirSync(this.dir, { recursive: true });
      // What is left of an older edition cannot be continued with this one.
      for (const old of this.local(PART)) if (old.id === id && old.file !== place.file + PART) await discard(path.join(this.dir, old.file));
      try {
        const sum = await this.checksum(place.file, signal);
        await this.fill(part, place, signal, report);
        if ((await this.hash(part, signal, report)) !== sum) {
          await discard(part);
          throw new Error('The map arrived damaged and was thrown away. Download it again.');
        }
      } catch (e) {
        throw signal.aborted ? new Error('Stopped.') : e;
      }
      await fs.promises.rename(part, target);
    }
    // Only now is the older edition no longer needed.
    for (const old of this.local()) if (old.id === id && old.version < place.version) await this.delete(old.file).catch(() => undefined);
    return this.local().find((m) => m.file === place.file)!;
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
  private async fill(part: string, place: Place, signal: AbortSignal, report: ProgressFn): Promise<void> {
    for (let failed = 0; ; ) {
      const had = sizeOf(part);
      try {
        return await this.receive(part, place, signal, report);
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
  private async receive(part: string, place: Place, signal: AbortSignal, report: ProgressFn): Promise<void> {
    const have = sizeOf(part);
    const stalled = new AbortController();
    const timer = setTimeout(() => stalled.abort(new Error('Nothing arrived for a while.')), this.opts.stallMs ?? 60_000);
    const either = AbortSignal.any([signal, stalled.signal]);
    try {
      const res = await this.fetchImpl(new URL(place.file, this.index), { headers: { 'accept-encoding': 'identity', ...(have ? { range: `bytes=${have}-` } : {}) }, signal: either });
      const range = /^bytes (?:(\d+)-\d+|\*)\/(\d+)$/.exec(res.headers.get('content-range') ?? '');
      if (res.status === 416) {
        if (range && Number(range[2]) === have) return;
        await fs.promises.rm(part, { force: true });
        throw new Error('The rest does not fit what is here.');
      }
      if (res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429) throw new Final(`Kiwix refused the download (${res.status}).`);
      if (!res.ok || !res.body) throw new Error(`The download answered ${res.status}.`);
      // A server that ignores the request for the rest sends everything, from the start.
      const from = res.status === 206 && Number(range?.[1]) === have ? have : 0;
      if (res.status === 206 && from !== have) throw new Error('The download sent the wrong part.');
      const total = from ? Number(range![2]) : Number(res.headers.get('content-length')) || place.size;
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
    const disk = fs.statfsSync(this.dir);
    const free = disk.bavail * disk.bsize;
    if (total - have > free) throw new Final(`This map needs ${gb(total - have)} and the drive has ${gb(free)} free.`);
    if (total < 4 * GIB || this.engine.platform !== 'win32') return;
    // FAT32, on many USB sticks, has no files this large. Better to find out now than after four gigabytes.
    const probe = path.join(this.dir, '.large');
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

  /** The address of a map, with Kiwix's server running behind it. */
  open(file: string): Promise<string> {
    return this.inTurn(async () => {
      const files = this.local().map((m) => m.file);
      if (!files.includes(file)) throw new Error('This map is no longer there.');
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
    if (this.running?.files.includes(file)) await this.close(); // Windows does not delete a file that is in use
    try {
      await fs.promises.rm(path.join(this.dir, file), { force: true, maxRetries: 5, retryDelay: 100 });
    } catch (e) {
      if (['EBUSY', 'EPERM', 'EACCES'].includes((e as NodeJS.ErrnoException).code ?? '')) throw new Error('This map is in use. Close the Kiwix window and try again.');
      throw e;
    }
  }

  /** Ends Kiwix's server. */
  close(): Promise<void> {
    return this.inTurn(() => this.end());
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

const LARGE_FILES = 'This drive cannot hold files larger than 4 GB, because it is formatted as FAT32. Use a drive formatted as exFAT, or choose a smaller map.';
