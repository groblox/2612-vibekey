import { createHash } from 'node:crypto';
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

/** macOS writes `._name` beside a file on a drive that is not APFS or HFS+ (exFAT, FAT32, NTFS). They are not part of any program. */
export const isAppleDouble = (name: string): boolean => name.startsWith('._');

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

let unpackedDir: string | undefined;
/** The packaged program has no folder of its own to read the page and catalogs from; it names one here. */
export const setProgramDir = (dir: string): void => void (unpackedDir = dir);

export function programDir(moduleUrl: string = import.meta.url): string {
  if (unpackedDir) return unpackedDir;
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
export const APPS_DIRS = { Apps: 'Windows', 'Apps-mac': 'Macs with an Apple processor', 'Apps-mac-intel': 'Macs with an Intel processor' } as const;

export function appsDirName(platform: string = process.platform, arch: string = process.arch): keyof typeof APPS_DIRS {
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

/** Create the portable folder skeleton and bring in the bundled catalogs when the root is not the program dir. */
export function ensureRoot(root: string, platform?: string, arch?: string): RootPaths {
  const p = rootPaths(root, platform, arch);
  for (const d of [p.apps, p.data, p.catalog, p.userCatalog, p.state, p.cache]) fs.mkdirSync(d, { recursive: true });
  const bundled = path.join(programDir(), 'Catalog');
  if (path.resolve(bundled) !== path.resolve(p.catalog) && fs.existsSync(bundled)) {
    syncCatalogs(bundled, p);
  }
  return p;
}

/**
 * Keep a separate root's copies of the shipped catalogs current. A copy the user edited is left alone;
 * one whose origin is unknown (made before this record existed) is replaced and kept as `.bak`.
 */
function syncCatalogs(bundled: string, p: RootPaths): void {
  const record = path.join(p.state, 'catalog-copies.json');
  const hash = (file: string): string | undefined => (fs.existsSync(file) ? createHash('sha256').update(fs.readFileSync(file)).digest('hex') : undefined);
  let copied: Record<string, string> = {};
  try {
    copied = JSON.parse(fs.readFileSync(record, 'utf8')) as Record<string, string>;
  } catch {
    /* first run */
  }
  let changed = false;
  for (const f of fs.readdirSync(bundled).filter((n) => !isAppleDouble(n))) {
    const src = path.join(bundled, f);
    const dst = path.join(p.catalog, f);
    if (!f.endsWith('.json') || !fs.statSync(src).isFile()) continue;
    const shipped = hash(src)!;
    const current = hash(dst);
    if (current !== undefined && current !== shipped) {
      if (copied[f] && copied[f] !== current) continue; // edited by the user
      if (!copied[f]) fs.copyFileSync(dst, `${dst}.bak`);
    }
    if (current !== shipped) fs.copyFileSync(src, dst);
    if (copied[f] !== shipped) {
      copied[f] = shipped;
      changed = true;
    }
  }
  if (changed) fs.writeFileSync(record, `${JSON.stringify(copied, null, 2)}\n`);
}

/** Bytes under `dir`. Asynchronous, because a large kit has tens of thousands of files and the launcher must keep answering. */
export async function dirSize(dir: string, seen = new Set<string>()): Promise<number> {
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  let total = 0;
  for (let i = 0; i < entries.length; i += 32) {
    const sizes = await Promise.all(
      entries.slice(i, i + 32).map(async (e) => {
        const full = path.join(dir, e.name);
        if (!e.isFile()) return 0;
        const s = await fs.promises.stat(full).catch(() => null); // it may have just vanished
        if (!s) return 0;
        // Hard links share their bytes (uv links a venv to its cache), so count each file once.
        if (s.nlink > 1) {
          const key = `${s.dev}:${s.ino}`;
          if (seen.has(key)) return 0;
          seen.add(key);
        }
        return s.size;
      }),
    );
    for (const n of sizes) total += n;
  }
  for (const e of entries) if (e.isDirectory()) total += await dirSize(path.join(dir, e.name), seen);
  return total;
}

/** Bytes under each folder of `dir`, by name; files lying directly in it are together under the empty name. */
export async function childSizes(dir: string): Promise<Map<string, number>> {
  const seen = new Set<string>();
  const sizes = new Map<string, number>();
  const entries = await fs.promises.readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const e of entries) {
    if (e.isDirectory()) sizes.set(e.name, await dirSize(path.join(dir, e.name), seen));
    else if (e.isFile()) sizes.set('', (sizes.get('') ?? 0) + ((await fs.promises.stat(path.join(dir, e.name)).catch(() => null))?.size ?? 0));
  }
  return sizes;
}

/**
 * Remove a scratch file or folder without holding up anything else. Windows refuses while a virus scanner or the
 * search index looks at it; what cannot be removed now is cleared another day.
 */
export const discard = (target: string): Promise<void> => fs.promises.rm(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => undefined);
