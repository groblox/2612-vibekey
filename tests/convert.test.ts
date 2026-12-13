import fs from 'node:fs';
import path from 'node:path';
import { chromium, expect as pw } from '@playwright/test';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runCli } from '../src/cli.js';
import { Converter, extensionOf, KINDS, safeName, TOOLS, type RunTool } from '../src/core/convert.js';
import type { Engine } from '../src/core/engine.js';
import { expandPlaceholders, forPlatform, validateManifest } from '../src/core/manifest.js';
import { programDir } from '../src/core/paths.js';
import { startServer } from '../src/server/server.js';
import { cleanupTmp, makeEngine, makeRoot, releaseManifest, tmpDir } from './helpers/env.js';
import { MockGithub } from './helpers/mockgithub.js';
import { makeZip } from './helpers/zip.js';

const mock = new MockGithub();
const PROGRAMS: Record<string, string[]> = { imagemagick: ['magick.exe'], ffmpeg: ['bin/ffmpeg.exe'], pandoc: ['pandoc.exe'], libreoffice: ['program/soffice.exe'], calibre: ['ebook-convert.exe', 'app/bin/pdftoppm.exe'] };
const manifests = Object.entries(PROGRAMS).map(([id, files]) => releaseManifest({ id, name: id[0]!.toUpperCase() + id.slice(1), repo: `acme/${id}`, asset: { pattern: '*.zip' }, launch: { kind: 'exe', path: files[0]! } }));

beforeAll(async () => {
  await mock.start();
  for (const [id, files] of Object.entries(PROGRAMS)) mock.add({ full_name: `acme/${id}`, releases: [{ tag: 'v1', assets: [{ name: `${id}.zip`, data: makeZip([{ name: 'LICENSE', data: 'x' }, ...files.map((name) => ({ name, data: 'MZ' }))]) }] }] });
});
afterAll(async () => {
  await mock.stop();
  cleanupTmp();
});

async function setup(ids: string[] = Object.keys(PROGRAMS)): Promise<Engine> {
  const e = makeEngine(makeRoot(manifests), mock, { platform: 'win32', arch: 'x64' });
  for (const id of ids) await e.install(id);
  return e;
}

const ABOUT = 'Duration: 00:00:10.00, start\n  Stream #0:0(und): Video: h264 (High)\n  Stream #0:1(und): Audio: aac (LC)\n';
type Call = { tool: string; args: string[] };
/** Stands in for the tools: writes where each of them would. */
function fake(calls: Call[], over: (c: Call, cwd: string) => void | Promise<void> | 'ok' = () => undefined): RunTool {
  return async (file, args, { cwd, onText }) => {
    const call = { tool: path.basename(file).replace(/\.exe$/, ''), args };
    calls.push(call);
    if (call.tool === 'ffmpeg' && args.at(-1) === '-') return ABOUT;
    if ((await over(call, cwd)) === 'ok') return '';
    onText?.('out_time_us=5000000\nprogress=continue\n');
    const to = call.tool === 'soffice' ? `in.${args[args.indexOf('--convert-to') + 1]!.split(':')[0]}` : args.find((a) => /[\\/]out\.[a-z0-9.]+$/.test(a))!;
    fs.writeFileSync(path.resolve(cwd, to), `made by ${call.tool}`);
    return '';
  };
}
const source = (name: string, data = 'data'): string => {
  const f = path.join(tmpDir(), name);
  fs.writeFileSync(f, data);
  return f;
};
const go = (c: Converter, file: string, to: string, opts = {}) => c.convert(file, path.basename(file), to, opts);

describe('which conversions are offered', () => {
  it('names what has to be installed first, and nothing once it is there', async () => {
    const e = await setup(['pandoc']);
    const c = new Converter(e);
    const needs = (from: string, to: string) => c.targets(from).find((t) => t.to === to)?.needs;
    expect(needs('heic', 'jpg')).toEqual(['imagemagick']);
    expect(needs('docx', 'pdf')).toEqual(['libreoffice']);
    expect(needs('md', 'pdf')).toEqual(['libreoffice']); // Pandoc is the other half, and is here
    expect(needs('md', 'docx')).toEqual([]);
    expect(needs('docx', 'odt')).toEqual([]); // LibreOffice would do it too, but is not installed
    expect(needs('zip', 'tar.gz')).toEqual([]);
    await expect(go(c, source('a.heic'), 'jpg')).rejects.toThrow('This needs Imagemagick, which is not installed.');
  });

  it('does not offer a file its own format, or tools this system has no build of', async () => {
    const c = new Converter(await setup([]));
    const to = (x: string) => c.targets(x).map((t) => t.to);
    for (const x of ['jpeg', 'jpg', 'jfif']) expect(to(x)).not.toContain('jpg');
    expect(to('tgz')).toEqual(['zip']);
    expect(to('exe')).toEqual([]);
    expect(to('')).toEqual([]);
    const bare = new Converter(makeEngine(makeRoot([]), mock, { platform: 'win32' }));
    expect(bare.targets('jpg')).toEqual([]);
    // An Intel Mac has no ImageMagick build; the system's own tool covers the usual pictures.
    const mac = new Converter(makeEngine(makeRoot([]), mock, { platform: 'darwin', arch: 'x64' }));
    expect(mac.targets('heic').map((t) => t.to)).toEqual(['jpg', 'png', 'tiff', 'bmp', 'gif', 'pdf'].sort((a, b) => ['jpg', 'png', 'gif', 'tiff', 'bmp', 'pdf'].indexOf(a) - ['jpg', 'png', 'gif', 'tiff', 'bmp', 'pdf'].indexOf(b)));
    expect(mac.targets('svg')).toEqual([]);
  });

  it('every file type of every kind can become something', async () => {
    const { targets } = new Converter(await setup([])).table();
    for (const x of Object.values(KINDS).flat()) expect(targets[x], x).not.toHaveLength(0);
  });

  it('uses tools that the starter catalog has for Windows and both Macs', () => {
    const { entries } = JSON.parse(fs.readFileSync(path.join(programDir(), 'Catalog', 'starter.json'), 'utf8')) as { entries: { id: string }[] };
    for (const id of Object.keys(TOOLS)) {
      const m = validateManifest(entries.find((x) => x.id === id)).manifest!;
      expect(forPlatform(m, 'win32', 'x64'), id).toBeTruthy();
      expect(forPlatform(m, 'darwin', 'arm64'), id).toBeTruthy();
      if (id !== 'imagemagick') expect(forPlatform(m, 'darwin', 'x64'), id).toBeTruthy();
    }
  });
});

describe('converting', () => {
  it('puts the result under the original name and never replaces a file', async () => {
    const calls: Call[] = [];
    const c = new Converter(await setup(), fake(calls));
    const out = tmpDir();
    const file = source('-y Sommer é.jpeg');
    expect(await go(c, file, 'png', { outDir: out })).toBe(path.join(out, '-y Sommer é.png'));
    expect(await go(c, file, 'png', { outDir: out })).toBe(path.join(out, '-y Sommer é 2.png'));
    // The tool only ever sees a name VibeKey made up.
    expect(calls.flatMap((x) => x.args).join(' ')).not.toContain('Sommer');
    expect(fs.existsSync(file)).toBe(true);
    expect(fs.readdirSync(path.join(c.outDir, '.tmp'))).toEqual([]);
  });

  it('goes through a second format when no tool does it in one step', async () => {
    const calls: Call[] = [];
    const c = new Converter(await setup(), fake(calls));
    expect(path.basename(await go(c, source('notes.md'), 'pdf'))).toBe('notes.pdf');
    expect(calls.map((x) => x.tool)).toEqual(['pandoc', 'soffice']);
    expect(calls[1]!.args.at(-1)).toMatch(/out\.docx$/);
    expect(calls[0]!.args).toContain('--sandbox');
  });

  it('collects several results in a folder, in order', async () => {
    const c = new Converter(await setup(), fake([], (call, cwd) => {
      if (call.tool === 'pdftoppm') for (const n of [1, 2, 10]) fs.writeFileSync(path.join(cwd, `page-${n}.jpg`), `${n}`);
      else if (call.tool === 'soffice') for (const s of ['Plan', 'Costs']) fs.writeFileSync(path.join(cwd, `in-${s}.csv`), s);
      return 'ok';
    }));
    const pages = await go(c, source('book.pdf'), 'jpg');
    expect(fs.readdirSync(pages).sort()).toEqual(['book 1.jpg', 'book 2.jpg', 'book 3.jpg']);
    expect(fs.readFileSync(path.join(pages, 'book 3.jpg'), 'utf8')).toBe('10');
    expect(fs.readdirSync(await go(c, source('money.xlsx'), 'csv')).sort()).toEqual(['money Costs.csv', 'money Plan.csv']);
  });

  it('copies video that only needs another container, and falls back to converting it', async () => {
    const calls: Call[] = [];
    const seen: number[] = [];
    let fail = 2;
    const c = new Converter(await setup(), fake(calls, (x) => {
      if (x.tool === 'ffmpeg' && fail-- > 0) throw new Error('a subtitle that mp4 cannot hold');
    }));
    expect(path.basename(await go(c, source('trip.mkv'), 'mp4', { onProgress: (n: number) => seen.push(n) }))).toBe('trip.mp4');
    const [, first, second, third] = calls.map((x) => x.args.join(' '));
    expect(first).toContain('-c:v copy');
    expect(first).toContain('mov_text');
    expect(second).not.toContain('mov_text');
    expect(third).toContain('libx264');
    expect(seen).toEqual([0.5]);
    for (const x of calls) expect(x.args.join(' ')).toContain('-protocol_whitelist file');
  });

  it('retries LibreOffice with a fresh profile when its own is in use', async () => {
    const calls: Call[] = [];
    let first = true;
    const c = new Converter(await setup(), fake(calls, () => {
      if (first) throw ((first = false), new Error('exit code 1'));
    }));
    await go(c, source('letter.doc'), 'pdf');
    const profiles = calls.map((x) => x.args[0]);
    expect(profiles[0]).toMatch(/^-env:UserInstallation=file:\/\/\/.*libreoffice\/convert$/);
    expect(profiles[1]).not.toBe(profiles[0]);
  });

  it('says so when a tool makes nothing, and when it is stopped', async () => {
    const e = await setup();
    await expect(go(new Converter(e, fake([], () => 'ok')), source('a.epub'), 'mobi')).rejects.toThrow('Nothing came out');
    const stop = new AbortController();
    const c = new Converter(e, fake([], () => (stop.abort(), undefined)));
    await expect(go(c, source('a.png'), 'jpg', { signal: stop.signal })).rejects.toThrow('Stopped.');
    expect(fs.readdirSync(c.outDir)).toEqual(['.tmp']);
  });

  it.skipIf(process.platform === 'linux')('turns one archive into another with the system tar', async () => {
    const c = new Converter(makeEngine(makeRoot([]), mock));
    const zip = path.join(tmpDir(), 'box.zip');
    fs.writeFileSync(zip, makeZip([{ name: 'a/b.txt', data: 'hello' }]));
    const out = await go(c, zip, 'tar.gz');
    expect(path.basename(out)).toBe('box.tar.gz');
    const back = await go(c, out, 'zip');
    expect(path.basename(back)).toBe('box.zip');
    expect(fs.readFileSync(back).includes('a/b.txt')).toBe(true);
  });

  it('makes names every system accepts', () => {
    expect(safeName('../a<b>:c?')).toBe('_a_b__c_');
    expect(safeName('CON')).toBe('file CON');
    expect(safeName('...')).toBe('file');
    expect(safeName('x'.repeat(300))).toHaveLength(120);
    expect(extensionOf('Photo.JPEG')).toBe('jpeg');
  });

  it('gives a manifest its data folder as a file address', () => {
    const data = path.resolve('/tmp/a b');
    expect(expandPlaceholders('-env:X={dataUrl}/profile', { data })).toMatch(/^-env:X=file:\/\/\/.*a%20b\/profile$/);
  });
});

describe('from the command line', () => {
  it('lists formats, names a missing tool, and writes beside the file', async () => {
    const lines: string[] = [];
    const io = { out: (l: string) => void lines.push(l), err: (l: string) => void lines.push(l) };
    const root = makeRoot([]);
    const zip = path.join(tmpDir(), 'box.zip');
    fs.writeFileSync(zip, makeZip([{ name: 'b.txt', data: 'hello' }]));
    expect(await runCli(['convert', zip, '--root', root], io)).toBe(1);
    expect(lines.join()).toContain('Choose a format with --to: tar.gz');
    const song = source('a.wav');
    expect(await runCli(['convert', song, '--to', 'mp3', '--root', makeRoot([releaseManifest({ id: 'ffmpeg' })])], io)).toBe(1);
    expect(lines.join()).toContain('vibekey install ffmpeg');
    if (process.platform === 'linux') return;
    expect(await runCli(['convert', zip, '--to', '.tar.gz', '--root', root], io)).toBe(0);
    expect(fs.existsSync(path.join(path.dirname(zip), 'box.tar.gz'))).toBe(true);
  });
});

describe('the page', () => {
  it('installs what is missing, converts several files, and hands them over', async () => {
    const e = await setup(['ffmpeg']);
    const calls: Call[] = [];
    const opened: string[] = [];
    let hold: (() => void) | undefined;
    const convertRun = fake(calls, async (c, cwd) => {
      if (fs.readFileSync(path.join(cwd, '..', fs.readdirSync(path.join(cwd, '..')).find((n) => n.startsWith('in.'))!), 'utf8') === 'bad') throw new Error('magick could not convert this file: no such luck');
      if (c.tool === 'ffmpeg') await new Promise<void>((r) => (hold = r));
    });
    const srv = await startServer({ engine: e, port: 0, convertRun, launchCtx: { spawner: (_f, args) => (opened.push(...args), undefined) } });
    const browser = await chromium.launch().catch(() => chromium.launch({ channel: 'msedge' }));
    try {
      const page = await browser.newPage();
      const problems: string[] = [];
      page.on('pageerror', (x) => problems.push(x.message));
      await page.goto(`${srv.url}/#/convert`);
      await page.setInputFiles('#convert-input', [
        { name: 'één.heic', mimeType: 'image/heic', buffer: Buffer.from('ok') },
        { name: 'two.png', mimeType: 'image/png', buffer: Buffer.from('bad') },
        { name: 'clip.mov', mimeType: 'video/quicktime', buffer: Buffer.from('ok') },
        { name: 'setup.exe', mimeType: '', buffer: Buffer.from('ok') },
      ]);
      await pw(page.getByText('VibeKey cannot convert setup.exe')).toBeVisible();
      await pw(page.locator('#to-Pictures')).toHaveValue('jpg');
      await pw(page.locator('#to-Video')).toHaveValue('mp4');
      await page.locator('#to-Pictures').selectOption('webp');
      await page.getByRole('button', { name: 'Install Imagemagick, about 12 MB' }).click();
      await page.getByRole('button', { name: 'Convert 3 files' }).click();

      await pw(page.locator('.file.working .name')).toHaveText('clip.mov');
      await pw(page.locator('#convert-bar')).toBeVisible();
      expect((await fetch(`${srv.url}/api/convert?name=a.png&to=jpg`, { method: 'POST', headers: { 'x-vibekey': '1' }, body: 'x' })).status).toBe(409);
      await expect.poll(() => !!hold).toBe(true);
      hold!();
      await pw(page.locator('.file.done')).toHaveCount(2);
      await pw(page.locator('.file.failed')).toContainText('no such luck');
      const saved = page.waitForEvent('download');
      await page.locator('.file.done', { hasText: 'één.webp' }).getByRole('link').click();
      expect((await saved).suggestedFilename()).toBe('één.webp');
      expect(fs.readdirSync(path.join(e.paths.data, 'converted')).sort()).toEqual(['.tmp', 'clip.mp4', 'één.webp'].sort());

      await page.getByRole('button', { name: 'Open results' }).click();
      await expect.poll(() => opened).toEqual([path.join(e.paths.data, 'converted')]);
      await page.getByRole('button', { name: 'Clear finished' }).click();
      await pw(page.locator('.file')).toHaveCount(1);
      expect(problems).toEqual([]);

      for (const bad of ['..%2Fconfig.json', '.tmp', 'none.png']) expect((await fetch(`${srv.url}/api/converted/${bad}`)).status, bad).toBe(404);
      expect((await fetch(`${srv.url}/api/convert?name=a.png&to=exe`, { method: 'POST', headers: { 'x-vibekey': '1' }, body: 'x' })).status).toBe(400);
      expect((await fetch(`${srv.url}/api/convert?name=a.png&to=jpg`, { method: 'POST', body: 'x' })).status).toBe(403);
    } finally {
      await browser.close();
      await srv.close();
    }
  });
});
