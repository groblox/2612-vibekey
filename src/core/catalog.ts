import fs from 'node:fs';
import path from 'node:path';
import type { VibeKeyConfig } from './config.js';
import { forPlatform, validateManifest, type PackageManifest } from './manifest.js';
import { isAppleDouble, type RootPaths } from './paths.js';

export interface CatalogSource {
  name: string;
  file: string;
  title: string;
  description?: string;
  enabled: boolean;
  count: number;
  user: boolean;
}

export interface LoadedCatalog {
  entries: PackageManifest[];
  sources: CatalogSource[];
  errors: string[];
  /** Ids in an enabled list that have no build for this OS. */
  unsupported: Set<string>;
}

function readJson(file: string): unknown {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function isEnabled(cfg: VibeKeyConfig, name: string): boolean {
  if (name in cfg.catalogs) return cfg.catalogs[name] === true;
  return !name.startsWith('examples-') && name !== 'mine';
}

/** Load `Catalog/*.json` (curated lists, toggleable) plus `Catalog/user/*.json` (saved add-github manifests). */
export function loadCatalog(p: RootPaths, cfg: VibeKeyConfig, platform: string = process.platform, arch: string = process.arch): LoadedCatalog {
  const entries = new Map<string, PackageManifest>();
  const sources: CatalogSource[] = [];
  const errors: string[] = [];
  const unsupported = new Set<string>();

  const add = (m: PackageManifest): void => {
    const here = forPlatform(m, platform, arch);
    if (here) entries.set(m.id, here);
    else unsupported.add(m.id);
  };

  const ingest = (raw: unknown, origin: string): PackageManifest[] => {
    const out: PackageManifest[] = [];
    const list = Array.isArray(raw) ? raw : [raw];
    list.forEach((item, i) => {
      const r = validateManifest(item);
      if (r.ok && r.manifest) out.push(r.manifest);
      else errors.push(`${origin}[${i}]: ${r.errors.join('; ')}`);
    });
    return out;
  };

  let files: string[] = [];
  try {
    files = fs.readdirSync(p.catalog).filter((f) => f.toLowerCase().endsWith('.json') && !isAppleDouble(f)).sort();
  } catch {
    /* no catalog dir */
  }
  for (const f of files) {
    const name = f.replace(/\.json$/i, '');
    const file = path.join(p.catalog, f);
    let doc: { name?: string; description?: string; entries?: unknown };
    try {
      doc = readJson(file) as typeof doc;
    } catch (e) {
      errors.push(`${f}: ${(e as Error).message}`);
      continue;
    }
    const list = Array.isArray(doc) ? doc : doc.entries;
    const items = ingest(list ?? [], f);
    const enabled = isEnabled(cfg, name);
    sources.push({
      name,
      file: f,
      title: (!Array.isArray(doc) && doc.name) || name,
      ...(!Array.isArray(doc) && doc.description ? { description: doc.description } : {}),
      enabled,
      count: items.filter((m) => forPlatform(m, platform, arch)).length,
      user: false,
    });
    if (enabled) for (const m of items) add(m);
  }

  let userFiles: string[] = [];
  try {
    userFiles = fs.readdirSync(p.userCatalog).filter((f) => f.toLowerCase().endsWith('.json') && !isAppleDouble(f)).sort();
  } catch {
    /* none */
  }
  const userItems: PackageManifest[] = [];
  for (const f of userFiles) {
    try {
      const items = ingest(readJson(path.join(p.userCatalog, f)), `user/${f}`);
      userItems.push(...items);
    } catch (e) {
      errors.push(`user/${f}: ${(e as Error).message}`);
    }
  }
  if (userItems.length > 0) {
    sources.push({ name: 'user', file: 'user/', title: 'My GitHub additions', enabled: true, count: userItems.length, user: true });
    for (const m of userItems) add(m); // user manifests override curated ones
  }
  return { entries: [...entries.values()], sources, errors, unsupported };
}

export function saveUserManifest(p: RootPaths, m: PackageManifest): string {
  fs.mkdirSync(p.userCatalog, { recursive: true });
  const file = path.join(p.userCatalog, `${m.id}.json`);
  fs.writeFileSync(file, `${JSON.stringify(m, null, 2)}\n`);
  return file;
}
