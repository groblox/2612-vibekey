import fs from 'node:fs';
import type { RootPaths } from './paths.js';

export interface VibeKeyConfig {
  version: 1;
  host: string;
  port: number;
  pinned: string[];
  /** Catalog file (name without .json) -> enabled. Unknown catalogs default to enabled, except `examples-*` and `mine`. */
  catalogs: Record<string, boolean>;
  /** Allow falling back to `gh auth token` for GitHub API rate limits. */
  useGhToken: boolean;
  /** Open the UI in an app-mode Edge/Chrome window rather than a normal tab. */
  appMode: boolean;
}

export const DEFAULT_CONFIG: VibeKeyConfig = {
  version: 1,
  host: '127.0.0.1',
  port: 4490,
  pinned: [],
  catalogs: { starter: true, mine: false, 'examples-ben-vibe': false },
  useGhToken: true,
  appMode: true,
};

export function writeJsonAtomic(file: string, data: unknown): void {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`);
  fs.renameSync(tmp, file);
}

export function loadConfig(p: RootPaths): VibeKeyConfig {
  let raw: Partial<VibeKeyConfig> = {};
  try {
    raw = JSON.parse(fs.readFileSync(p.config, 'utf8')) as Partial<VibeKeyConfig>;
  } catch {
    /* first run or unreadable: fall back to defaults */
  }
  const port = Number.isInteger(raw.port) && raw.port! >= 0 && raw.port! <= 65535 ? raw.port! : DEFAULT_CONFIG.port;
  return {
    version: 1,
    host: raw.host === 'localhost' ? 'localhost' : '127.0.0.1',
    port,
    pinned: Array.isArray(raw.pinned) ? raw.pinned.filter((x): x is string => typeof x === 'string') : [],
    catalogs: { ...DEFAULT_CONFIG.catalogs, ...(raw.catalogs && typeof raw.catalogs === 'object' ? raw.catalogs : {}) },
    useGhToken: raw.useGhToken !== false,
    appMode: raw.appMode !== false,
  };
}

export function saveConfig(p: RootPaths, cfg: VibeKeyConfig): void {
  writeJsonAtomic(p.config, cfg);
}
