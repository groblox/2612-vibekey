import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, expect as pw } from '@playwright/test';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runCli } from '../src/cli.js';
import type { Engine } from '../src/core/engine.js';
import { jpegOrientation, parseBoxes, Pictures } from '../src/core/picture.js';
import { setupStatus } from '../src/core/viewapp.js';
import { startServer } from '../src/server/server.js';
import { cleanupTmp, makeEngine, makeRoot, tmpDir } from './helpers/env.js';
import { MockGithub } from './helpers/mockgithub.js';
import { makeZip } from './helpers/zip.js';

const mock = new MockGithub();
const sha = (b: Buffer): string => createHash('sha256').update(b).digest('hex');
const program = makeZip([{ name: 'llama/' }, { name: 'llama/llama-server.exe', data: 'MZ' }]);
const reader = Buffer.from('image reader');
const model = Buffer.from('language model');
const file = (b: Buffer) => ({ size: b.length, sha256: sha(b) });
const asset = (name: string) => `${mock.base}/download/acme/picture/v1/${name}`;
const manifest = () => ({
  id: 'picture-id',
  name: 'Picture ID',
  description: 'Says what is in a picture',
  category: 'Productivity',
  type: 'download',
  url: asset('llama.zip'),
  version: 'b1',
  sha256: sha(program),
  launch: { kind: 'view', view: 'picture', path: '**/llama-server.exe' },
  models: [
    { name: 'Reader', folder: 'reader', url: asset('mmproj.gguf'), ...file(reader), files: { 'mmproj.gguf': file(reader) } },
    { name: 'Model', folder: 'qwen', url: asset('model.gguf'), ...file(model), files: { 'model.gguf': file(model) }, alternatives: [{ name: 'Model (Q8)', files: { 'model.gguf': file(Buffer.from('a larger one')) } }] },
  ],
});

beforeAll(async () => {
  await mock.start();
  mock.add({ full_name: 'acme/picture', releases: [{ tag: 'v1', assets: [{ name: 'llama.zip', data: program }, { name: 'mmproj.gguf', data: reader }, { name: 'model.gguf', data: model }] }] });
});
afterAll(async () => {
  await mock.stop();
  cleanupTmp();
});

const children: { exitCode: number | null; signalCode: string | null }[] = [];
const fake = ((_file: string, args: string[], options: object) => {
  const child = spawn(process.execPath, [fileURLToPath(new URL('./helpers/fakellama.mjs', import.meta.url)), ...args], options);
  children.push(child);
  return child;
}) as unknown as typeof spawn;
const running = () => children.filter((c) => c.exitCode === null && c.signalCode === null).length;

async function setup(): Promise<{ engine: Engine; data: string; starts: () => string[][] }> {
  const engine = makeEngine(makeRoot([manifest()]), mock);
  await engine.install('picture-id');
  const data = path.join(engine.paths.data, 'picture-id');
  return { engine, data, starts: () => fs.readFileSync(path.join(data, 'starts.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as string[]) };
}
const picture = (bytes: Buffer = Buffer.from([0xff, 0xd8, 0xff, 1, 2, 3])): string => {
  const f = path.join(tmpDir(), 'cat.jpg');
  fs.writeFileSync(f, bytes);
  return f;
};

describe('reading what the model says', () => {
  it('turns its boxes into parts of the picture, once each, also from unfinished text', () => {
    expect(parseBoxes('[{"bbox_2d":[100,250,500,750]},{"bbox_2d":[100,250,500,750]},{"bbox_2d": [900, 800, 600, 1200]},{"bbox_2d":[5,5,5,5]},{"bbox_2d":[1,2,')).toEqual([[0.1, 0.25, 0.5, 0.75], [0.6, 0.8, 0.9, 1]]);
    expect(parseBoxes('[]')).toEqual([]);
  });

  it('sees how the camera was held', () => {
    const exif = (order: 'II' | 'MM', value: number) => {
      const b = Buffer.alloc(40);
      b.set([0xff, 0xd8, 0xff, 0xe1], 0);
      b.write('Exif\0\0', 6, 'latin1');
      b.write(order, 12, 'latin1');
      const le = order === 'II';
      const u16 = (at: number, v: number) => (le ? b.writeUInt16LE(v, at) : b.writeUInt16BE(v, at));
      if (le) b.writeUInt32LE(8, 16);
      else b.writeUInt32BE(8, 16);
      u16(20, 1);
      u16(22, 0x0112);
      u16(30, value);
      return b;
    };
    expect([jpegOrientation(exif('II', 6)), jpegOrientation(exif('MM', 3)), jpegOrientation(exif('II', 1)), jpegOrientation(Buffer.from('nothing'))]).toEqual([6, 3, 1, 1]);
    expect(jpegOrientation(exif('II', 6).subarray(0, 21))).toBe(1);
  });
});

describe('asking about a picture', () => {
  it('downloads the model once, and keeps the program for the next question', async () => {
    const { engine, starts } = await setup();
    expect(await setupStatus(engine, 'picture')).toMatchObject({ ready: true, model: 'Model', downloadBytes: 0 });
    const p = new Pictures(engine, { spawnImpl: fake });
    const heard: string[] = [];
    expect(await p.ask(picture(), { kind: 'name' }, { onText: (t) => heard.push(t) })).toEqual({ text: 'Tabby cat (6 bytes)' });
    expect(heard).toContain('Tabby');
    expect((await p.ask(picture(), { kind: 'ask', text: 'How old?' })).text).toContain('You asked: How old?');
    expect(await p.ask(picture(), { kind: 'find', text: 'cat "x"' })).toEqual({ text: '', boxes: [[0.1, 0.25, 0.5, 0.75]] });
    expect(starts()).toHaveLength(1);
    expect(starts()[0]).toEqual(expect.arrayContaining(['models/qwen/model.gguf', 'models/reader/mmproj.gguf', '--offline']));
    expect(starts()[0]!.join(' ')).toContain('--host 127.0.0.1');
    await p.close();
    expect(running()).toBe(0);
  });

  it('goes on with the processor alone when the graphics card fails, and says why when that fails too', async () => {
    const { engine, data, starts } = await setup();
    fs.writeFileSync(path.join(data, 'no-graphics'), '');
    const p = new Pictures(engine, { spawnImpl: fake });
    expect((await p.ask(picture(), { kind: 'name' })).text).toContain('Tabby');
    expect(starts().map((a) => a.includes('--no-mmproj-offload'))).toEqual([false, true]);
    await p.close();
    fs.writeFileSync(path.join(data, 'broken'), '');
    await expect(p.ask(picture(), { kind: 'name' })).rejects.toThrow('The model program stopped: cannot load the model');
  });

  it('frees the memory after a while, and stops when asked', async () => {
    const { engine, data } = await setup();
    const p = new Pictures(engine, { spawnImpl: fake, keepMs: 100 });
    await p.ask(picture(), { kind: 'name' });
    await expect.poll(running).toBe(0);
    fs.writeFileSync(path.join(data, 'slow'), '');
    const stop = new AbortController();
    await expect(p.ask(picture(), { kind: 'name' }, { signal: stop.signal, onText: () => stop.abort() })).rejects.toThrow('Stopped.');
    await p.close();
  });

  it('does not pass on the system converter\'s own words for a file that is not a picture', async () => {
    // A Mac hands anything called .png to sips. Elsewhere there is no sips, which fails just as well.
    const p = new Pictures(makeEngine(makeRoot([manifest()]), mock, { platform: 'darwin' }));
    const notes = path.join(tmpDir(), 'notes.png');
    fs.writeFileSync(notes, 'text');
    await expect(p.prepare(notes)).rejects.toThrow('This is not a picture VibeKey can read.');
  });

  it('explains a missing model, and a file that is not a picture', async () => {
    const { engine, data } = await setup();
    const p = new Pictures(engine, { spawnImpl: fake });
    const text = path.join(tmpDir(), 'a.txt');
    fs.writeFileSync(text, 'hello');
    await expect(p.prepare(text)).rejects.toThrow('not a picture');
    await expect(p.ask(text, { kind: 'name' })).rejects.toThrow('not a picture');
    fs.rmSync(path.join(data, 'models', 'qwen'), { recursive: true });
    await expect(p.ask(picture(), { kind: 'name' })).rejects.toThrow('Model is missing or incomplete');
    const lines: string[] = [];
    expect(await runCli(['identify', picture(), '--root', makeRoot([manifest()])], { out: (l) => lines.push(l), err: (l) => lines.push(l) })).toBe(1);
    expect(lines.join()).toContain('Picture ID is not set up yet');
  });
});

describe('the page', () => {
  it('names a picture, answers, marks what it finds, and lets go of the program to uninstall it', async () => {
    const { engine, data } = await setup();
    const srv = await startServer({ engine, port: 0, pictureSpawn: fake });
    const browser = await chromium.launch().catch(() => chromium.launch({ channel: 'msedge' }));
    try {
      const page = await browser.newPage();
      const problems: string[] = [];
      page.on('pageerror', (x) => problems.push(x.message));
      await page.goto(`${srv.url}/#/picture`);
      const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
      await page.setInputFiles('#picture-input', { name: 'cat.png', mimeType: 'image/png', buffer: png });
      await pw(page.locator('.answer')).toHaveText(/^Tabby cat/);
      await pw(page.locator('.shot img')).toHaveAttribute('alt', 'cat.png');

      await page.fill('#picture-text', 'Is it <b>asleep</b>?');
      await page.keyboard.press('Enter');
      await pw(page.locator('.answer').first()).toContainText('You asked: Is it <b>asleep</b>?');
      await page.fill('#picture-text', 'cat');
      await page.getByRole('button', { name: 'Show where' }).click();
      await pw(page.locator('.answer').first()).toHaveText('1 found.');
      expect(await page.locator('.found').getAttribute('style')).toBe('left:10.00%;top:25.00%;width:40.00%;height:50.00%');

      fs.writeFileSync(path.join(data, 'slow'), '');
      await page.fill('#picture-text', 'And now?');
      await page.getByRole('button', { name: 'Ask', exact: true }).click();
      await pw(page.locator('#picture-live')).toContainText('And now?');
      await page.getByRole('button', { name: 'Stop' }).click();
      await pw(page.locator('#picture-ask')).toBeEnabled();

      // Neither the browser nor VibeKey knows this one, and the picture on the page stays.
      await page.setInputFiles('#picture-input', { name: 'notes.png', mimeType: 'image/png', buffer: Buffer.from('text') });
      await pw(page.locator('.failure')).toHaveText('This is not a picture VibeKey can read.');
      await pw(page.locator('.answer')).toHaveCount(4);
      expect(problems).toEqual([]);

      const post = (p: string, body = 'x') => fetch(`${srv.url}/api/${p}`, { method: 'POST', headers: { 'x-vibekey': '1' }, body });
      expect((await post('picture?ask=')).status).toBe(400);
      await expect.poll(() => fs.readdirSync(path.join(data, '.tmp'))).toEqual([]);
      expect(running()).toBe(1);
      expect((await post('remove/picture-id', '{}')).status).toBe(200);
      expect(running()).toBe(0);
    } finally {
      await browser.close();
      await srv.close();
    }
  });
});
