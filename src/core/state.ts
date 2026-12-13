import fs from 'node:fs';
import path from 'node:path';
import { writeJsonAtomic } from './config.js';
import { validateManifest, type PackageManifest } from './manifest.js';

export type InstallMethod = 'release' | 'zipball' | 'git' | 'copy' | 'reference' | 'url' | 'installer' | 'download';

export interface InstalledInfo {
  id: string;
  type: PackageManifest['type'];
  /** Human label: release tag, `branch@sha7`, or `local`. */
  version: string;
  installedAt: string;
  updatedAt?: string;
  method: InstallMethod;
  manifest: PackageManifest;
  source?: {
    repo?: string;
    tag?: string;
    branch?: string;
    commit?: string;
    assetName?: string;
    sha256?: string;
    size?: number;
  };
  /** git method only: commit to return to on rollback. */
  previousCommit?: string;
  /** git method only: tracked files `setup` rewrote (path -> SHA-256), so they don't count as user edits. */
  setupChanges?: Record<string, string>;
  previousVersion?: string;
  /** reference mode: path (relative to root) of the wrapped folder. */
  reference?: string;
  warnings?: string[];
}

export const STATE_FILE = '.vibekey.json';

export type StateRead = { ok: true; info: InstalledInfo } | { ok: false; reason: string; raw?: unknown };

/** Read an app folder's state file, explaining why when it cannot be used. Never writes, never throws. */
export function readState(appDir: string): StateRead {
  let text: string;
  try {
    text = fs.readFileSync(path.join(appDir, STATE_FILE), 'utf8');
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    return { ok: false, reason: code === 'ENOENT' ? `${STATE_FILE} is missing` : `${STATE_FILE} cannot be read (${code})` };
  }
  let raw: InstalledInfo | null;
  try {
    raw = JSON.parse(text) as InstalledInfo | null;
  } catch {
    return { ok: false, reason: `${STATE_FILE} is corrupt (not valid JSON)` };
  }
  const invalid = (why: string): StateRead => ({ ok: false, reason: `${STATE_FILE} is invalid: ${why}`, raw });
  if (typeof raw !== 'object' || raw === null) return invalid('not an object');
  const v = validateManifest(raw.manifest);
  if (!v.ok || !v.manifest) return invalid(v.errors.join('; '));
  if (raw.id !== v.manifest.id) return invalid('id: does not match the manifest id');
  if (typeof raw.version !== 'string') return invalid('version: must be a string');
  if (raw.reference !== undefined && typeof raw.reference !== 'string') return invalid('reference: must be a string');
  return { ok: true, info: { ...raw, manifest: v.manifest } };
}

export function readInstalled(appDir: string): InstalledInfo | null {
  const r = readState(appDir);
  return r.ok ? r.info : null;
}

export function writeInstalled(appDir: string, info: InstalledInfo): void {
  fs.mkdirSync(appDir, { recursive: true });
  writeJsonAtomic(path.join(appDir, STATE_FILE), info);
}

export interface UpdateInfo {
  id: string;
  latest?: string;
  installed?: string;
  available: boolean;
  assetName?: string;
  checkedAt: string;
  /** True when the GitHub repo and (for releases) the asset pattern resolved cleanly. */
  resolved: boolean;
  error?: string;
  note?: string;
}

export interface UpdateCache {
  checkedAt?: string;
  results: Record<string, UpdateInfo>;
}

export function loadUpdateCache(file: string): UpdateCache {
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8')) as UpdateCache;
    return { checkedAt: j.checkedAt, results: j.results ?? {} };
  } catch {
    return { results: {} };
  }
}

export function saveUpdateCache(file: string, c: UpdateCache): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeJsonAtomic(file, c);
}
