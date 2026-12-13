// `npm run test:install [-- id…]` — REAL installs of the starter catalog for this OS (downloads ~1 GB),
// into a throwaway root. Checks each launch target exists and that command-line tools actually run.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Engine, findByGlob } from '../dist/core/engine.js';
import { serveIsolated } from '../dist/core/staticserve.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vibekey-smoke-'));
const engine = new Engine({ root });
const only = process.argv.slice(2);
const apps = engine.listApps().filter((a) => !only.length || only.includes(a.manifest.id));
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

async function verify(m) {
  const dir = engine.appDir(m.id);
  const l = m.launch;
  if (l.kind === 'command') return 'installed (needs its own runtime to run)';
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
    console.log(`FAIL ${m.id.padEnd(18)} ${e.message.slice(0, 600)}`);
  }
}

const health = engine.health();
for (const a of health.apps.filter((x) => !x.ok)) console.log(`health: ${a.id}: ${a.problems.map((p) => p.message).join('; ')}`);
console.log(`\n${apps.length - failures.length}/${apps.length} installed and verified on ${process.platform}-${process.arch}.${failures.length ? ` Failed: ${failures.join(', ')}` : ''}`);
fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
process.exit(failures.length || !health.healthy ? 1 : 0);
