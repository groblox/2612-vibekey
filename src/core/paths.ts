import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export class PathSecurityError extends Error {
  readonly code = 'EPATHSEC';
  constructor(message: string) {
    super(message);
    this.name = 'PathSecurityError';
  }
}

const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i;

/**
 * Validate a *relative* portable path and return it normalized with forward slashes.
 * Rejects absolute paths, drive letters, UNC paths, `..` segments, NUL bytes,
 * NTFS alternate data streams (`:`), and reserved Windows device names.
 */
export function assertRelativeSafe(rel: unknown, label = 'path'): string {
  if (typeof rel !== 'string' || rel.length === 0) {
    throw new PathSecurityError(`${label}: must be a non-empty string`);
  }
  if (rel.includes('\0')) throw new PathSecurityError(`${label}: contains NUL byte`);
  const unified = rel.replace(/\\/g, '/');
  if (unified.startsWith('/')) throw new PathSecurityError(`${label}: absolute paths are not allowed (${rel})`);
  if (/^[a-zA-Z]:/.test(unified) || unified.includes(':')) {
    throw new PathSecurityError(`${label}: drive letters / stream names are not allowed (${rel})`);
  }
  const segments: string[] = [];
  for (const seg of unified.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') throw new PathSecurityError(`${label}: directory traversal is not allowed (${rel})`);
    if (WINDOWS_RESERVED.test(seg)) throw new PathSecurityError(`${label}: reserved device name "${seg}"`);
    if (/[. ]$/.test(seg)) throw new PathSecurityError(`${label}: segment "${seg}" ends with dot/space`);
    segments.push(seg);
  }
  if (segments.length === 0) throw new PathSecurityError(`${label}: resolves to nothing (${rel})`);
  return segments.join('/');
}

/** True when `target` is `base` itself or lives underneath it. */
export function isInside(base: string, target: string): boolean {
  const rel = path.relative(path.resolve(base), path.resolve(target));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/** Resolve a relative portable path under `base`, guaranteeing it cannot escape. */
export function resolveInside(base: string, rel: string, label = 'path'): string {
  const safe = assertRelativeSafe(rel, label);
  const resolved = path.resolve(base, ...safe.split('/'));
  if (!isInside(base, resolved) || path.resolve(base) === resolved) {
    throw new PathSecurityError(`${label}: escapes ${base}`);
  }
  return resolved;
}

export interface RootPaths {
  root: string;
  apps: string;
  data: string;
  catalog: string;
  userCatalog: string;
  config: string;
  staging: string;
  rollback: string;
  state: string; // Data/.vibekey
  cache: string; // Data/.vibekey/cache
}

export function programDir(moduleUrl: string = import.meta.url): string {
  // dist/core/paths.js (or src/core/paths.ts) -> program root two levels above src|dist
  return path.resolve(path.dirname(fileURLToPath(moduleUrl)), '..', '..');
}

/** Detect VIBEKEY_ROOT: explicit option > env var > the program folder itself. */
export function detectRoot(opts: { root?: string; env?: NodeJS.ProcessEnv } = {}): string {
  const env = opts.env ?? process.env;
  const chosen = opts.root ?? env.VIBEKEY_ROOT ?? programDir();
  return path.resolve(chosen);
}

/**
 * Installed programs are OS- and CPU-specific, so one drive keeps a folder per Mac flavour next to
 * the Windows one. `Data/`, `Catalog/` and `config.json` are shared.
 */
export function appsDirName(platform: string = process.platform, arch: string = process.arch): string {
  if (platform !== 'darwin') return 'Apps';
  return arch === 'arm64' ? 'Apps-mac' : 'Apps-mac-intel';
}

export function rootPaths(root: string, platform?: string, arch?: string): RootPaths {
  const r = path.resolve(root);
  const apps = path.join(r, appsDirName(platform, arch));
  const state = path.join(r, 'Data', '.vibekey');
  return {
    root: r,
    apps,
    data: path.join(r, 'Data'),
    catalog: path.join(r, 'Catalog'),
    userCatalog: path.join(r, 'Catalog', 'user'),
    config: path.join(r, 'config.json'),
    staging: path.join(apps, '.staging'),
    rollback: path.join(apps, '.rollback'),
    state,
    cache: path.join(state, 'cache'),
  };
}

/** Create the portable folder skeleton and seed bundled catalogs when the root is not the program dir. */
export function ensureRoot(root: string, platform?: string, arch?: string): RootPaths {
  const p = rootPaths(root, platform, arch);
  for (const d of [p.apps, p.data, p.catalog, p.userCatalog, p.state, p.cache]) fs.mkdirSync(d, { recursive: true });
  const bundled = path.join(programDir(), 'Catalog');
  if (path.resolve(bundled) !== path.resolve(p.catalog) && fs.existsSync(bundled)) {
    for (const f of fs.readdirSync(bundled)) {
      const src = path.join(bundled, f);
      const dst = path.join(p.catalog, f);
      if (f.endsWith('.json') && fs.statSync(src).isFile() && !fs.existsSync(dst)) fs.copyFileSync(src, dst);
    }
  }
  return p;
}

export function dirSize(dir: string, seen = new Set<string>()): number {
  let total = 0;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    try {
      if (e.isDirectory()) total += dirSize(full, seen);
      else if (e.isFile()) {
        const s = fs.statSync(full);
        // Hard links share their bytes (uv links a venv to its cache), so count each file once.
        if (s.nlink > 1) {
          const key = `${s.dev}:${s.ino}`;
          if (seen.has(key)) continue;
          seen.add(key);
        }
        total += s.size;
      }
    } catch {
      /* ignore vanished files */
    }
  }
  return total;
}
