// Entry point of the finished product: one program file (VibeKey.exe, VibeKey.app) with the launcher's page and
// catalogs inside it. Everything it creates goes into one folder next to it, so moving the two moves it all.
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { runCli } from './cli.js';
import { isInside, setProgramDir } from './core/paths.js';

export const FILES = 'VibeKeyFiles';

/** The folder the product was put in: the one holding VibeKey.exe, or holding VibeKey.app. */
export function homeOf(program: string): string {
  const bundle = /^(.*)[\\/][^\\/]+\.app[\\/]Contents[\\/]MacOS[\\/][^\\/]+$/.exec(program);
  return bundle?.[1] || path.dirname(program);
}

/** Why the product cannot run from here, in words for the person who started it. */
export function misplaced(program: string, tmp: string = os.tmpdir()): string | null {
  // macOS runs a quarantined app from a hidden read-only copy until it has been moved.
  if (program.includes('/AppTranslocation/')) return 'Move VibeKey to a folder of its own first, for example in Documents or on a USB drive, and open it there.';
  // Opening it inside the zip runs a copy that Windows throws away.
  if (isInside(tmp, program)) return 'Unzip VibeKey first: drag it out of the zip to a folder of its own or a USB drive, and open it there.';
  return null;
}

interface Sea {
  isSea(): boolean;
  getAssetKeys(): string[];
  getAsset(key: string): ArrayBuffer;
}

/** The page and catalogs are ordinary files to the rest of the code, so they are written out once per version. */
function unpack(sea: Sea, dir: string): void {
  const keys = sea.getAssetKeys().sort();
  const hash = createHash('sha256');
  const files = keys.map((key) => [key, Buffer.from(sea.getAsset(key))] as const);
  for (const [key, data] of files) hash.update(`${key}\0${data.length}\0`).update(data);
  const version = hash.digest('hex');
  const stamp = path.join(dir, '.version');
  if (fs.existsSync(stamp) && fs.readFileSync(stamp, 'utf8') === version) return;
  fs.rmSync(dir, { recursive: true, force: true });
  for (const [key, data] of files) {
    const target = path.join(dir, ...key.split('/'));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, data);
  }
  fs.writeFileSync(stamp, version);
}

/** There is no terminal to print to when it was started with a double-click. */
function showProblem(text: string): Promise<void> {
  const env = { ...process.env, VIBEKEY_MESSAGE: text };
  const [file, args] =
    process.platform === 'win32'
      ? ['powershell.exe', ['-NoProfile', '-Command', "Add-Type -AssemblyName PresentationFramework; [void][Windows.MessageBox]::Show($env:VIBEKEY_MESSAGE, 'VibeKey')"]]
      : ['/usr/bin/osascript', ['-e', 'display alert "VibeKey" message (system attribute "VIBEKEY_MESSAGE")']];
  return new Promise((resolve) => execFile(file, args, { env, windowsHide: true }, () => resolve()));
}

async function main(sea: Sea): Promise<number> {
  const args = process.argv.slice(2);
  const clicked = args.length === 0;
  const fail = async (text: string): Promise<number> => {
    console.error(text);
    if (clicked && !process.env.VIBEKEY_QUIET) await showProblem(text);
    return 1;
  };

  // A bundle's own process must not linger, or opening VibeKey again would only "activate" it and show nothing.
  if (process.platform === 'darwin' && clicked && !process.env.VIBEKEY_DETACHED) {
    spawn(process.execPath, [], { detached: true, stdio: 'ignore', env: { ...process.env, VIBEKEY_DETACHED: '1' } }).unref();
    return 0;
  }

  const at = args.indexOf('--root');
  const given = (at >= 0 ? args[at + 1] : undefined) ?? process.env.VIBEKEY_ROOT;
  const root = path.resolve(given ?? path.join(homeOf(process.execPath), FILES));
  const problem = given ? null : misplaced(process.execPath);
  if (problem) return fail(problem);
  const dir = path.join(root, 'Data', '.vibekey', 'program');
  try {
    unpack(sea, dir);
  } catch (e) {
    return fail(`VibeKey cannot write to ${root}. Move it to a folder of its own, for example in Documents or on a USB drive.\n\n${(e as Error).message}`);
  }
  setProgramDir(dir);
  let last = '';
  const code = await runCli(clicked ? ['ui'] : args, { out: (l) => console.log(l), err: (l) => console.error((last = l)) }, { ...process.env, VIBEKEY_ROOT: root }, { standalone: true });
  return code && clicked ? fail(last) : code;
}

// `node:sea` only exists when this runs as the packaged program, or with a recent Node.
let sea: Sea | undefined;
try {
  sea = createRequire(path.join(process.cwd(), 'x'))('node:sea') as Sea;
} catch {
  /* not packaged */
}
if (sea?.isSea()) {
  main(sea).then(
    (code) => process.exit(code),
    async (e: unknown) => {
      await showProblem(e instanceof Error ? e.message : String(e));
      process.exit(1);
    },
  );
}
