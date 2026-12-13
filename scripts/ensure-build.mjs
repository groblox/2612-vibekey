// Run by VibeKey.cmd and VibeKey.command before starting: rebuild `dist/` when the source it came from has
// changed (after `git pull`, say). Compares contents, not dates, because dates do not survive copying a drive.
// `--stamp` only records the current source as built; `npm run build` does that.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const at = (...p) => path.join(root, ...p);
const cli = at('dist', 'cli.js');
const stampFile = at('dist', '.build-stamp.json');

const hash = (files) => {
  const h = createHash('sha256');
  // Line endings differ between a Windows and a Mac checkout of the same commit.
  for (const f of files) h.update(`${f}\n`).update(fs.readFileSync(at(f), 'utf8').replaceAll('\r\n', '\n'));
  return h.digest('hex');
};
const sources = () =>
  fs
    .readdirSync(at('src'), { recursive: true })
    .map((f) => `src/${f.replaceAll('\\', '/')}`)
    .filter((f) => f.endsWith('.ts'))
    .sort();
const current = () => ({ source: hash(['tsconfig.json', 'tsconfig.build.json', ...sources()]), packages: hash(['package-lock.json']) });
const built = () => {
  try {
    return JSON.parse(fs.readFileSync(stampFile, 'utf8'));
  } catch {
    return {};
  }
};
// Anything printed goes to stderr: `VibeKey.cmd list --json` must stay readable by other programs.
const run = (file, args, shell = false) => spawnSync(file, args, { cwd: root, shell, stdio: ['ignore', 2, 2] }).status === 0;

function main() {
  if (!fs.existsSync(at('src'))) return fs.existsSync(cli);
  const now = current();
  if (process.argv.includes('--stamp')) {
    fs.writeFileSync(stampFile, JSON.stringify(now));
    return true;
  }
  const was = built();
  const tsc = at('node_modules', 'typescript', 'bin', 'tsc');
  if (fs.existsSync(cli) && was.source === now.source && was.packages === now.packages) return true;

  console.error(fs.existsSync(cli) ? 'VibeKey has changed since it was last built. Building...' : 'First run: building VibeKey...');
  const needPackages = !fs.existsSync(tsc) || !fs.existsSync(at('node_modules', 'yauzl')) || (was.packages && was.packages !== now.packages);
  const packagesOk = !needPackages || run('npm', ['install', '--no-audit', '--no-fund'], process.platform === 'win32');
  // Call tsc through node: a drive set up on Windows has no macOS shims in node_modules/.bin.
  if (fs.existsSync(tsc) && run(process.execPath, [tsc, '-p', 'tsconfig.build.json'])) {
    fs.writeFileSync(stampFile, JSON.stringify(packagesOk ? now : { source: now.source }));
    return true;
  }
  if (!fs.existsSync(cli)) {
    console.error(packagesOk ? 'Build failed. See the messages above.' : 'npm install failed (the first run needs internet).');
    return false;
  }
  console.error('Could not build (offline?). Starting the previous build.');
  return true;
}

process.exit(main() ? 0 : 1);
