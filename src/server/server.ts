import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import type { Engine, OperationResult, Progress } from '../core/engine.js';
import { Converter, extensionOf, type RunTool } from '../core/convert.js';
import { inspectGithub } from '../core/inspect.js';
import { folderCommand, launchApp, openExternal, openFolder, type LaunchContext } from '../core/launch.js';
import { CATEGORIES } from '../core/manifest.js';
import { KIWIX, Maps, readName, type MapsOptions } from '../core/maps.js';
import { discard, isAppleDouble, programDir } from '../core/paths.js';
import { Pictures, type Answer, type PicturesOptions, type Question } from '../core/picture.js';
import { defaultSpawner } from '../core/proc.js';
import { tempRecording, transcribe, voiceStatus, type Segment, type TranscribeOptions } from '../core/voice.js';
import { setupStatus, viewApp } from '../core/viewapp.js';
import { HttpError, serveIsolated, serveStatic, type IsolatedApp } from '../core/staticserve.js';

/** Jobs that belong to a page and not to an app. */
const WORK = ['transcribe', 'convert', 'picture', 'map'] as const;
type Work = (typeof WORK)[number];

export interface Job {
  id: string;
  kind: 'install' | 'update' | 'repair' | 'update-all' | Work;
  target: string;
  status: 'running' | 'done' | 'error';
  progress?: Progress;
  results?: OperationResult[];
  /** Filled while a recording is transcribed. */
  transcript?: { segments: Segment[]; seconds?: number };
  /** What a conversion made: one file, or a folder of them. */
  made?: { name: string; size?: number; files?: number };
  /** What is in a picture, as far as the model has got. */
  answer?: Answer;
  /** The place a map is fetched for. */
  place?: string;
  error?: string;
  startedAt: string;
}

export interface ServerOptions {
  engine: Engine;
  host?: string;
  port?: number;
  uiDir?: string;
  launchCtx?: Pick<LaunchContext, 'dryRun' | 'spawner'>;
  /** How the speech program is started; replaced in tests. */
  voiceSpawn?: TranscribeOptions['spawnImpl'];
  /** How the programs that convert files are run; replaced in tests. */
  convertRun?: RunTool;
  /** How the program that looks at pictures is started; replaced in tests. */
  pictureSpawn?: PicturesOptions['spawnImpl'];
  /** Where maps come from and how their server is started; replaced in tests. */
  maps?: MapsOptions;
  /** Called once no window shows the launcher and nothing is being done, or when asked to quit. Absent: run until stopped. */
  onIdle?: () => void;
  idleMs?: number;
}

/** How long an unwatched server waits: for the window to open at first, then for a closed one to come back (a reload). */
const FIRST_WAIT_MS = 120_000;
const IDLE_MS = 12_000;

export interface RunningServer {
  server: http.Server;
  url: string;
  port: number;
  host: string;
  close(): Promise<void>;
}

function send(res: http.ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers });
  res.end(payload);
}

async function readJson(req: http.IncomingMessage, limit = 256 * 1024): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > limit) throw new HttpError(413, 'Request body too large');
    chunks.push(c as Buffer);
  }
  if (size === 0) return {};
  try {
    const v = JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
    if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new Error('not an object');
    return v as Record<string, unknown>;
  } catch {
    throw new HttpError(400, 'Body must be a JSON object');
  }
}

/** A stop for runaway requests; the free space on the drive is the real limit. */
const MAX_FILE = 100 * 1024 ** 3;

async function saveBody(req: http.IncomingMessage, file: string): Promise<void> {
  const disk = fs.statfsSync(path.dirname(file));
  // Room for the copy and for a result of the same size.
  if (Number(req.headers['content-length'] ?? 0) * 2 > disk.bavail * disk.bsize) throw new HttpError(507, 'There is not enough free space on this drive for this file');
  let size = 0;
  const limit = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      size += chunk.length;
      if (size > MAX_FILE) cb(new HttpError(413, 'This file is too large'));
      else cb(null, chunk);
    },
  });
  await pipeline(req, limit, fs.createWriteStream(file));
  if (!size) throw new HttpError(400, 'The file is empty');
}

export async function startServer(opts: ServerOptions): Promise<RunningServer> {
  const { engine } = opts;
  const host = opts.host ?? engine.config.host;
  const uiDir = opts.uiDir ?? path.join(programDir(), 'ui');
  const jobs = new Map<string, Job>();
  const working = new Map<Work, { job: Job; stop: AbortController }>();
  /** Open launcher windows, each holding one connection. */
  const windows = new Set<http.ServerResponse>();
  /** A web app or a map served from here may still be open in a browser tab, which nothing tells us about. */
  let servingApps = false;
  let boundPort = 0;
  const isolated = new Map<string, Promise<IsolatedApp>>();
  const isolatedUrl = async (id: string, appRoot: string): Promise<string> => {
    const key = `${id}\n${appRoot}`;
    let app = isolated.get(key);
    if (!app) {
      app = serveIsolated(id, appRoot);
      isolated.set(key, app);
      app.catch(() => isolated.delete(key));
    }
    return (await app).url;
  };

  const allowedHosts = (): Set<string> => new Set([`127.0.0.1:${boundPort}`, `localhost:${boundPort}`, `[::1]:${boundPort}`]);
  const serverBase = () => `http://${host === 'localhost' ? 'localhost' : '127.0.0.1'}:${boundPort}`;

  const startJob = (kind: Job['kind'], target: string, run: (onProgress: (p: Progress) => void, job: Job) => Promise<OperationResult[]>): Job => {
    const job: Job = { id: randomBytes(6).toString('hex'), kind, target, status: 'running', startedAt: new Date().toISOString() };
    jobs.set(job.id, job);
    if (jobs.size > 100) {
      const finished = [...jobs.values()].find((j) => j.status !== 'running');
      if (finished) jobs.delete(finished.id);
    }
    run((p) => {
      job.progress = p;
    }, job)
      .then((results) => {
        job.results = results;
        job.status = 'done';
      })
      .catch((e: unknown) => {
        job.error = e instanceof Error ? e.message : String(e);
        job.status = 'error';
      });
    return job;
  };

  /**
   * Receive a file and work on it as a job that `/api/stop/<job>` ends. One of each kind at a time: each of these
   * already keeps the computer busy, and their programs share a folder for their settings.
   */
  const startWork = async (kind: Work, busy: string, receive: () => Promise<{ file: string; clean: () => void }>, run: (file: string, signal: AbortSignal, progress: (p: Progress) => void, job: Job) => Promise<void>): Promise<Job> => {
    const free = (): void => {
      if (working.has(kind)) throw new HttpError(409, busy);
    };
    free();
    const { file, clean } = await receive();
    try {
      free();
    } catch (e) {
      clean();
      throw e;
    }
    const stop = new AbortController();
    const job = startJob(kind, kind, async (progress, self) => {
      try {
        await run(file, stop.signal, progress, self);
        return [];
      } finally {
        working.delete(kind);
        clean();
      }
    });
    working.set(kind, { job, stop });
    return job;
  };

  const received = async (req: http.IncomingMessage, file: string, clean: () => void): Promise<{ file: string; clean: () => void }> => {
    try {
      await saveBody(req, file);
      return { file, clean };
    } catch (e) {
      clean();
      throw e;
    }
  };

  const startTranscription = (req: http.IncomingMessage): Promise<Job> =>
    startWork(
      'transcribe',
      'Another recording is being transcribed. Wait for it to finish, or stop it.',
      () => {
        const file = tempRecording(engine);
        return received(req, file, () => void discard(file));
      },
      async (file, signal, progress, job) => {
        const segments: Segment[] = [];
        job.transcript = { segments };
        job.transcript = await transcribe(engine, file, {
          signal,
          ...(opts.voiceSpawn ? { spawnImpl: opts.voiceSpawn } : {}),
          onStart: (total) => progress({ phase: 'setup', total }),
          onSegment: (s, total) => {
            segments.push(s);
            progress({ phase: 'setup', received: s.end, total });
          },
        });
      },
    );

  const converter = new Converter(engine, opts.convertRun);
  const startConversion = (req: http.IncomingMessage, query: URLSearchParams): Promise<Job> => {
    const name = query.get('name') ?? '';
    const to = query.get('to') ?? '';
    const target = converter.targets(extensionOf(name)).find((t) => t.to === to);
    if (!target) throw new HttpError(400, `This file cannot be turned into .${to}`);
    return startWork(
      'convert',
      'Another file is being converted. Wait for it to finish, or stop it.',
      () => {
        const dir = converter.workDir();
        return received(req, path.join(dir, 'upload'), () => void discard(dir));
      },
      async (file, signal, progress, job) => {
        const made = await converter.convert(file, name, to, { signal, onProgress: (done) => progress({ phase: 'setup', received: done, total: 1 }) });
        const st = fs.statSync(made);
        job.made = { name: path.basename(made), ...(st.isDirectory() ? { files: fs.readdirSync(made).filter((n) => !isAppleDouble(n) && n !== '.DS_Store').length } : { size: st.size }) };
      },
    );
  };

  const pictures = new Pictures(engine, opts.pictureSpawn ? { spawnImpl: opts.pictureSpawn } : {});
  const startPicture = (req: http.IncomingMessage, query: URLSearchParams): Promise<Job> => {
    const kind = query.has('find') ? 'find' : query.has('ask') ? 'ask' : 'name';
    const text = kind === 'name' ? '' : query.get(kind)!.trim().slice(0, 2000);
    if (kind !== 'name' && !text) throw new HttpError(400, 'Write a question, or what to look for');
    const question: Question = kind === 'name' ? { kind } : { kind, text };
    return startWork(
      'picture',
      'VibeKey is still looking at another picture. Wait for it to finish, or stop it.',
      () => {
        const file = pictures.scratch();
        return received(req, file, () => void discard(file));
      },
      async (file, signal, _progress, job) => {
        job.answer = await pictures.ask(file, question, { signal, onText: (text) => (job.answer = { text }) });
      },
    );
  };

  /** The picture as a JPEG or PNG, for kinds that the browser cannot show by itself. */
  const readPicture = async (req: http.IncomingMessage, res: http.ServerResponse, name: string): Promise<void> => {
    const dir = converter.workDir();
    const clean = () => void discard(dir);
    const { file } = await received(req, path.join(dir, 'upload'), clean);
    try {
      const ready = await pictures.prepare(file, name);
      const bytes = fs.readFileSync(ready.file);
      ready.clean();
      res.writeHead(200, { 'content-type': bytes[0] === 0xff ? 'image/jpeg' : 'image/png', 'cache-control': 'no-store' });
      res.end(bytes);
    } finally {
      clean();
    }
  };

  const maps = new Maps(engine, opts.maps);
  const startMap = (place: string): Promise<Job> =>
    startWork(
      'map',
      'Another map is being downloaded. Wait for it to finish, or stop it.',
      async () => ({ file: '', clean: () => undefined }),
      async (_file, signal, onProgress, job) => {
        job.place = place;
        await maps.get(place, { signal, onProgress });
      },
    );

  /** Windows cannot replace or delete a program while it runs. */
  const release = async (id: string): Promise<void> => {
    if (id === '*' || id === viewApp(engine, 'picture')?.id) await pictures.close();
    if (id === '*' || id === KIWIX) await maps.closeKiwix();
  };

  const state = () => {
    const apps = engine.listApps();
    return {
      apps: apps.map((a) => ({
        id: a.manifest.id,
        manifest: a.manifest,
        installed: a.installed
          ? {
              version: a.installed.version,
              method: a.installed.method,
              installedAt: a.installed.installedAt,
              updatedAt: a.installed.updatedAt,
              warnings: a.installed.warnings ?? [],
              path: path.relative(engine.paths.root, a.appDir ?? engine.appDir(a.manifest.id)).replace(/\\/g, '/'),
            }
          : null,
        update: a.update,
        pinned: a.pinned,
        hasRollback: a.hasRollback,
        inCatalog: a.inCatalog,
      })),
      categories: CATEGORIES,
      catalogs: engine.catalogSources,
      catalogErrors: engine.catalogErrors,
      elsewhere: engine.elsewhere(),
      lastCheckedAt: engine.lastCheckedAt ?? null,
      // So a page opened (or reloaded) during an install can follow it.
      jobs: [...jobs.values()].filter((j) => j.status === 'running' && !(WORK as readonly string[]).includes(j.kind)),
      root: engine.paths.root,
      standalone: !!opts.onIdle,
    };
  };

  async function api(req: http.IncomingMessage, res: http.ServerResponse, url: URL): Promise<void> {
    const route = url.pathname.slice('/api/'.length);
    const method = req.method ?? 'GET';
    if (method !== 'GET') {
      // CSRF / DNS-rebinding defence: only same-origin scripted calls carrying our header may mutate.
      if (req.headers['x-vibekey'] !== '1') throw new HttpError(403, 'Missing X-VibeKey header');
      const origin = req.headers.origin;
      if (origin && !allowedHosts().has(new URL(origin).host)) throw new HttpError(403, 'Cross-origin request refused');
    }
    const parts = route.split('/').filter(Boolean).map(decodeURIComponent);
    const [head, arg] = parts;

    if (method === 'GET') {
      switch (head) {
        case 'ping':
          return send(res, 200, { ok: true, app: 'vibekey', root: engine.paths.root });
        case 'window':
          res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
          res.write(': open\n\n');
          windows.add(res);
          return void res.on('close', () => windows.delete(res));
        case 'state':
          return send(res, 200, state());
        case 'health': {
          const fresh = url.searchParams.has('fresh');
          if (fresh) engine.reload(); // pick up catalog files edited by hand since the server started
          return send(res, 200, await engine.health({ fresh, format: fresh }));
        }
        case 'voice':
          return send(res, 200, await voiceStatus(engine));
        case 'picture': {
          const { found: _found, ...status } = await setupStatus(engine, 'picture');
          return send(res, 200, status);
        }
        case 'maps': {
          const job = working.get('map')?.job;
          return send(res, 200, { ...(await maps.status(url.searchParams.has('fresh'))), job: job ? { id: job.id, place: job.place } : null });
        }
        case 'map-states':
          return send(res, 200, maps.states());
        case 'map-search':
          return send(res, 200, maps.search((url.searchParams.get('q') ?? '').slice(0, 200)));
        case 'map-tile': {
          const [z, x, y] = parts.slice(1).map(Number);
          if (![z, x, y].every((n) => Number.isInteger(n) && n! >= 0) || z! > 22) throw new HttpError(400, 'Expected map-tile/z/x/y');
          const tile = maps.tile(z!, x!, y!);
          if (!tile) return void res.writeHead(204, { 'cache-control': 'no-store' }).end();
          res.writeHead(200, { 'content-type': 'application/vnd.mapbox-vector-tile', 'content-length': tile.length, 'cache-control': 'no-store', ...(tile[0] === 0x1f ? { 'content-encoding': 'gzip' } : {}) });
          return void res.end(tile);
        }
        case 'convert':
          return send(res, 200, converter.table());
        case 'converted': {
          // Only what lies directly in the folder of results.
          const name = arg && path.basename(arg) === arg && !arg.startsWith('.') ? path.join(converter.outDir, arg) : '';
          if (!name || !fs.existsSync(name) || !fs.statSync(name).isFile()) throw new HttpError(404, 'This file is no longer there');
          res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': fs.statSync(name).size, 'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(arg!).replace(/'/g, '%27')}`, 'cache-control': 'no-store' });
          return void (await pipeline(fs.createReadStream(name), res).catch(() => undefined));
        }
        case 'export':
          return send(res, 200, engine.exportProfile(), {
            'content-disposition': `attachment; filename="vibekey-profile-${new Date().toISOString().slice(0, 10)}.json"`,
          });
        case 'jobs': {
          const job = arg ? jobs.get(arg) : undefined;
          if (!job) throw new HttpError(404, 'Unknown job');
          return send(res, 200, job);
        }
      }
      throw new HttpError(404, 'Unknown endpoint');
    }

    if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
    if (head === 'transcribe') return send(res, 202, await startTranscription(req));
    if (head === 'convert') return send(res, 202, await startConversion(req, url.searchParams));
    if (head === 'picture') return send(res, 202, await startPicture(req, url.searchParams));
    if (head === 'picture-read') return readPicture(req, res, url.searchParams.get('name') ?? '');
    // A profile carries whole manifests.
    const body = await readJson(req, head === 'import' ? 4 * 1024 * 1024 : undefined);
    const needId = (): string => {
      if (!arg) throw new HttpError(400, 'Missing package id');
      return arg;
    };
    switch (head) {
      case 'install':
        return send(res, 202, startJob('install', needId(), async (p) => (await release(needId()), [await engine.install(needId(), p)])));
      case 'update':
        return send(res, 202, startJob('update', needId(), async (p) => (await release(needId()), [await engine.update(needId(), p)])));
      case 'repair':
        return send(res, 202, startJob('repair', needId(), async (p) => (await release(needId()), [await engine.repair(needId(), p)])));
      case 'update-all':
        return send(res, 202, startJob('update-all', '*', async (p) => (await release('*'), engine.updateAll((_id, pr) => p(pr)))));
      case 'rollback':
        await release(needId());
        return send(res, 200, await engine.rollback(needId()));
      case 'remove':
        if (needId() === KIWIX && working.has('map')) throw new HttpError(409, 'A map is being downloaded. Stop it first.');
        await release(needId());
        return send(res, 200, await engine.remove(needId(), { purgeData: body.purgeData === true }));
      case 'clean':
        return send(res, 200, await engine.clean());
      case 'import': {
        const { missing, ...rest } = await engine.importProfile(body);
        return send(res, 200, { ...rest, missing: missing.map((id) => ({ id, name: engine.requireManifest(id).name })) });
      }
      case 'check-updates': {
        const results = await engine.checkUpdates({ catalog: body.catalog === true });
        return send(res, 200, { results, checkedAt: engine.lastCheckedAt });
      }
      case 'quit': {
        if (!opts.onIdle) throw new HttpError(400, 'VibeKey was started from a terminal; stop it there');
        const busy = [...jobs.values()].some((j) => j.status === 'running');
        if (busy && body.force !== true) throw new HttpError(409, 'VibeKey is still working');
        send(res, 200, { ok: true });
        return void setTimeout(opts.onIdle, 100);
      }
      case 'stop': {
        for (const w of working.values()) if (w.job.id === needId()) w.stop.abort();
        return send(res, 200, { ok: true });
      }
      case 'map-get':
        return send(res, 202, await startMap(needId()));
      case 'map-open': {
        const at = await maps.open(needId());
        const address = at.startsWith('/') ? serverBase() + at : at;
        openExternal(address, opts.launchCtx?.spawner);
        // Our own page tells when it is closed; Kiwix's does not.
        if (address === at) servingApps = true;
        return send(res, 200, { ok: true, url: address });
      }
      case 'map-delete': {
        const job = working.get('map')?.job;
        if (job && readName(needId().replace(/\.part$/, ''))?.id === job.place) throw new HttpError(409, 'This map is being downloaded. Stop it first.');
        await maps.delete(needId());
        return send(res, 200, { ok: true });
      }
      case 'open-converted': {
        fs.mkdirSync(converter.outDir, { recursive: true });
        const c = folderCommand(converter.outDir);
        (opts.launchCtx?.spawner ?? defaultSpawner)(c.file, c.args, {});
        return send(res, 200, { ok: true, dir: converter.outDir });
      }
      case 'launch': {
        const plan = await launchApp(engine, needId(), { serverBase: serverBase(), serveIsolated: isolatedUrl, ...opts.launchCtx });
        if (plan.kind === 'static') servingApps = true;
        return send(res, 200, plan);
      }
      case 'open-folder': {
        const dir = openFolder(engine, needId(), opts.launchCtx ?? {});
        return send(res, 200, { ok: true, dir });
      }
      case 'pin': {
        engine.setPinned(needId(), body.pinned !== false);
        return send(res, 200, { ok: true, pinned: engine.config.pinned });
      }
      case 'catalogs': {
        if (typeof body.name !== 'string' || typeof body.enabled !== 'boolean') throw new HttpError(400, 'Expected {name, enabled}');
        engine.setCatalogEnabled(body.name, body.enabled);
        return send(res, 200, state());
      }
      case 'inspect': {
        if (typeof body.input !== 'string') throw new HttpError(400, 'Expected {input}');
        return send(res, 200, await inspectGithub(engine.github, body.input));
      }
      case 'add': {
        const m = engine.addManifest(body.manifest);
        if (body.install === true) return send(res, 202, { manifest: m, job: startJob('install', m.id, async (p) => [await engine.install(m.id, p)]) });
        return send(res, 200, { manifest: m });
      }
    }
    throw new HttpError(404, 'Unknown endpoint');
  }

  const server = http.createServer((req, res) => {
    void (async () => {
      try {
        const hostHeader = (req.headers.host ?? '').toLowerCase();
        if (!allowedHosts().has(hostHeader)) throw new HttpError(403, 'Bad Host header');
        const url = new URL(req.url ?? '/', `http://${hostHeader}`);
        if (url.pathname.startsWith('/api/')) return await api(req, res, url);
        if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'Method not allowed');
        if (url.pathname.startsWith('/app/')) {
          const rest = decodeURIComponent(url.pathname.slice('/app/'.length));
          const slash = rest.indexOf('/');
          const id = slash === -1 ? rest : rest.slice(0, slash);
          const info = engine.getInstalled(id);
          if (!info) throw new HttpError(404, 'App not installed');
          const root = engine.resolveAppRoot(info);
          // Apps are untrusted code: sandbox them from the launcher's origin-level privileges.
          return serveStatic(res, root, slash === -1 ? '' : rest.slice(slash + 1), { 'content-security-policy': 'sandbox allow-scripts allow-forms allow-popups allow-modals allow-downloads' });
        }
        return serveStatic(res, uiDir, decodeURIComponent(url.pathname), {
          'content-security-policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'",
          'cache-control': 'no-cache',
        });
      } catch (e) {
        if (res.headersSent) return void res.end();
        if (e instanceof HttpError) return send(res, e.status, { error: e.message });
        return send(res, 400, { error: e instanceof Error ? e.message : String(e) });
      }
    })();
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(opts.port ?? engine.config.port, host, () => {
      server.off('error', reject);
      resolve();
    });
  });
  boundPort = (server.address() as AddressInfo).port;
  const shown = host === 'localhost' ? 'localhost' : '127.0.0.1';
  let watch: NodeJS.Timeout | undefined;
  if (opts.onIdle) {
    const { onIdle, idleMs = IDLE_MS } = opts;
    let seen = false;
    let since = Date.now();
    watch = setInterval(() => {
      if (windows.size) seen = true;
      if (windows.size || servingApps || [...jobs.values()].some((j) => j.status === 'running')) since = Date.now();
      else if (Date.now() - since > (seen ? idleMs : Math.max(idleMs, FIRST_WAIT_MS))) {
        clearInterval(watch);
        onIdle();
      }
    }, Math.min(2000, idleMs / 4));
  }
  return {
    server,
    url: `http://${shown}:${boundPort}`,
    port: boundPort,
    host,
    close: async () => {
      clearInterval(watch);
      for (const w of working.values()) w.stop.abort();
      await Promise.all([pictures.close(), maps.close()]);
      for (const app of isolated.values()) await app.then((a) => a.close()).catch(() => undefined);
      await new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      });
    },
  };
}
