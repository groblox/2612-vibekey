import fs from 'node:fs';
import path from 'node:path';
import { writeJsonAtomic } from './config.js';
import { validateManifest, type PackageManifest } from './manifest.js';

export type InstallMethod = 'release' | 'zipball' | 'git' | 'copy' | 'reference' | 'url';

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

export function readInstalled(appDir: string): InstalledInfo | null {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(appDir, STATE_FILE), 'utf8')) as InstalledInfo;
    const v = validateManifest(raw.manifest);
    if (!v.ok || !v.manifest || typeof raw.version !== 'string') return null;
    return { ...raw, manifest: v.manifest };
  } catch {
    return null;
  }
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
