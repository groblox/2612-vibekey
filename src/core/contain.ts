import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runFile } from './proc.js';

/**
 * Containment for tools whose own installer and runtime assume they own a user profile (Unsloth).
 * Everything they would read or write under the profile is pointed at a folder inside the portable root.
 */

/** Host settings that would redirect a contained tool to files or installs outside the root. */
const HOST_SETTINGS = /^(UNSLOTH|STUDIO|HF|HUGGINGFACE|TRANSFORMERS|TORCH|TORCHINDUCTOR|TRITON|UV|PIP|PYTHON|CONDA|OLLAMA|LM_STUDIO|LLAMA)_|^(HF_HOME|VIRTUAL_ENV|CUDA_CACHE_PATH)$/i;
/** Credentials the user put in the environment on purpose; passing them through writes nothing by itself. */
const KEPT = /^HF_TOKEN$/i;

/** Shell that drops the same host settings from a Terminal session, which loads the user's own profile. */
export const UNSET_HOST_SETTINGS = [
  'for v in $(env | sed -n \'s/^\\([A-Za-z_][A-Za-z0-9_]*\\)=.*/\\1/p\'); do',
  '  case "$v" in',
  '    HF_TOKEN) ;;',
  '    UNSLOTH_*|STUDIO_*|HF_*|HUGGINGFACE_*|TRANSFORMERS_*|TORCH_*|TORCHINDUCTOR_*|TRITON_*|UV_*|PIP_*|PYTHON*|CONDA_*|OLLAMA_*|LM_STUDIO_*|LLAMA_*|VIRTUAL_ENV|CUDA_CACHE_PATH) unset "$v" ;;',
  '  esac',
  'done',
];

const under = (dir: string, parent: string, caseless: boolean): boolean => {
  const norm = (p: string) => (caseless ? path.resolve(p).toLowerCase() : path.resolve(p));
  const rel = path.relative(norm(parent), norm(dir));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
};

export function containedEnv(home: string, base: NodeJS.ProcessEnv, platform: string = process.platform, userHome: string = os.homedir()): NodeJS.ProcessEnv {
  const profile = path.join(home, '_profile');
  const tmp = path.join(home, '_tmp');
  const set: Record<string, string> = {
    HOME: profile,
    TMPDIR: tmp,
    XDG_CONFIG_HOME: path.join(profile, '.config'),
    XDG_CACHE_HOME: path.join(profile, '.cache'),
    XDG_DATA_HOME: path.join(profile, '.local', 'share'),
    XDG_STATE_HOME: path.join(profile, '.local', 'state'),
    PIP_CONFIG_FILE: platform === 'win32' ? 'nul' : '/dev/null',
    UV_NO_CONFIG: '1',
    PYTHONNOUSERSITE: '1',
  };
  if (platform === 'win32') {
    const drive = /^[A-Za-z]:/.exec(profile)?.[0] ?? '';
    Object.assign(set, {
      USERPROFILE: profile,
      HOMEDRIVE: drive,
      HOMEPATH: profile.slice(drive.length),
      APPDATA: path.join(profile, 'AppData', 'Roaming'),
      LOCALAPPDATA: path.join(profile, 'AppData', 'Local'),
      TEMP: tmp,
      TMP: tmp,
    });
  }
  const replaced = new Set(Object.keys(set).map((k) => k.toUpperCase()));
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(base)) {
    // Windows variable names are case-insensitive, so drop every spelling of one we replace.
    if (replaced.has(key.toUpperCase()) || (HOST_SETTINGS.test(key) && !KEPT.test(key))) continue;
    env[key] = value;
  }
  // Tools installed in the user's profile (winget, a personal uv or Python) must not be picked up:
  // they keep their own state in the profile and winget installs onto the PC.
  const pathKey = Object.keys(env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH';
  const delimiter = platform === 'win32' ? ';' : ':';
  env[pathKey] = (env[pathKey] ?? '')
    .split(delimiter)
    .filter((dir) => dir && !under(dir.replace(/^"|"$/g, ''), userHome, platform === 'win32'))
    .join(delimiter);
  return { ...env, ...set };
}

export function ensureContainedDirs(env: NodeJS.ProcessEnv): void {
  for (const key of ['HOME', 'APPDATA', 'LOCALAPPDATA', 'TMPDIR']) if (env[key]) fs.mkdirSync(env[key]!, { recursive: true });
}

/**
 * uv points a venv at a version-less junction (or link) to the interpreter, and a junction keeps the old
 * drive letter when the folder moves. Record the real folder instead, so `relocateVenv` can re-point it.
 */
export function pinVenv(venv: string, platform: string = process.platform): void {
  const real = (p: string): string => {
    try {
      return fs.realpathSync.native(p);
    } catch {
      return p;
    }
  };
  const cfg = path.join(venv, 'pyvenv.cfg');
  if (!fs.existsSync(cfg)) return;
  const text = fs.readFileSync(cfg, 'utf8');
  const next = text.replace(/^(home\s*=\s*)(.+?)(\r?)$/m, (_line, eq: string, value: string, cr: string) => `${eq}${real(value)}${cr}`);
  if (next !== text) fs.writeFileSync(cfg, next);
  if (platform === 'win32') {
    // uv's python.exe shim has the interpreter's path compiled in. CPython's own launcher reads pyvenv.cfg.
    const base = /^home\s*=\s*(.+?)\r?$/m.exec(next)?.[1];
    const launchers = base ? path.join(base, 'Lib', 'venv', 'scripts', 'nt') : '';
    for (const [name, sources] of [
      ['python.exe', ['venvlauncher.exe', 'python.exe']],
      ['pythonw.exe', ['venvwlauncher.exe', 'pythonw.exe']],
    ] as const) {
      const source = launchers && sources.map((s) => path.join(launchers, s)).find((p) => fs.existsSync(p));
      const target = path.join(venv, 'Scripts', name);
      if (source && fs.existsSync(target)) fs.copyFileSync(source, target);
    }
    return;
  }
  const bin = path.join(venv, 'bin');
  for (const name of fs.existsSync(bin) ? fs.readdirSync(bin) : []) {
    const link = path.join(bin, name);
    if (!fs.lstatSync(link).isSymbolicLink()) continue;
    const target = fs.readlinkSync(link);
    if (!path.isAbsolute(target) || real(target) === target) continue;
    fs.rmSync(link);
    fs.symlinkSync(real(target), link);
  }
}

/**
 * Python venvs record where their interpreter is as an absolute path, which goes stale when the drive
 * letter or folder changes. Re-point it at the same place under the current home.
 * `marker` is the root-relative path of the home folder (e.g. `Data/unsloth/home`).
 */
export function relocateVenv(venv: string, home: string, marker: string, platform: string = process.platform): boolean {
  const cfg = path.join(venv, 'pyvenv.cfg');
  let text: string;
  try {
    text = fs.readFileSync(cfg, 'utf8');
  } catch {
    return false;
  }
  const rebase = (p: string): string | null => {
    const posix = p.replace(/\\/g, '/');
    const needle = `/${marker}/`;
    const at = (platform === 'win32' ? posix.toLowerCase() : posix).lastIndexOf(platform === 'win32' ? needle.toLowerCase() : needle);
    if (at < 0) return null;
    const moved = path.join(home, ...posix.slice(at + needle.length).split('/'));
    return path.resolve(p) === moved ? null : moved;
  };
  let changed = false;
  const next = text.replace(/^(home|executable|command)(\s*=\s*)(.+?)(\r?)$/gm, (line, key: string, eq: string, value: string, cr: string) => {
    if (key === 'command') return line;
    const moved = rebase(value);
    if (!moved) return line;
    changed = true;
    return `${key}${eq}${moved}${cr}`;
  });
  if (changed) fs.writeFileSync(cfg, next);
  // macOS venvs link bin/python* to the interpreter with an absolute path too.
  if (platform !== 'win32') {
    const bin = path.join(venv, 'bin');
    for (const name of fs.existsSync(bin) ? fs.readdirSync(bin) : []) {
      const link = path.join(bin, name);
      if (!fs.lstatSync(link).isSymbolicLink()) continue;
      const moved = rebase(fs.readlinkSync(link));
      if (!moved) continue;
      fs.rmSync(link);
      fs.symlinkSync(moved, link);
      changed = true;
    }
  }
  return changed;
}

// ───────────────────────── Windows registry guard ─────────────────────────

/** Runs reg.exe; injectable so tests never touch the real registry. */
export type RegRunner = (args: string[]) => Promise<string>;
const defaultReg: RegRunner = async (args) => (await runFile('reg.exe', args, { timeoutMs: 20_000 })).stdout;

/** Per-user values Unsloth's setup script writes even when everything else is redirected. */
const GUARDED: [key: string, value: string][] = [
  ['HKCU\\Environment', 'TORCHINDUCTOR_CACHE_DIR'],
  ['HKCU\\Environment', 'CUDA_PATH'],
  ['HKCU\\Software\\Unsloth', 'PathBackup'],
];

interface RegValue {
  type: string;
  data: string;
}

async function readValue(reg: RegRunner, key: string, name: string): Promise<RegValue | null> {
  let out: string;
  try {
    out = await reg(['query', key, '/v', name]);
  } catch {
    return null; // missing key or value
  }
  for (const line of out.split(/\r?\n/)) {
    const m = /^\s+(.+?)\s{4}(REG_[A-Z_]+)\s{4}(.*)$/.exec(line);
    if (m && m[1]!.toLowerCase() === name.toLowerCase()) return { type: m[2]!, data: m[3]! };
  }
  return null;
}

const keyExists = async (reg: RegRunner, key: string): Promise<boolean> => {
  try {
    await reg(['query', key]);
    return true;
  } catch {
    return false;
  }
};

/**
 * Run `fn`, then put the guarded registry values back the way they were, so nothing a vendor installer
 * records stays on the PC. Returns the names that had to be restored.
 */
export async function guardRegistry<T>(fn: () => Promise<T>, reg: RegRunner = defaultReg, platform: string = process.platform): Promise<{ result: T; restored: string[] }> {
  if (platform !== 'win32') return { result: await fn(), restored: [] };
  const before = await Promise.all(GUARDED.map(([k, v]) => readValue(reg, k, v)));
  const hadKey = await keyExists(reg, 'HKCU\\Software\\Unsloth');
  const restored: string[] = [];
  const restore = async () => {
    for (const [i, [key, name]] of GUARDED.entries()) {
      const was = before[i];
      const now = await readValue(reg, key, name);
      if (was?.data === now?.data && was?.type === now?.type) continue;
      await reg(was ? ['add', key, '/v', name, '/t', was.type, '/d', was.data, '/f'] : ['delete', key, '/v', name, '/f']).catch(() => undefined);
      restored.push(name);
    }
    if (!hadKey && (await keyExists(reg, 'HKCU\\Software\\Unsloth'))) await reg(['delete', 'HKCU\\Software\\Unsloth', '/f']).catch(() => undefined);
  };
  let result: T;
  try {
    result = await fn();
  } finally {
    await restore();
  }
  return { result, restored };
}
