import { randomBytes } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { Converter, extensionOf } from './convert.js';
import type { Engine } from './engine.js';
import { discard } from './paths.js';
import { readyApp, scratchFile } from './viewapp.js';

// Says what is in a picture, entirely on this computer: drives llama.cpp's server with the model its package keeps
// in Data/<id>/models/. Loading the model takes longer than an answer, so the server stays for a few minutes.

/** What is in it, an answer to a question about it, or where something is. */
export type Question = { kind: 'name' } | { kind: 'ask' | 'find'; text: string };

/** Corners of a found thing, as parts of the picture's width and height: left, top, right, bottom. */
export type Box = [number, number, number, number];

export interface Answer {
  text: string;
  /** Only for `find`. */
  boxes?: Box[];
}

export interface AskOptions {
  signal?: AbortSignal;
  /** The answer so far. */
  onText?: (text: string) => void;
}

export interface PicturesOptions {
  /** How the model program is started; replaced in tests. */
  spawnImpl?: typeof spawn;
  /** How long the model stays in memory after an answer. */
  keepMs?: number;
}

interface Running {
  child: ChildProcess;
  url: string;
  key: string;
  /** Resolves once the model is loaded. */
  ready: Promise<void>;
  log: () => string;
}

const KEEP_MS = 5 * 60_000;
/** Two gigabytes from a slow USB stick. */
const LOAD_MS = 5 * 60_000;

const NAME =
  'What is shown in this picture? Reply with the most specific name of the main subject you are confident of (for an animal or plant: the species, common name then scientific name; for a product, building or artwork: its name), then a one-sentence explanation.';

function prompt(q: Question): string {
  if (q.kind === 'name') return NAME;
  const text = q.text.trim();
  if (q.kind === 'ask') return `${text}\n\nAnswer briefly, in plain text.`;
  const thing = text.replace(/["\\\r\n]/g, ' ').slice(0, 200);
  return `Locate every ${thing} in the image. Output JSON: [{"bbox_2d":[x1,y1,x2,y2],"label":"${thing}"}]. Output [] if there is none.`;
}

/** Reads the boxes out of the model's JSON, also when it was cut off. It counts 1000 steps across and down. */
export function parseBoxes(text: string): Box[] {
  const seen = new Map<string, Box>();
  for (const m of text.matchAll(/\[\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)\s*\]/g)) {
    const [a, b, c, d] = m.slice(1).map((n) => Math.min(1, Number(n) / 1000)) as Box;
    const box: Box = [Math.min(a, c), Math.min(b, d), Math.max(a, c), Math.max(b, d)];
    if (box.every(Number.isFinite) && box[2] - box[0] > 0.002 && box[3] - box[1] > 0.002) seen.set(box.join(), box);
  }
  return [...seen.values()];
}

/** How a camera held a JPEG (1 is upright), which programs may ignore. */
export function jpegOrientation(b: Buffer): number {
  const at = b.subarray(0, 128 * 1024).indexOf('Exif\0\0', 0, 'latin1') + 6;
  if (at < 6 || at + 8 > b.length) return 1;
  const little = b.toString('latin1', at, at + 2) === 'II';
  const u16 = (o: number): number => (o + 2 > b.length ? 0 : little ? b.readUInt16LE(o) : b.readUInt16BE(o));
  const start = at + (little ? b.readUInt32LE(at + 4) : b.readUInt32BE(at + 4));
  for (let i = 0; i < u16(start); i++) if (u16(start + 2 + i * 12) === 0x0112) return u16(start + 2 + i * 12 + 8) || 1;
  return 1;
}

const JPEG = Buffer.from([0xff, 0xd8, 0xff]);
const PNG = Buffer.from('\x89PNG', 'latin1');
const kindOf = (b: Buffer): string | null => (b.subarray(0, 3).equals(JPEG) ? 'image/jpeg' : b.subarray(0, 4).equals(PNG) ? 'image/png' : null);

const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const s = net.createServer().once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address() as net.AddressInfo;
      s.close(() => resolve(port));
    });
  });

const ended = (c: ChildProcess): boolean => c.exitCode !== null || c.signalCode !== null || c.pid === undefined;

interface Request {
  signal?: AbortSignal | undefined;
  onText?: ((text: string) => void) | undefined;
}

export class Pictures {
  private running: Running | null = null;
  private timer: NodeJS.Timeout | undefined;
  /** Set when the graphics card let us down; the processor alone always works. */
  private cpuOnly = false;
  private readonly converter: Converter;

  constructor(
    private readonly engine: Engine,
    private readonly opts: PicturesOptions = {},
  ) {
    this.converter = new Converter(engine);
  }

  /** Where a picture that was sent to us goes while it is looked at. */
  scratch(): string {
    return scratchFile(readyApp(this.engine, 'picture').dataDir);
  }

  /** A JPEG or PNG of `file` that stands upright: `file` itself, or a temporary one that `clean` removes. */
  async prepare(file: string, name = path.basename(file)): Promise<{ file: string; clean: () => void }> {
    const bytes = fs.readFileSync(file);
    const kind = kindOf(bytes);
    const sideways = kind === 'image/jpeg' && jpegOrientation(bytes) > 1;
    const asIs = { file, clean: () => undefined };
    if (kind && !sideways) return asIs;
    const from = sideways ? 'jpg' : extensionOf(name);
    const to = sideways ? 'png' : 'jpg';
    const target = this.converter.targets(from).find((t) => t.to === to);
    if (sideways && (!target || target.needs.length)) return asIs; // a sideways look is better than none
    if (!target) throw new Error('This is not a picture VibeKey can read.');
    const dir = this.converter.workDir();
    const clean = (): void => void discard(dir);
    try {
      return { file: await this.converter.convert(file, `picture.${from}`, to, { outDir: dir }), clean };
    } catch (e) {
      clean();
      throw e;
    }
  }

  /** Ask about a JPEG or PNG. One question at a time. */
  async ask(file: string, question: Question, opts: AskOptions = {}): Promise<Answer> {
    const bytes = fs.readFileSync(file);
    const kind = kindOf(bytes);
    if (!kind) throw new Error('This is not a picture VibeKey can read.');
    const find = question.kind === 'find';
    clearTimeout(this.timer);
    try {
      const text = await this.complete(prompt(question), `data:${kind};base64,${bytes.toString('base64')}`, { signal: opts.signal, onText: find ? undefined : opts.onText });
      return find ? { text: '', boxes: parseBoxes(text) } : { text };
    } catch (e) {
      throw opts.signal?.aborted ? new Error('Stopped.') : e;
    } finally {
      this.timer = setTimeout(() => void this.close(), this.opts.keepMs ?? KEEP_MS);
      this.timer.unref();
    }
  }

  /** Ends the model program and frees its memory. */
  async close(): Promise<void> {
    clearTimeout(this.timer);
    const child = this.running?.child;
    this.running = null;
    if (!child || ended(child)) return;
    const gone = new Promise<void>((resolve) => child.once('exit', () => resolve()));
    child.kill();
    await gone;
  }

  private async complete(text: string, image: string, opts: Request): Promise<string> {
    for (;;) {
      this.running ??= await this.start();
      const now = this.running;
      try {
        await unlessAborted(now.ready, opts.signal);
        return await request(now, text, image, opts);
      } catch (e) {
        if (this.running !== now) throw new Error('Stopped.'); // closed meanwhile
        // The connection breaks a moment before the program is known to have ended.
        if (!ended(now.child)) await new Promise((r) => setTimeout(r, 300));
        if (opts.signal?.aborted || !ended(now.child)) throw e;
        this.running = null;
        if (this.cpuOnly) throw new Error(`The model program stopped: ${now.log().trim().split('\n').slice(-3).join(' ') || (e as Error).message}`);
        this.cpuOnly = true; // too little graphics memory, or a driver it cannot use
      }
    }
  }

  private async start(): Promise<Running> {
    const { manifest, program, dataDir } = readyApp(this.engine, 'picture');
    const [reader, model] = (manifest.models ?? []).map((s) => `models/${s.folder}/${Object.keys(s.files)[0]}`);
    if (!reader || !model) throw new Error(`The manifest of ${manifest.name} does not list an image reader and a model.`);
    const port = await freePort();
    const key = randomBytes(16).toString('hex');
    const keep = this.opts.keepMs ?? KEEP_MS;
    // Settings meant for someone's own llama.cpp must not change this one.
    const env = Object.fromEntries(Object.entries(this.engine.appEnv(manifest.id)).filter(([k]) => !/^LLAMA_/i.test(k)));
    // Started in the data folder with relative paths: the program may not cope with every character a root can contain.
    const args = [
      ...['-m', model, '--mmproj', reader, '--host', '127.0.0.1', '--port', String(port), '--offline', '--no-webui'],
      ...['-c', '8192', '-np', '1', '--cache-ram', '0'],
      // More detail than this only costs time, a lot of it without a graphics card.
      ...['--image-max-tokens', '2048'],
      // Should VibeKey be killed, the program it leaves behind at least gives the memory back.
      ...['--sleep-idle-seconds', String(Math.ceil(keep / 1000) + 60)],
      ...(this.cpuOnly ? ['--device', 'none', '--no-mmproj-offload'] : []),
    ];
    const child = (this.opts.spawnImpl ?? spawn)(program, args, { cwd: dataDir, env: { ...env, LLAMA_API_KEY: key }, stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
    const kill = (): void => void child.kill();
    process.once('exit', kill);
    let log = '';
    child.stderr?.setEncoding('utf8').on('data', (d: string) => (log = (log + d).slice(-4000)));
    const gone = new Promise<never>((_resolve, reject) => {
      child.once('error', reject);
      child.once('exit', () => {
        process.off('exit', kill);
        reject(new Error('The model program stopped.'));
      });
    });
    const url = `http://127.0.0.1:${port}`;
    const loaded = async (): Promise<void> => {
      for (const end = Date.now() + LOAD_MS; Date.now() < end && !ended(child); await new Promise((r) => setTimeout(r, 150))) {
        if (await fetch(`${url}/health`).then((r) => r.ok, () => false)) return;
      }
      if (ended(child)) return void (await gone);
      child.kill();
      throw new Error('The model did not load within 5 minutes.');
    };
    const ready = Promise.race([loaded(), gone]);
    ready.catch(() => undefined);
    gone.catch(() => undefined);
    return { child, url, key, ready, log: () => log };
  }
}

async function request(to: Running, text: string, image: string, { signal, onText }: Request): Promise<string> {
  const res = await fetch(`${to.url}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${to.key}` },
    body: JSON.stringify({
      messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: image } }, { type: 'text', text }] }],
      temperature: 0,
      max_tokens: 1000,
      stream: true,
      chat_template_kwargs: { enable_thinking: false },
    }),
    ...(signal ? { signal } : {}),
  });
  if (!res.ok || !res.body) throw new Error(`The model could not read this picture: ${(await res.text()).slice(0, 300)}`);
  let answer = '';
  let pending = '';
  const decoder = new TextDecoder();
  for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
    const lines = (pending + decoder.decode(chunk, { stream: true })).split('\n');
    pending = lines.pop() ?? '';
    for (const line of lines) {
      if (!line.startsWith('data: {')) continue;
      const part = JSON.parse(line.slice(6)) as { error?: { message?: string }; choices?: { delta?: { content?: string | null } }[] };
      if (part.error) throw new Error(`The model stopped: ${part.error.message}`);
      answer += part.choices?.[0]?.delta?.content ?? '';
      onText?.(plain(answer));
    }
  }
  return plain(answer);
}

/** It likes to write in Markdown whatever it is told. */
const plain = (text: string): string => text.replace(/\*\*/g, '').trim();

/** Waits for `p`, or until the person gives up. */
function unlessAborted<T>(p: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return p;
  return new Promise((resolve, reject) => {
    const stop = (): void => reject(new Error('Stopped.'));
    if (signal.aborted) return stop();
    signal.addEventListener('abort', stop, { once: true });
    void p.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop));
  });
}
