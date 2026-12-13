import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Engine } from '../src/core/engine.js';
import { launchApp } from '../src/core/launch.js';
import { assertManifest, validateManifest } from '../src/core/manifest.js';
import { listFiles, modelPlaces, otherSpeechModels } from '../src/core/models.js';
import { programDir } from '../src/core/paths.js';
import { transcribe, voiceStatus, wavSeconds, type TranscribeOptions } from '../src/core/voice.js';
import { startServer } from '../src/server/server.js';
import { cleanupTmp, makeEngine, makeRoot, tmpDir } from './helpers/env.js';
import { MockGithub } from './helpers/mockgithub.js';
import { makeTar } from './helpers/tar.js';
import { makeZip } from './helpers/zip.js';

const mock = new MockGithub();
const sha = (b: Buffer): string => createHash('sha256').update(b).digest('hex');
const spec = (files: Record<string, string>) => Object.fromEntries(Object.entries(files).map(([n, d]) => [n, { size: Buffer.byteLength(d), sha256: sha(Buffer.from(d)) }]));

const ULTRA = { 'encoder.int8.onnx': 'ultra-encoder', 'decoder.int8.onnx': 'ultra-dec', 'joiner.int8.onnx': 'ultra-join', 'tokens.txt': 'tokens' };
const V3 = { 'encoder.int8.onnx': 'v3-encoder', 'decoder.int8.onnx': 'v3-dec', 'joiner.int8.onnx': 'v3-join', 'tokens.txt': 'tokens' };
const program = makeZip([{ name: 'engine/' }, { name: 'engine/bin/listen.exe', data: 'MZ' }]);
const vad = Buffer.from('vad-data');
const archive = makeTar([{ name: 'ultra/' }, ...Object.entries(ULTRA).map(([n, data]) => ({ name: `ultra/${n}`, data })), { name: 'ultra/README.md', data: 'not kept' }]);

beforeAll(async () => {
  await mock.start();
  mock.add({ full_name: 'acme/voice', releases: [{ tag: 'v1', assets: [{ name: 'engine.zip', data: program }, { name: 'vad.onnx', data: vad }, { name: 'ultra.tar', data: archive }, { name: 'broken.tar', data: makeTar([{ name: 'x/' }, { name: 'x/tokens.txt', data: 'tokens' }]) }] }] });
});
afterAll(async () => {
  await mock.stop();
  cleanupTmp();
});
beforeEach(() => void (mock.log.length = 0));

const asset = (name: string) => `${mock.base}/download/acme/voice/v1/${name}`;
const manifest = (speech: Record<string, unknown> = {}) => ({
  id: 'voice-to-text',
  name: 'Voice to text',
  description: 'Speech to text',
  category: 'Productivity',
  type: 'download',
  url: asset('engine.zip'),
  version: '1.0',
  sha256: sha(program),
  launch: { kind: 'view', view: 'voice', path: '**/listen.exe' },
  models: [
    { name: 'Detector', folder: 'silero', url: asset('vad.onnx'), size: vad.length, sha256: sha(vad), files: { 'vad.onnx': { size: vad.length, sha256: sha(vad) } } },
    { name: 'Ultra', folder: 'parakeet', url: asset('ultra.tar'), size: archive.length, sha256: sha(archive), files: spec(ULTRA), alternatives: [{ name: 'V3', files: spec(V3) }], ...speech },
  ],
});
const engineWith = (places: string[] = [], m: unknown = manifest()): Engine => makeEngine(makeRoot([m]), mock, { modelPlaces: places });
const fetched = (name: string) => mock.log.some((l) => l.url.includes(name));
const modelFile = (e: Engine, name: string) => path.join(e.paths.data, 'voice-to-text', 'models', 'parakeet', name);

function folderWith(files: Record<string, string>, ...at: string[]): string {
  const base = tmpDir();
  const dir = path.join(base, ...at);
  fs.mkdirSync(dir, { recursive: true });
  for (const [n, d] of Object.entries(files)) fs.writeFileSync(path.join(dir, n), d);
  return base;
}

describe('models in a manifest', () => {
  it('validates folders, hashes, sizes and alternatives', () => {
    expect(validateManifest(manifest()).errors).toEqual([]);
    for (const bad of [{ folder: '../x' }, { folder: 'a/b' }, { url: 'http://example.org/x.tar' }, { sha256: 'x' }, { size: 0 }, { files: {} }, { files: { '../a': { size: 1, sha256: 'a'.repeat(64) } } }, { alternatives: [{ name: 'V3', files: spec({ other: 'x' }) }] }]) {
      expect(validateManifest(manifest(bad)).ok, JSON.stringify(bad)).toBe(false);
    }
    expect(validateManifest({ ...manifest(), launch: { kind: 'view', view: 'settings', path: 'x' } }).ok).toBe(false);
  });

  it('downloads what is missing, checks it, and keeps only the listed files', async () => {
    const e = engineWith();
    expect(await voiceStatus(e)).toMatchObject({ ready: false, foundHere: false, model: 'Ultra', downloadBytes: vad.length + archive.length });
    await e.install('voice-to-text');
    expect(fs.readdirSync(path.dirname(modelFile(e, 'x'))).sort()).toEqual(Object.keys(ULTRA).sort());
    expect(fs.readFileSync(modelFile(e, 'encoder.int8.onnx'), 'utf8')).toBe('ultra-encoder');
    expect(await voiceStatus(e)).toMatchObject({ ready: true, model: 'Ultra', downloadBytes: 0 });
    expect((await e.health()).healthy).toBe(true);
  });

  it('copies a model another app already has, whatever it is called there, instead of downloading it', async () => {
    const renamed = Object.fromEntries(Object.entries(ULTRA).map(([, d], i) => [`blob${i}`, d]));
    const place = folderWith(renamed, 'models--someone--parakeet', 'blobs');
    const e = engineWith([place]);
    expect(await voiceStatus(e)).toMatchObject({ foundHere: true, model: 'Ultra', downloadBytes: vad.length });
    await e.install('voice-to-text');
    expect(fetched('ultra.tar')).toBe(false);
    expect(fs.readFileSync(modelFile(e, 'joiner.int8.onnx'), 'utf8')).toBe('ultra-join');
    expect(fs.existsSync(path.join(place, 'models--someone--parakeet', 'blobs', 'blob0')), 'the original stays').toBe(true);
  });

  it('accepts an alternative version that is already here', async () => {
    const e = engineWith([folderWith(V3, 'app', 'models')]);
    await e.install('voice-to-text');
    expect(fetched('ultra.tar')).toBe(false);
    expect(await voiceStatus(e)).toMatchObject({ ready: true, model: 'V3' });
  });

  it('never trusts a file for its name and size alone', async () => {
    const e = engineWith([folderWith({ ...ULTRA, 'encoder.int8.onnx': 'ULTRA-ENCODER' })]);
    await e.install('voice-to-text');
    expect(fetched('ultra.tar')).toBe(true);
    expect(fs.readFileSync(modelFile(e, 'encoder.int8.onnx'), 'utf8')).toBe('ultra-encoder');
  });

  it('fails cleanly on a download that does not match, and leaves the program uninstalled', async () => {
    for (const [bad, message] of [[{ sha256: 'a'.repeat(64) }, /SHA-256 mismatch for Ultra/], [{ url: asset('broken.tar'), sha256: sha(makeTar([{ name: 'x/' }, { name: 'x/tokens.txt', data: 'tokens' }])) }, /does not contain the expected encoder/]] as const) {
      const e = engineWith([], manifest(bad));
      await expect(e.install('voice-to-text')).rejects.toThrow(message);
      expect(e.getInstalled('voice-to-text')).toBeNull();
      expect(fs.existsSync(modelFile(e, 'tokens.txt'))).toBe(false);
      expect(fs.readdirSync(e.paths.staging)).toEqual([]);
    }
  });

  it('says so before downloading when the drive is too full', async () => {
    const huge = { ...spec(ULTRA), 'encoder.int8.onnx': { size: 2 ** 52, sha256: 'a'.repeat(64) } };
    await expect(engineWith([], manifest({ files: huge, alternatives: [] })).install('voice-to-text')).rejects.toThrow(/Ultra needs about \d+ MB of free space/);
    expect(fetched('ultra.tar')).toBe(false);
  });

  it('reports a damaged model, repairs it on install, and deletes it on uninstall', async () => {
    const e = engineWith();
    await e.install('voice-to-text');
    fs.writeFileSync(modelFile(e, 'encoder.int8.onnx'), 'cut');
    const broken = await e.health();
    expect(broken.healthy).toBe(false);
    expect(JSON.stringify(broken.apps)).toContain('Ultra is missing or incomplete');
    await e.install('voice-to-text');
    expect((await e.health()).healthy).toBe(true);
    expect((await e.remove('voice-to-text')).message).toContain('and its downloaded models');
    expect(fs.existsSync(path.join(e.paths.data, 'voice-to-text', 'models'))).toBe(false);
  });
});

describe('finding speech models', () => {
  it('looks only in known folders, and honours the Hugging Face settings', () => {
    const home = path.resolve('/home/me');
    expect(modelPlaces({ HF_HOME: path.resolve('/hf') }, 'win32', home)[0]).toBe(path.join(path.resolve('/hf'), 'hub'));
    for (const p of modelPlaces({}, 'darwin', home)) expect(p.startsWith(home + path.sep)).toBe(true);
  });

  it('names the models of other apps', () => {
    const MB = 1024 ** 2;
    const at = (...p: string[]) => path.join(path.resolve('/c'), ...p);
    const got = otherSpeechModels([
      { path: at('.cache', 'whisper', 'base.pt'), size: 139 * MB },
      { path: at('x', 'ggml-large-v3-turbo.bin'), size: 1500 * MB },
      { path: at('hub', 'models--Systran--faster-whisper-small', 'blobs', 'abc'), size: 460 * MB },
      { path: at('hub', 'models--Systran--faster-whisper-small', 'snapshots', '1', 'model.bin'), size: 460 * MB },
      { path: at('hub', 'models--org--llama', 'blobs', 'abc'), size: 4000 * MB },
      { path: at('com.pais.handy', 'models', 'parakeet-tdt-0.6b-v3-int8', 'encoder.onnx'), size: 650 * MB },
      { path: at('Downloads', 'whispering-woods.zip'), size: 50 * MB },
    ]);
    expect(got.map((m) => m.name)).toEqual(['Whisper large-v3-turbo', 'parakeet-tdt-0.6b-v3-int8', 'faster-whisper-small', 'Whisper base']);
    expect(got[2]!.size).toBe(460 * MB);
  });

  it('stops at its limits', async () => {
    const place = folderWith({ a: '1', b: '2', c: '3' }, 'one', 'two');
    expect(await listFiles([place], { depth: 1 })).toEqual([]);
    expect(await listFiles([place], { depth: 2 })).toHaveLength(3);
    expect((await listFiles([place], { entries: 4 })).length).toBeLessThan(3);
    expect(await listFiles([path.join(place, 'absent')])).toEqual([]);
  });
});

function wav(seconds: number, { channels = 1, extra = false } = {}): Buffer {
  const data = Buffer.alloc(seconds * 32000 * channels);
  const h = Buffer.alloc(36);
  h.write('RIFF', 0);
  h.write('WAVEfmt ', 8);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(channels, 22);
  h.writeUInt32LE(16000, 24);
  h.writeUInt32LE(32000 * channels, 28);
  h.writeUInt16LE(2 * channels, 32);
  h.writeUInt16LE(16, 34);
  const chunk = (name: string, body: Buffer) => {
    const head = Buffer.alloc(8);
    head.write(name, 0);
    head.writeUInt32LE(body.length, 4);
    return Buffer.concat([head, body]);
  };
  return Buffer.concat([h, ...(extra ? [chunk('LIST', Buffer.alloc(6))] : []), chunk('data', data)]);
}

/** Stands in for the speech program: prints what the real one prints, and notes how it was called. */
const fake = (script: string, calls: { args: string[]; cwd: string }[] = []): TranscribeOptions['spawnImpl'] =>
  ((_file: string, args: string[], opts: { cwd: string }) => {
    calls.push({ args, cwd: opts.cwd });
    return spawn(process.execPath, ['-e', script], opts);
  }) as never;
const TALK = `console.log('0.294 -- 4.108: Grüße, folks.\\nnoise\\n5.030 -- 6.500:\\n6.600 -- 9.000: Second line.');`;

describe('transcribing', () => {
  it('reads the length of a WAV and refuses to guess at anything else', () => {
    const dir = tmpDir();
    const len = (b: Buffer) => (fs.writeFileSync(path.join(dir, 'f'), b), wavSeconds(path.join(dir, 'f')));
    expect(len(wav(2))).toBe(2);
    expect(len(wav(2, { extra: true }))).toBe(2);
    expect(len(wav(2, { channels: 2 }))).toBeNull();
    expect(len(wav(1).subarray(0, 30))).toBeNull();
    expect(len(Buffer.from('ID3 an mp3'))).toBeNull();
  });

  it('runs the program in the data folder with relative paths, and removes its copy of the recording', async () => {
    const e = engineWith();
    const file = path.join(tmpDir(), 'über talk.wav');
    fs.writeFileSync(file, wav(10));
    await expect(transcribe(e, file)).rejects.toThrow(/not set up yet/);
    await e.install('voice-to-text');
    const calls: { args: string[]; cwd: string }[] = [];
    const heard: string[] = [];
    const r = await transcribe(e, file, { spawnImpl: fake(TALK, calls), onSegment: (s) => heard.push(s.text) });
    expect(r).toEqual({ seconds: 10, segments: [{ start: 0.294, end: 4.108, text: 'Grüße, folks.' }, { start: 6.6, end: 9, text: 'Second line.' }] });
    expect(heard).toEqual(['Grüße, folks.', 'Second line.']);
    expect(calls[0]!.cwd).toBe(path.join(e.paths.data, 'voice-to-text'));
    expect(calls[0]!.args.join(' ')).toMatch(/--silero-vad-model=models\/silero\/vad\.onnx --encoder=models\/parakeet\/encoder\.int8\.onnx .* \.tmp\/[0-9a-f]+\.wav$/);
    expect(fs.existsSync(file)).toBe(true);
    expect(fs.readdirSync(path.join(e.paths.data, 'voice-to-text', '.tmp'))).toEqual([]);
    await expect(transcribe(e, file, { spawnImpl: fake(`console.error('model is bad'); process.exit(3)`) })).rejects.toThrow(/exit code 3.*model is bad/);
  });

  it('serves the page and the CLI says where it is', async () => {
    const e = engineWith();
    await e.install('voice-to-text');
    expect((await launchApp(e, 'voice-to-text', { dryRun: true, serverBase: 'http://127.0.0.1:1' })).url).toBe('http://127.0.0.1:1/#/voice');
    await expect(launchApp(e, 'voice-to-text', { dryRun: true })).rejects.toThrow(/vibekey transcribe/);
  });

  it('over HTTP: one at a time, can be stopped, and leaves no recording behind', async () => {
    const e = engineWith();
    await e.install('voice-to-text');
    let script = TALK;
    const srv = await startServer({ engine: e, port: 0, voiceSpawn: ((f: string, a: string[], o: { cwd: string }) => fake(script)!(f, a, o as never)) as never });
    const send = (body: Buffer, headers: Record<string, string> = { 'x-vibekey': '1' }) => fetch(`${srv.url}/api/transcribe`, { method: 'POST', headers, body: new Uint8Array(body) });
    const job = async (id: string) => (await fetch(`${srv.url}/api/jobs/${id}`)).json();
    const finished = async (id: string) => {
      await expect.poll(async () => (await job(id)).status, { timeout: 10_000 }).not.toBe('running');
      return job(id);
    };
    try {
      expect((await send(wav(10), {})).status).toBe(403);
      expect((await send(Buffer.alloc(0))).status).toBe(400);
      const first = await finished((await (await send(wav(10))).json()).id);
      expect(first).toMatchObject({ status: 'done', transcript: { seconds: 10, segments: [{ text: 'Grüße, folks.' }, { text: 'Second line.' }] } });

      script = 'setTimeout(() => {}, 60000)';
      const slow = await (await send(wav(10))).json();
      expect((await send(wav(1))).status).toBe(409);
      expect((await (await fetch(`${srv.url}/api/state`)).json()).jobs).toEqual([]);
      await fetch(`${srv.url}/api/transcribe-stop/${slow.id}`, { method: 'POST', headers: { 'x-vibekey': '1' } });
      expect(await finished(slow.id)).toMatchObject({ status: 'error', error: 'Stopped.' });
      await expect.poll(() => fs.readdirSync(path.join(e.paths.data, 'voice-to-text', '.tmp'))).toEqual([]);
      script = TALK;
      expect((await send(wav(1))).status).toBe(202);
    } finally {
      await srv.close();
    }
  });
});

it('the shipped entry lists the files the program is started with', () => {
  const { entries } = JSON.parse(fs.readFileSync(path.join(programDir(), 'Catalog', 'starter.json'), 'utf8')) as { entries: { id: string }[] };
  const m = assertManifest(entries.find((x) => x.id === 'voice-to-text'));
  expect(m.models?.map((s) => s.folder)).toEqual(['silero', 'parakeet']);
  for (const v of [m.models![1]!, ...m.models![1]!.alternatives!]) expect(Object.keys(v.files).sort()).toEqual(Object.keys(ULTRA).sort());
});
