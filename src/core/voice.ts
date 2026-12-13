import { randomBytes } from 'node:crypto';
import { spawn, type ChildProcessByStdio } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Readable } from 'node:stream';
import { findByGlob, type Engine } from './engine.js';
import { likelyModel, listFiles, modelDir, otherSpeechModels, presentModel, type SpeechModel } from './models.js';
import type { PackageManifest } from './manifest.js';
import { runFile } from './proc.js';

// Speech to text, entirely on this computer: drives sherpa-onnx's command-line program with the models its
// package keeps in Data/<id>/models/. A voice detector cuts the recording into sentences first, which keeps
// memory flat however long it is.

/** A stretch of speech, in seconds from the start of the recording. */
export interface Segment {
  start: number;
  end: number;
  text: string;
}

export interface VoiceStatus {
  /** Package that provides speech to text, or null when no enabled catalog has it for this system. */
  id: string | null;
  ready: boolean;
  /** The speech model in use, or the one an install would use. */
  model: string | null;
  /** What an install still has to fetch. Models already on this computer are copied instead. */
  downloadBytes: number;
  /** A usable model was found outside VibeKey. */
  foundHere: boolean;
  /** Until it is ready: speech models of other apps, in formats this one cannot use. */
  others: SpeechModel[];
}

const usesVoice = (m: PackageManifest): boolean => m.launch?.kind === 'view' && m.launch.view === 'voice';
const provider = (engine: Engine): PackageManifest | undefined => {
  const all = engine.listApps().filter((a) => usesVoice(a.manifest));
  return (all.find((a) => a.installed) ?? all[0])?.manifest;
};

/** Read-only: looks for models by name and size, and changes nothing. */
export async function voiceStatus(engine: Engine): Promise<VoiceStatus> {
  const m = provider(engine);
  if (!m) return { id: null, ready: false, model: null, downloadBytes: 0, foundHere: false, others: [] };
  const installed = !!engine.getInstalled(m.id);
  const present = (m.models ?? []).map((s) => presentModel(modelDir(engine.paths, m.id, s), s));
  if (installed && present.every(Boolean)) return { id: m.id, ready: true, model: present.at(-1) ?? null, downloadBytes: 0, foundHere: false, others: [] };
  const found = await listFiles(engine.modelPlaces);
  let downloadBytes = 0;
  let foundHere = false;
  let model: string | null = null;
  for (const [i, spec] of (m.models ?? []).entries()) {
    const here = present[i];
    const elsewhere = here ? null : likelyModel(spec, found);
    if (elsewhere) foundHere = true;
    if (!here && !elsewhere) downloadBytes += spec.size;
    model = here ?? elsewhere ?? spec.name; // the recogniser is the last one listed
  }
  const usable = new Set((m.models ?? []).flatMap((s) => [s, ...(s.alternatives ?? [])]).flatMap((v) => Object.values(v.files).map((f) => f.size)));
  return { id: m.id, ready: false, model, downloadBytes, foundHere, others: otherSpeechModels(found.filter((f) => !usable.has(f.size))) };
}

/** Length of a 16-bit mono PCM WAV in seconds, or null for anything else. */
export function wavSeconds(file: string): number | null {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const head = Buffer.alloc(12);
    if (fs.readSync(fd, head, 0, 12, 0) < 12 || head.toString('latin1', 0, 4) !== 'RIFF' || head.toString('latin1', 8, 12) !== 'WAVE') return null;
    let byteRate = 0;
    const chunk = Buffer.alloc(24);
    for (let pos = 12; pos + 8 <= size; ) {
      const got = fs.readSync(fd, chunk, 0, 24, pos);
      const name = chunk.toString('latin1', 0, 4);
      const length = chunk.readUInt32LE(4);
      if (name === 'fmt ') {
        if (got < 24 || chunk.readUInt16LE(8) !== 1 || chunk.readUInt16LE(10) !== 1 || chunk.readUInt16LE(22) !== 16) return null;
        byteRate = chunk.readUInt32LE(16);
      } else if (name === 'data') return byteRate ? Math.min(length, size - pos - 8) / byteRate : null;
      pos += 8 + length + (length % 2);
    }
    return null;
  } finally {
    fs.closeSync(fd);
  }
}

/** FFmpeg from VibeKey if it is installed there, else from the computer. */
async function ffmpeg(engine: Engine): Promise<string | null> {
  const info = engine.getInstalled('ffmpeg');
  const own = info && findByGlob(engine.resolveAppRoot(info), engine.platform === 'win32' ? '**/ffmpeg.exe' : '**/ffmpeg');
  if (own) return own;
  return runFile('ffmpeg', ['-version'], { timeoutMs: 8000 }).then(() => 'ffmpeg', () => null);
}

const scratch = (engine: Engine, id: string): string => path.join(engine.paths.data, id, '.tmp');

/** A path for a recording that is being worked on. Recordings left by a crash are cleared here after a day. */
export function tempRecording(engine: Engine): string {
  const m = provider(engine);
  if (!m || !engine.getInstalled(m.id)) throw new Error('Speech to text is not set up yet. Install it first.');
  const dir = scratch(engine, m.id);
  fs.mkdirSync(dir, { recursive: true });
  for (const name of fs.readdirSync(dir)) {
    const old = path.join(dir, name);
    try {
      if (Date.now() - fs.statSync(old).mtimeMs > 24 * 3600_000) fs.rmSync(old, { force: true });
    } catch {
      /* in use or just removed */
    }
  }
  return path.join(dir, `${randomBytes(6).toString('hex')}.wav`);
}

export interface TranscribeOptions {
  /** The length is known and listening starts. */
  onStart?: (seconds: number) => void;
  /** Text arrives in bursts of a few minutes of speech: the program buffers what it prints. */
  onSegment?: (s: Segment, total: number) => void;
  signal?: AbortSignal;
  /** How the speech program is started; replaced in tests. */
  spawnImpl?: typeof spawn;
}

/** Transcribe a recording. 16-bit mono WAV is read directly; anything else goes through FFmpeg. */
export async function transcribe(engine: Engine, file: string, opts: TranscribeOptions = {}): Promise<{ segments: Segment[]; seconds: number }> {
  const m = provider(engine);
  const info = m && engine.getInstalled(m.id);
  if (!m || !info) throw new Error('Speech to text is not set up yet. Install it first.');
  const [vad, speech] = m.models ?? [];
  if (!vad || !speech || m.launch?.kind !== 'view') throw new Error(`The manifest of ${m.name} does not list a voice detector and a speech model.`);
  for (const s of [vad, speech]) if (!presentModel(modelDir(engine.paths, m.id, s), s)) throw new Error(`${s.name} is missing or incomplete. Install ${m.name} again to repair it.`);
  const program = findByGlob(engine.resolveAppRoot(info), m.launch.path);
  if (!program) throw new Error(`${m.launch.path} was not found. Install ${m.name} again to repair it.`);

  const temp = tempRecording(engine);
  const own = path.dirname(path.resolve(file)) === path.dirname(temp); // already there: the server put it there
  try {
    let wav = temp;
    let seconds = wavSeconds(file);
    if (seconds !== null && own) wav = file;
    if (seconds === null) {
      const converter = await ffmpeg(engine);
      if (!converter) throw new Error('This kind of file needs FFmpeg. Install FFmpeg from Discover, then try again.');
      try {
        // `file` only: a playlist must not make FFmpeg fetch something from the network.
        await runFile(converter, ['-nostdin', '-v', 'error', '-protocol_whitelist', 'file', '-i', file, '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', '-f', 'wav', '-bitexact', '-y', temp], { timeoutMs: 60 * 60_000 });
        seconds = wavSeconds(temp);
      } catch {
        seconds = null;
      }
      if (seconds === null) throw new Error('No sound could be read from this file.');
    } else if (!own) await fs.promises.copyFile(file, temp);
    if (seconds < 0.1) return { segments: [], seconds };
    opts.onStart?.(seconds);
    return { segments: await recognise(program, path.join(engine.paths.data, m.id), [vad.folder, Object.keys(vad.files)[0]!], speech.folder, path.basename(wav), seconds, opts), seconds };
  } finally {
    fs.rmSync(temp, { force: true, maxRetries: 5, retryDelay: 100 });
  }
}

const LINE = /^\s*([\d.]+) -- ([\d.]+):(.*)$/;

function recognise(program: string, dataDir: string, vad: [folder: string, file: string], speech: string, wav: string, seconds: number, opts: TranscribeOptions): Promise<Segment[]> {
  // Started in the data folder with relative paths: the program does not cope with every character a root may contain.
  const args = [
    `--silero-vad-model=models/${vad[0]}/${vad[1]}`,
    ...['encoder', 'decoder', 'joiner'].map((part) => `--${part}=models/${speech}/${part}.int8.onnx`),
    `--tokens=models/${speech}/tokens.txt`,
    '--model-type=nemo_transducer',
    `--num-threads=${Math.min(8, Math.max(1, Math.floor(os.cpus().length / 2)))}`,
    `.tmp/${wav}`,
  ];
  return new Promise((resolve, reject) => {
    const child = (opts.spawnImpl ?? spawn)(program, args, { cwd: dataDir, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, ...(opts.signal ? { signal: opts.signal } : {}) }) as ChildProcessByStdio<null, Readable, Readable>;
    const segments: Segment[] = [];
    let pending = '';
    let log = '';
    const line = (text: string) => {
      const hit = LINE.exec(text);
      const words = hit?.[3]!.trim();
      if (!hit || !words) return;
      const s = { start: Number(hit[1]), end: Number(hit[2]), text: words };
      segments.push(s);
      opts.onSegment?.(s, seconds);
    };
    child.stdout.setEncoding('utf8').on('data', (d: string) => {
      const lines = (pending + d).split(/\r?\n/);
      pending = lines.pop() ?? '';
      lines.forEach(line);
    });
    child.stderr.setEncoding('utf8').on('data', (d: string) => (log = (log + d).slice(-2000)));
    child.on('error', (e) => reject(opts.signal?.aborted ? new Error('Stopped.') : e));
    child.on('close', (code) => {
      line(pending);
      if (code === 0) resolve(segments);
      else reject(new Error(`The speech program failed (exit code ${code}): ${log.trim().split('\n').slice(-3).join(' ')}`));
    });
  });
}
