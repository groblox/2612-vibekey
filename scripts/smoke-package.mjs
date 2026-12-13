// `npm run test:package` — use the zip made by `npm run package` the way a person would, in an empty folder:
// unpack it, start it, install an app, start it a second time, quit. Downloads one small app.
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const windows = process.platform === 'win32';
const zip = path.resolve(process.argv[2] ?? path.join('release', windows ? 'VibeKey-Windows.zip' : 'VibeKey-Mac.zip'));
// The program refuses to run from the temporary folder, and a space in the path must not matter.
const dir = fs.mkdtempSync(path.join(process.env.VIBEKEY_SMOKE_DIR ?? os.homedir(), 'VibeKey try '));
const files = path.join(dir, 'VibeKeyFiles');
const program = windows ? path.join(dir, 'VibeKey.exe') : path.join(dir, 'VibeKey.app', 'Contents', 'MacOS', 'VibeKey');
const env = { ...process.env, VIBEKEY_QUIET: '1' };
delete env.VIBEKEY_ROOT;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function until(what, fn, ms = 60_000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(200)) {
    const v = await fn();
    if (v) return v;
  }
  throw new Error(`Timed out: ${what}`);
}

/** The address of the VibeKey that uses our folder. */
async function running() {
  for (let port = 4490; port < 4511; port++) {
    const at = await fetch(`http://127.0.0.1:${port}/api/ping`, { signal: AbortSignal.timeout(1000) }).then((r) => r.json(), () => null);
    if (at?.root && fs.existsSync(at.root) && fs.realpathSync(at.root) === fs.realpathSync(files)) return `http://127.0.0.1:${port}`;
  }
}

let url;
async function call(what, body) {
  const res = await fetch(`${url}/api/${what}`, { method: body ? 'POST' : 'GET', headers: { 'x-vibekey': '1', 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const data = await res.json();
  assert.ok(res.ok, `${what}: ${JSON.stringify(data)}`);
  return data;
}

try {
  if (windows) execFileSync(path.join(process.env.SystemRoot, 'System32', 'tar.exe'), ['-xf', zip, '-C', dir]);
  else execFileSync('ditto', ['-x', '-k', zip, dir]);
  assert.deepEqual(fs.readdirSync(dir), [windows ? 'VibeKey.exe' : 'VibeKey.app']);
  if (!windows) {
    execFileSync('codesign', ['--verify', '--strict', path.join(dir, 'VibeKey.app')], { stdio: 'inherit' });
    console.log(execFileSync('lipo', ['-archs', program], { encoding: 'utf8' }).trim());
  }

  const listed = spawnSync(program, ['list', '--json'], { env, encoding: 'utf8' });
  assert.equal(listed.status, 0, listed.stderr);
  console.log('command line: ok');

  const t0 = Date.now();
  const start = () => (windows ? spawn(program, [], { env, stdio: 'ignore', detached: true }) : spawn('open', [path.join(dir, 'VibeKey.app')], { stdio: 'ignore' }));
  start();
  url = await until('it starts', running);
  console.log(`started in ${Date.now() - t0} ms at ${url}`);
  assert.match(await (await fetch(url)).text(), /<title>VibeKey/);
  assert.equal((await fetch(`${url}/licenses.txt`)).status, 200);
  await call('install/jq', {});
  await until('jq is installed', async () => (await call('state')).apps.find((a) => a.id === 'jq')?.installed, 120_000);
  console.log('installed jq');

  start();
  await sleep(3000);
  assert.equal(await running(), url, 'a second start shows the one that is running');
  await call('quit', { force: true });
  await until('it quits', async () => !(await running()));
  assert.deepEqual(fs.readdirSync(dir).sort(), [windows ? 'VibeKey.exe' : 'VibeKey.app', 'VibeKeyFiles']);
  url = undefined;
  console.log(`quit; beside the program there is only VibeKeyFiles: ${fs.readdirSync(files).sort().join(', ')}`);
} finally {
  if (url) await call('quit', { force: true }).catch(() => undefined);
  await sleep(1000);
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
}
process.exit(0);
