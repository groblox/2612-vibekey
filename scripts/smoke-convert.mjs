// Real conversions with the real tools: samples are made here, converted to every format offered for them, and
// each result is recognised by its first bytes. Run by `npm run test:install` once the tools are installed, or
// alone against a folder that has them: `node scripts/smoke-convert.mjs <root> [extension…]`.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { crc32, deflateSync } from 'node:zlib';
import { Converter, extensionOf } from '../dist/core/convert.js';
import { Engine } from '../dist/core/engine.js';

const has = (s) => (b) => b.includes(Buffer.from(s, 'latin1'));
const at = (n, s) => (b) => b.subarray(n, n + s.length).equals(Buffer.from(s, 'latin1'));
const zipWith = (s) => (b) => at(0, 'PK')(b) && has(s)(b);
const text = (b) => !b.subarray(0, 4000).includes(0) && b.toString().trim().length > 0;
const LOOKS = {
  jpg: at(0, '\xff\xd8\xff'), png: at(0, '\x89PNG'), webp: at(8, 'WEBP'), avif: at(4, 'ftypavif'), gif: at(0, 'GIF8'), bmp: at(0, 'BM'), ico: at(0, '\0\0\x01\0'), pdf: at(0, '%PDF'),
  jxl: (b) => at(0, '\xff\x0a')(b) || at(4, 'JXL ')(b), tiff: (b) => at(0, 'II')(b) || at(0, 'MM')(b),
  mp4: at(4, 'ftyp'), mov: at(4, 'ftypqt'), m4a: at(4, 'ftyp'), mkv: at(0, '\x1aE\xdf\xa3'), webm: has('webm'),
  mp3: (b) => at(0, 'ID3')(b) || b[0] === 0xff, wav: at(8, 'WAVE'), flac: at(0, 'fLaC'), ogg: at(0, 'OggS'), opus: has('OpusHead'), aiff: at(0, 'FORM'),
  docx: zipWith('word/'), xlsx: zipWith('xl/'), pptx: zipWith('ppt/'), odt: zipWith('opendocument.text'), ods: zipWith('opendocument.spreadsheet'), odp: zipWith('opendocument.presentation'), epub: zipWith('application/epub'),
  mobi: at(60, 'BOOKMOBI'), azw3: at(60, 'BOOKMOBI'), rtf: at(0, '{\\rtf'), html: has('<'), zip: at(0, 'PK'), 'tar.gz': at(0, '\x1f\x8b'), vtt: at(0, 'WEBVTT'), ass: has('[Script Info]'), srt: has('-->'),
  txt: text, md: text, tex: has('\\documentclass'), rst: text, csv: text,
};

export async function smokeConvert(engine, only = [], { skipMissing = false } = {}) {
  const c = new Converter(engine);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vibekey-convert-'));
  const file = (name, data) => (fs.writeFileSync(path.join(dir, name), data), path.join(dir, name));
  const failures = [];
  let n = 0;
  const convert = async (source, to, name = path.basename(source)) => {
    const t = Date.now();
    const out = await c.convert(source, name, to, { outDir: path.join(dir, 'out') });
    const results = fs.statSync(out).isDirectory() ? fs.readdirSync(out).map((f) => path.join(out, f)) : [out];
    for (const r of results) if (!LOOKS[to](fs.readFileSync(r))) throw new Error(`${path.basename(r)} is not ${to}`);
    if (Date.now() - t > 15_000) console.log(`  slow: ${name} to ${to}, ${Math.round((Date.now() - t) / 1000)} s`);
    return results;
  };
  try {
    // The wide character and the space are part of the test: names come from people.
    const first = {
      svg: file('drawing é 1.svg', '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="48"><rect width="40" height="48" fill="#c33"/></svg>'),
      png: file('photo ü 2.png', picture()),
      md: file('notes ü.md', '# Garden plan\n\nTomatoes and **beans**.\n\n| a | b |\n|---|---|\n| 1 | 2 |\n'),
      csv: file('list.csv', 'name,count\nbeans,12\nkürbis,3\n'),
      srt: file('talk.srt', '1\n00:00:00,000 --> 00:00:01,000\nHello\n'),
      wav: file('tone.wav', tone()),
    };
    const samples = { ...first };
    const derive = async (ext, from, as = ext) => {
      if (!samples[from]) return;
      const r = c.targets(extensionOf(samples[from])).find((t) => t.to === as);
      if (!r || r.needs.length) return;
      await convert(samples[from], as).then(
        (made) => (samples[ext] = made[0]),
        (e) => failures.push(`${extensionOf(samples[from])} to ${as}: ${e.message}`),
      );
    };
    for (const [ext, from] of [['gif', 'png'], ['docx', 'md'], ['pdf', 'docx'], ['epub', 'md'], ['xlsx', 'csv'], ['html', 'md'], ['mp3', 'wav']]) await derive(ext, from);
    samples.mp4 = await film(engine, dir);
    if (process.platform === 'darwin') {
      // What an iPhone takes; only a Mac can make one here.
      samples.heic = path.join(dir, 'IMG 1.heic');
      execFileSync('/usr/bin/sips', ['-s', 'format', 'heic', first.png, '--out', samples.heic], { stdio: 'ignore' });
    }
    samples.zip = samples.docx; // any zip will do
    if (samples.docx) samples.odp = await deck(dir, file);
    for (const [ext, source] of Object.entries(samples)) {
      if (!source || (only.length && !only.includes(ext))) continue;
      const name = ext === 'zip' ? 'box.zip' : path.basename(source);
      const done = [];
      for (const t of c.targets(ext)) {
        if (t.needs.length) {
          if (!skipMissing) failures.push(`${ext} to ${t.to}: ${t.needs.join(', ')} not installed`);
          continue;
        }
        try {
          const r = await convert(source, t.to, name);
          done.push(r.length > 1 ? `${t.to} (${r.length} files)` : t.to);
          n++;
        } catch (e) {
          failures.push(`${ext} to ${t.to}: ${e.message}`);
        }
      }
      if (done.length) console.log(`  ${ext}: ${done.join(', ')}`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  }
  return { n, failures };
}

/** A 320 by 240 gradient. */
function picture() {
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length);
    body.copy(out, 4);
    out.writeUInt32BE(crc32(body), body.length + 4);
    return out;
  };
  const size = Buffer.from([0, 0, 1, 64, 0, 0, 0, 240, 8, 2, 0, 0, 0]);
  const rows = Buffer.from(Array.from({ length: 240 }, (_, y) => [0, ...Array.from({ length: 320 }, (_, x) => [x % 256, y, 128]).flat()]).flat());
  return Buffer.concat([Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'), chunk('IHDR', size), chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0))]);
}

/** One second of a 440 Hz tone. */
function tone() {
  const b = Buffer.alloc(44 + 32000);
  b.write('RIFF');
  b.writeUInt32LE(36 + 32000, 4);
  b.write('WAVEfmt ', 8);
  [[16, 16], [24, 16000], [28, 32000], [40, 32000]].forEach(([o, v]) => b.writeUInt32LE(v, o));
  [[20, 1], [22, 1], [32, 2], [34, 16]].forEach(([o, v]) => b.writeUInt16LE(v, o));
  b.write('data', 36);
  for (let i = 0; i < 16000; i++) b.writeInt16LE(Math.round(8000 * Math.sin((i / 16000) * 2 * Math.PI * 440)), 44 + i * 2);
  return b;
}

async function film(engine, dir) {
  const { findByGlob } = await import('../dist/core/engine.js');
  const { runFile } = await import('../dist/core/proc.js');
  const info = engine.getInstalled('ffmpeg');
  if (!info) return null;
  const out = path.join(dir, 'film.mp4');
  await runFile(findByGlob(engine.resolveAppRoot(info), process.platform === 'win32' ? '**/ffmpeg.exe' : '**/ffmpeg'), ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=321x241:rate=15:duration=2', '-f', 'lavfi', '-i', 'sine=duration=2', '-pix_fmt', 'yuv444p', '-c:a', 'aac', out]);
  return out;
}

/** A presentation, as flat OpenDocument: the one such format that can be typed. */
async function deck(dir, file) {
  const ns = ['office', 'draw', 'text', 'style', 'presentation'].map((n) => `xmlns:${n}="urn:oasis:names:tc:opendocument:xmlns:${n === 'draw' ? 'drawing' : n}:1.0"`).join(' ');
  return file('slides.odp', `<?xml version="1.0"?><office:document ${ns} xmlns:svg="urn:oasis:names:tc:opendocument:xmlns:svg-compatible:1.0" office:version="1.3" office:mimetype="application/vnd.oasis.opendocument.presentation"><office:body><office:presentation><draw:page draw:name="One"><draw:frame svg:width="10cm" svg:height="3cm" svg:x="2cm" svg:y="2cm"><draw:text-box><text:p>Hello</text:p></draw:text-box></draw:frame></draw:page></office:presentation></office:body></office:document>`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [root, ...only] = process.argv.slice(2);
  const r = await smokeConvert(new Engine({ root: path.resolve(root) }), only);
  console.log(`${r.n} conversions ok${r.failures.length ? `, ${r.failures.length} failed:\n${r.failures.map((f) => `- ${f}`).join('\n')}` : ''}`);
  process.exit(r.failures.length ? 1 : 0);
}
