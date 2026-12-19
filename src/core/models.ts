import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { ModelFiles, ModelSpec } from './manifest.js';
import { isAppleDouble, resolveInside, type RootPaths } from './paths.js';

// Large data files a tool cannot work without (`models` in a manifest). They live in Data/<id>/models/, so
// updates and rollbacks of the program leave them alone, and a copy already on the computer saves the download.

export interface FoundFile {
  path: string;
  size: number;
}

export const modelDir = (paths: RootPaths, id: string, spec: ModelSpec): string => resolveInside(path.join(paths.data, id, 'models'), spec.folder, 'model folder');

/** The versions of a model that will do, best first. */
const versions = (spec: ModelSpec): { name: string; files: ModelFiles }[] => [{ name: spec.name, files: spec.files }, ...(spec.alternatives ?? [])];

export async function sha256File(file: string): Promise<string> {
  const hash = createHash('sha256');
  await pipeline(fs.createReadStream(file, { highWaterMark: 1024 * 1024 }), hash);
  return hash.digest('hex');
}

const sizeOf = (file: string): number => {
  try {
    const st = fs.statSync(file);
    return st.isFile() ? st.size : -1;
  } catch {
    return -1;
  }
};

/** Name of the version present in `dir`, judged by file sizes; null when a file is missing or cut short. */
export function presentModel(dir: string, spec: ModelSpec): string | null {
  return versions(spec).find((v) => Object.entries(v.files).every(([name, f]) => sizeOf(path.join(dir, name)) === f.size))?.name ?? null;
}

/** Like {@link presentModel}, but reads the files: two versions can be equally large. */
export async function verifiedModel(dir: string, spec: ModelSpec): Promise<string | null> {
  if (!presentModel(dir, spec)) return null;
  const found = new Map<string, string>();
  for (const name of Object.keys(spec.files)) found.set(name, await sha256File(path.join(dir, name)));
  return versions(spec).find((v) => Object.entries(v.files).every(([name, f]) => found.get(name) === f.sha256))?.name ?? null;
}

/** Folders where speech apps, chat apps and model tools on this computer keep their downloads. Only these are looked at. */
export function modelPlaces(env: NodeJS.ProcessEnv = process.env, platform: string = process.platform, home: string = os.homedir()): string[] {
  const cache = path.join(home, '.cache');
  const places = [
    env.HF_HUB_CACHE ?? path.join(env.HF_HOME ?? path.join(cache, 'huggingface'), 'hub'),
    path.join(cache, 'whisper'),
    path.join(cache, 'whisper.cpp'),
    path.join(cache, 'sherpa-onnx'),
    path.join(cache, 'torch', 'NeMo'),
    path.join(home, 'Documents', 'huggingface', 'models'),
    path.join(home, '.lmstudio', 'models'),
    path.join(cache, 'lm-studio', 'models'),
    path.join(env.OLLAMA_MODELS ?? path.join(home, '.ollama', 'models'), 'blobs'),
    env.LLAMA_CACHE ?? path.join(cache, 'llama.cpp'),
    path.join(home, 'Downloads'),
  ];
  const apps = (base: string | undefined, ...names: string[]) => {
    if (base) places.push(...names.map((n) => path.join(base, n)));
  };
  if (platform === 'win32') {
    apps(env.APPDATA, 'com.pais.handy', path.join('Subtitle Edit', 'Whisper'));
    apps(env.LOCALAPPDATA, 'Buzz', 'llama.cpp', path.join('whisper', 'whisper'));
  } else if (platform === 'darwin') {
    apps(path.join(home, 'Library', 'Application Support'), 'com.pais.handy', 'MacWhisper', 'superwhisper', 'FluidAudio', 'com.prakashjoshipax.VoiceInk');
    apps(path.join(home, 'Library', 'Caches'), 'Buzz', 'llama.cpp');
  }
  return [...new Set(places)];
}

/** Files under `places`. Read-only, and bounded so that a crowded Downloads folder stays quick. */
export async function listFiles(places: string[], limits: { depth?: number; entries?: number } = {}): Promise<FoundFile[]> {
  const out: FoundFile[] = [];
  for (const place of places) {
    let budget = limits.entries ?? 20_000;
    const walk = async (dir: string, depth: number): Promise<void> => {
      let entries: fs.Dirent[];
      try {
        entries = await fs.promises.readdir(dir, { withFileTypes: true });
      } catch {
        return; // not there, or not ours to read
      }
      entries = entries.filter((e) => !isAppleDouble(e.name)).slice(0, Math.max(0, budget));
      budget -= entries.length;
      const files = entries.filter((e) => !e.isDirectory()).map((e) => path.join(dir, e.name));
      // stat() follows links: Hugging Face links its snapshots to the real files.
      const stats = await Promise.all(files.map((f) => fs.promises.stat(f).catch(() => null)));
      stats.forEach((st, i) => st?.isFile() && out.push({ path: files[i]!, size: st.size }));
      if (depth === 0) return;
      for (const e of entries) if (e.isDirectory() && e.name !== 'node_modules' && e.name !== '.git') await walk(path.join(dir, e.name), depth - 1);
    };
    await walk(place, limits.depth ?? 6);
  }
  return out;
}

/** Which version can be put together from `found` by size alone: quick, for telling the person what will happen. */
export function likelyModel(spec: ModelSpec, found: FoundFile[]): string | null {
  const sizes = new Set(found.map((f) => f.size));
  return versions(spec).find((v) => Object.values(v.files).every((f) => sizes.has(f.size)))?.name ?? null;
}

/** Copy a complete version of the model out of `found` into `dest`. Every file is matched by SHA-256, never by name. */
export async function copyFoundModel(spec: ModelSpec, found: FoundFile[], dest: string): Promise<{ name: string; from: string } | null> {
  const hashes = new Map<string, string>();
  for (const v of versions(spec)) {
    const picks: [name: string, source: string][] = [];
    for (const [name, want] of Object.entries(v.files)) {
      for (const f of found) {
        if (f.size !== want.size) continue;
        try {
          if (!hashes.has(f.path)) hashes.set(f.path, await sha256File(f.path));
        } catch {
          continue; // locked or gone
        }
        if (hashes.get(f.path) === want.sha256) {
          picks.push([name, f.path]);
          break;
        }
      }
    }
    if (picks.length !== Object.keys(v.files).length) continue;
    fs.mkdirSync(dest, { recursive: true });
    for (const [name, source] of picks) await fs.promises.copyFile(source, resolveInside(dest, name, 'model file'));
    const largest = picks.reduce((a, b) => (sizeOf(a[1]) >= sizeOf(b[1]) ? a : b));
    return { name: v.name, from: path.dirname(largest[1]) };
  }
  return null;
}

export interface SpeechModel {
  name: string;
  path: string;
  size: number;
}

/** Speech models among `found` that belong to other apps, one line per model. */
export function otherSpeechModels(found: FoundFile[]): SpeechModel[] {
  const models = new Map<string, SpeechModel>();
  for (const f of found) {
    const parts = f.path.split(/[\\/]/);
    const file = parts.at(-1)!;
    let name: string | undefined;
    let dir = path.dirname(f.path);
    const ggml = /^ggml-(.+)\.bin$/i.exec(file);
    const repo = parts.find((p) => /^models--.+--.*(whisper|parakeet|canary|moonshine|sensevoice)/i.test(p));
    const folder = parts.slice(0, -1).findLast((p) => /(whisper|parakeet|canary|moonshine|sense-?voice)[-_.].*\w/i.test(p) && !/^models--|^com\./i.test(p));
    if (ggml) [name, dir] = [`Whisper ${ggml[1]}`, f.path];
    else if (/\.pt$/i.test(file) && parts.at(-2) === 'whisper') [name, dir] = [`Whisper ${file.replace(/\.pt$/i, '')}`, f.path];
    else if (repo) {
      // Blobs are the files themselves; snapshots only point at them.
      if (parts.includes('snapshots')) continue;
      [name, dir] = [repo.split('--').slice(2).join('--'), f.path.slice(0, f.path.indexOf(repo) + repo.length)];
    } else if (folder && /\.(onnx|bin|safetensors|nemo|gguf|mlmodelc|data|ort)$/i.test(file)) [name, dir] = [folder, f.path.slice(0, f.path.lastIndexOf(folder) + folder.length)];
    if (!name) continue;
    const known = models.get(dir);
    if (known) known.size += f.size;
    else models.set(dir, { name, path: dir, size: f.size });
  }
  return [...models.values()].filter((m) => m.size > 10 * 1024 ** 2).sort((a, b) => b.size - a.size);
}
