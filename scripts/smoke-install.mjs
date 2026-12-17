// `npm run test:install [-- id…]` — REAL installs of the starter catalog for this OS (downloads ~4 GB),
// into a throwaway root. Checks each launch target exists and that command-line tools actually run.
// Vendor-installer packages (several GB) and the personal projects in Catalog/mine.json (one repository is
// private) are only installed when named.
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Engine, findByGlob } from '../dist/core/engine.js';
import { runCommand } from '../dist/core/proc.js';
import { serveIsolated } from '../dist/core/staticserve.js';
import { Pictures } from '../dist/core/picture.js';
import { transcribe } from '../dist/core/voice.js';
import { TOOLS } from '../dist/core/convert.js';
import { smokeConvert } from './smoke-convert.mjs';

const root = fs.mkdtempSync(path.join(process.env.VIBEKEY_SMOKE_DIR || os.tmpdir(), 'vibekey-smoke-'));
const engine = new Engine({ root });
const only = process.argv.slice(2);
const mine = new Set(JSON.parse(fs.readFileSync(path.join(engine.paths.catalog, 'mine.json'), 'utf8')).entries.map((e) => e.id));
const apps = engine.listApps().filter((a) => (only.length ? only.includes(a.manifest.id) : a.manifest.type !== 'github-installer' && !mine.has(a.manifest.id)));
/** Tools started in their data folder: [program on Windows, on macOS, flag] that only reports a version. */
const PROBES = {
  kiwix: ['kiwix-serve.exe', 'kiwix-serve', '--version'],
  'llama-cpp': ['llama-server.exe', 'llama-server', '--version'],
  photorec: ['photorec_win.exe', 'photorec', '/version'],
  testdisk: ['testdisk_win.exe', 'testdisk', '/version'],
};
/** Flags that make an app started by a command only say something about itself. */
const HELP = { gpstitch: '--help', 'meshcore-cli': '-h' };
const failures = [];

/** The program inside a macOS bundle must have survived extraction with its executable bit. */
function checkBundle(app) {
  const name = execFileSync('plutil', ['-extract', 'CFBundleExecutable', 'raw', path.join(app, 'Contents', 'Info.plist')], { encoding: 'utf8' }).trim();
  fs.accessSync(path.join(app, 'Contents', 'MacOS', name), fs.constants.X_OK);
  try {
    execFileSync('codesign', ['--verify', '--deep', app], { stdio: 'pipe' });
    return 'bundle ok, signature intact';
  } catch (e) {
    return `bundle ok, signature not verified: ${String(e.stderr).trim().split('\n')[0]}`;
  }
}

/** Start a web app the way Launch does (without a window) and wait for its page. */
async function startServerApp(m) {
  engine.prepareLaunch(m.id);
  const home = engine.resolveAppRoot(engine.getInstalled(m.id));
  const child = spawn(findByGlob(home, m.launch.path), m.launch.args, { cwd: home, env: engine.appEnv(m.id), stdio: 'inherit', detached: process.platform !== 'win32' });
  try {
    for (const end = Date.now() + 10 * 60_000; Date.now() < end; ) {
      if (child.exitCode !== null) throw new Error(`exited with code ${child.exitCode} before serving`);
      const ok = await fetch(m.launch.openUrl).then((r) => r.ok, () => false);
      if (ok) return `serving ${m.launch.openUrl}`;
      await new Promise((r) => setTimeout(r, 2000));
    }
    throw new Error(`did not serve ${m.launch.openUrl} within 10 minutes`);
  } finally {
    if (process.platform === 'win32') execFileSync('taskkill', ['/pid', String(child.pid), '/t', '/f'], { stdio: 'ignore' });
    else process.kill(-child.pid, 'SIGKILL');
  }
}

/** An app that runs on VibeKey's own copy of something (uv, Node.js): show that it finds that copy. */
async function runCommandApp(m) {
  if (!HELP[m.id]) return 'installed';
  const { stdout } = await runCommand(m.launch.command, [...m.launch.args, HELP[m.id]], { cwd: engine.appDir(m.id), env: engine.appEnv(m.id), timeoutMs: 120_000 });
  return `runs: ${stdout.trim().split('\n')[0].slice(0, 70)}`;
}

const SPEECH = 'https://huggingface.co/csukuangfj/sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8/resolve/main/test_wavs/en.wav';

/** Installing proves the files arrived; only a transcript proves that the program and the model work together here. */
async function listen() {
  const file = path.join(root, 'speech.wav');
  fs.writeFileSync(file, Buffer.from(await (await fetch(SPEECH)).arrayBuffer()));
  const { segments } = await transcribe(engine, file);
  const text = segments.map((s) => s.text).join(' ');
  if (!/country/i.test(text)) throw new Error(`unexpected transcript: "${text}"`);
  return `heard: ${text.slice(0, 70)}`;
}

const NEWSPAPER = 'https://raw.githubusercontent.com/ggml-org/llama.cpp/b13171/tools/mtmd/test-1.jpeg';

async function look() {
  const file = path.join(root, 'page.jpg');
  fs.writeFileSync(file, Buffer.from(await (await fetch(NEWSPAPER)).arrayBuffer()));
  const pictures = new Pictures(engine);
  try {
    const started = Date.now();
    const { text } = await pictures.ask(file, { kind: 'ask', text: 'What event does this newspaper report?' });
    if (!/moon/i.test(text)) throw new Error(`unexpected answer: "${text}"`);
    return `saw, in ${Math.round((Date.now() - started) / 1000)} s: ${text.slice(0, 70).replace(/\s+/g, ' ')}`;
  } finally {
    await pictures.close();
  }
}

/** A PDF with one line of text, small enough to write by hand. */
function pdf(text) {
  const content = `BT /F 12 Tf 10 50 Td (${text}) Tj ET`;
  const objects = [
    '<</Type/Catalog/Pages 2 0 R>>',
    '<</Type/Pages/Kids[3 0 R]/Count 1>>',
    '<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 100]/Resources<</Font<</F 4 0 R>>>>/Contents 5 0 R>>',
    '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>',
    `<</Length ${content.length}>>stream\n${content}\nendstream`,
  ];
  let out = '%PDF-1.4\n';
  const at = objects.map((o, i) => {
    const start = out.length;
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
    return `${String(start).padStart(10, '0')} 00000 n \n`;
  });
  return `${out}xref\n0 ${at.length + 1}\n0000000000 65535 f \n${at.join('')}trailer\n<</Size ${at.length + 1}/Root 1 0 R>>\nstartxref\n${out.length}\n%%EOF\n`;
}

/** Text that only comes out if the PDF was really read. */
const WORDS = 'solar panel';

/** ripgrep-all hands Xpdf a PDF through a pipe, so that is what has to work. Its `-v` exits with 99. */
function readPdf(program) {
  const run = spawnSync(program, ['-', '-'], { input: pdf(WORDS), encoding: 'utf8', timeout: 120_000 });
  if (run.status !== 0 || !run.stdout.includes(WORDS)) throw new Error(`could not read a PDF from a pipe: ${run.error?.message ?? run.stderr}`);
  return 'reads a PDF from a pipe';
}

/** The whole chain: rga finds its own ripgrep and pdftotext on the PATH VibeKey gives it. */
function searchPdf(id, rga) {
  const folder = path.join(root, 'search');
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, 'manual.pdf'), pdf(WORDS));
  const run = spawnSync(rga, ['solar', folder], { env: engine.appEnv(id), encoding: 'utf8', timeout: 120_000 });
  if (run.status !== 0 || !run.stdout.includes(WORDS)) throw new Error(`rga did not find the words in a PDF: ${run.error?.message ?? run.stderr}`);
  return 'finds words inside a PDF';
}

async function verify(m) {
  if (m.launch.kind === 'view') return { voice: listen, picture: look }[m.launch.view]();
  if (m.type === 'github-installer') return startServerApp(m);
  const dir = engine.appDir(m.id);
  const l = m.launch;
  if (l.kind === 'command') return runCommandApp(m);
  const target = findByGlob(dir, l.path);
  if (!target) throw new Error(`launch target ${l.path} not found`);
  if (l.kind === 'static') {
    const app = await serveIsolated(m.id, dir, 0);
    try {
      const html = await (await fetch(`${app.url}/`)).text();
      const script = /src="\.?\/?([^"]+\.js)"/.exec(html)?.[1];
      if (!script || !(await fetch(`${app.url}/${script}`)).ok) throw new Error('page or its script is not served');
    } finally {
      await app.close();
    }
    return 'served';
  }
  if (target.endsWith('.app')) return checkBundle(target);
  if (m.id === 'xpdf') return readPdf(target);
  if (m.id === 'ripgrep-all') return searchPdf(m.id, target);
  if (PROBES[m.id]) {
    const [windows, mac, flag] = PROBES[m.id];
    const program = path.join(path.dirname(target), process.platform === 'win32' ? windows : mac);
    // TestDisk asks for administrator rights on Windows; reporting a version needs none.
    const run = spawnSync(program, [flag], { encoding: 'utf8', timeout: 120_000, env: { ...process.env, __COMPAT_LAYER: 'RunAsInvoker' } });
    if (run.status !== 0) throw new Error(`${path.basename(program)} ${flag} failed: ${run.error?.message ?? run.stderr}`);
    // llama.cpp reports its version on stderr.
    return `runs: ${(run.stdout.trim() || run.stderr.trim()).split('\n')[0].slice(0, 70)}`;
  }
  if (l.console) {
    const out = execFileSync(target, l.args ?? ['--help'], { encoding: 'utf8', timeout: 120_000, stdio: ['ignore', 'pipe', 'pipe'] });
    return `runs: ${out.trim().split('\n')[0].slice(0, 70)}`;
  }
  return `found ${path.relative(dir, target)}`;
}

for (const { manifest: m } of apps) {
  try {
    const r = await engine.install(m.id);
    const note = await verify(m);
    console.log(`ok   ${m.id.padEnd(18)} ${String(r.version).padEnd(18)} ${note}`);
  } catch (e) {
    failures.push(m.id);
    console.log(`FAIL ${m.id.padEnd(18)} ${e.message.slice(0, 2000)}`);
  }
}

if (apps.some((a) => a.manifest.id in TOOLS && !failures.includes(a.manifest.id))) {
  console.log('\nconverting:');
  const r = await smokeConvert(engine, [], { skipMissing: only.length > 0 });
  console.log(`${r.n} conversions ok`);
  for (const f of r.failures) console.log(`FAIL ${f.slice(0, 600)}`);
  if (r.failures.length) failures.push(`${r.failures.length} conversions`);
}

const health = await engine.health();
for (const a of health.apps.filter((x) => !x.ok)) console.log(`health: ${a.id}: ${a.problems.map((p) => p.message).join('; ')}`);
console.log(`\n${apps.length - failures.filter((f) => apps.some((a) => a.manifest.id === f)).length}/${apps.length} installed and verified on ${process.platform}-${process.arch}.${failures.length ? ` Failed: ${failures.join(', ')}` : ''}`);
if (process.env.VIBEKEY_SMOKE_KEEP !== '1') {
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
process.exit(failures.length || !health.healthy ? 1 : 0);
