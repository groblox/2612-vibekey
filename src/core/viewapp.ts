import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { findByGlob, type Engine } from './engine.js';
import type { PackageManifest, ViewName } from './manifest.js';
import { likelyModel, listFiles, modelDir, presentModel, type FoundFile } from './models.js';

// What the pages that run a model on a person's own files have in common: which package is behind the page,
// whether it is complete, and a place for the file being worked on.

/** The package behind a page: the installed one, or the first that this system could install. */
export function viewApp(engine: Engine, view: ViewName): PackageManifest | undefined {
  const all = engine.listApps().filter(({ manifest: { launch } }) => launch?.kind === 'view' && launch.view === view);
  return (all.find((a) => a.installed) ?? all[0])?.manifest;
}

export interface SetupStatus {
  /** Package behind the page, or null when no enabled catalog has it for this system. */
  id: string | null;
  ready: boolean;
  /** The main model in use, or the one an install would use. */
  model: string | null;
  /** What an install still has to fetch. Models already on this computer are copied instead. */
  downloadBytes: number;
  /** A usable model was found outside VibeKey. */
  foundHere: boolean;
}

/** Read-only: looks for models by name and size, and changes nothing. `found` lists the files it looked at. */
export async function setupStatus(engine: Engine, view: ViewName): Promise<SetupStatus & { found: FoundFile[] }> {
  const m = viewApp(engine, view);
  if (!m) return { id: null, ready: false, model: null, downloadBytes: 0, foundHere: false, found: [] };
  const present = (m.models ?? []).map((s) => presentModel(modelDir(engine.paths, m.id, s), s));
  if (engine.getInstalled(m.id) && present.every(Boolean)) return { id: m.id, ready: true, model: present.at(-1) ?? null, downloadBytes: 0, foundHere: false, found: [] };
  const found = await listFiles(engine.modelPlaces);
  let downloadBytes = 0;
  let foundHere = false;
  let model: string | null = null;
  for (const [i, spec] of (m.models ?? []).entries()) {
    const here = present[i];
    const elsewhere = here ? null : likelyModel(spec, found);
    if (elsewhere) foundHere = true;
    if (!here && !elsewhere) downloadBytes += spec.size;
    model = here ?? elsewhere ?? spec.name; // the main model is the last one listed
  }
  return { id: m.id, ready: false, model, downloadBytes, foundHere, found };
}

/** The installed package behind a page with its program and data folder, or an error that says what to do. */
export function readyApp(engine: Engine, view: ViewName): { manifest: PackageManifest; program: string; dataDir: string } {
  const manifest = viewApp(engine, view);
  const info = manifest && engine.getInstalled(manifest.id);
  if (!info) throw new Error(`${manifest?.name ?? 'This'} is not set up yet. Install it first.`);
  for (const s of manifest.models ?? []) if (!presentModel(modelDir(engine.paths, manifest.id, s), s)) throw new Error(`${s.name} is missing or incomplete. Install ${manifest.name} again to repair it.`);
  const pattern = manifest.launch?.kind === 'view' ? manifest.launch.path : '';
  const program = findByGlob(engine.resolveAppRoot(info), pattern);
  if (!program) throw new Error(`${pattern} was not found. Install ${manifest.name} again to repair it.`);
  return { manifest, program, dataDir: path.join(engine.paths.data, manifest.id) };
}

/** A path for a file that is being worked on. Files left by a crash are cleared here after a day. */
export function scratchFile(dataDir: string, extension = ''): string {
  const dir = path.join(dataDir, '.tmp');
  fs.mkdirSync(dir, { recursive: true });
  for (const name of fs.readdirSync(dir)) {
    const old = path.join(dir, name);
    try {
      if (Date.now() - fs.statSync(old).mtimeMs > 24 * 3600_000) fs.rmSync(old, { force: true });
    } catch {
      /* in use or just removed */
    }
  }
  return path.join(dir, `${randomBytes(6).toString('hex')}${extension}`);
}
