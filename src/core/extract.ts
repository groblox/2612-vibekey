import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import yauzl from 'yauzl';
import { assertRelativeSafe, resolveInside } from './paths.js';

export interface ExtractOptions {
  /** Drop a single shared top-level folder (e.g. `ffmpeg-9.1-essentials_build/`). Default true. */
  stripTopLevel?: boolean;
  maxEntries?: number;
  maxTotalBytes?: number;
}

export interface ExtractResult {
  files: number;
  bytes: number;
  strippedTopLevel?: string;
}

export class ArchiveError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ArchiveError';
  }
}

interface PlannedEntry {
  entry: yauzl.Entry;
  rel: string; // safe, normalized, post-strip
  isDir: boolean;
}

function openZip(file: string): Promise<yauzl.ZipFile> {
  return new Promise((resolve, reject) => {
    yauzl.open(file, { lazyEntries: true, autoClose: false, decodeStrings: true, validateEntrySizes: true }, (err, zf) => {
      if (err || !zf) reject(new ArchiveError(`cannot read zip: ${err?.message ?? 'unknown error'}`));
      else resolve(zf);
    });
  });
}

function readAllEntries(zf: yauzl.ZipFile, maxEntries: number): Promise<yauzl.Entry[]> {
  return new Promise((resolve, reject) => {
    const out: yauzl.Entry[] = [];
    zf.on('entry', (e: yauzl.Entry) => {
      out.push(e);
      if (out.length > maxEntries) {
        reject(new ArchiveError(`archive has more than ${maxEntries} entries`));
        return;
      }
      zf.readEntry();
    });
    zf.on('end', () => resolve(out));
    zf.on('error', (e) => reject(new ArchiveError(e.message)));
    zf.readEntry();
  });
}

function isSymlink(e: yauzl.Entry): boolean {
  const mode = (e.externalFileAttributes >>> 16) & 0xffff;
  return (mode & 0o170000) === 0o120000;
}

/**
 * Validate every entry of the archive BEFORE writing anything (Zip Slip / traversal / absolute paths /
 * drive letters / symlinks / size bombs), then extract into `destDir`.
 */
export async function extractZip(zipFile: string, destDir: string, opts: ExtractOptions = {}): Promise<ExtractResult> {
  const maxEntries = opts.maxEntries ?? 200_000;
  const maxTotal = opts.maxTotalBytes ?? 8 * 1024 ** 3;
  const zf = await openZip(zipFile);
  try {
    const entries = await readAllEntries(zf, maxEntries);
    const planned = planEntries(entries, opts.stripTopLevel !== false, maxTotal);
    fs.mkdirSync(destDir, { recursive: true });
    let files = 0;
    let bytes = 0;
    for (const p of planned.items) {
      const target = resolveInside(destDir, p.rel, `archive entry "${p.entry.fileName}"`);
      if (p.isDir) {
        fs.mkdirSync(target, { recursive: true });
        continue;
      }
      fs.mkdirSync(path.dirname(target), { recursive: true });
      const stream = await new Promise<NodeJS.ReadableStream>((resolve, reject) => {
        zf.openReadStream(p.entry, (err, s) => (err || !s ? reject(new ArchiveError(err?.message ?? 'cannot read entry')) : resolve(s)));
      });
      await pipeline(stream, fs.createWriteStream(target, { flags: 'wx' }));
      files++;
      bytes += p.entry.uncompressedSize;
    }
    return { files, bytes, ...(planned.stripped ? { strippedTopLevel: planned.stripped } : {}) };
  } finally {
    zf.close();
  }
}

/** Pure planning step, exported for unit tests: throws ArchiveError/PathSecurityError on any unsafe entry. */
export function planEntries(entries: yauzl.Entry[], strip: boolean, maxTotal: number): { items: PlannedEntry[]; stripped?: string } {
  const staged: { entry: yauzl.Entry; segs: string[]; isDir: boolean }[] = [];
  let total = 0;
  const seen = new Set<string>();
  for (const entry of entries) {
    if (entry.fileName.startsWith('__MACOSX/')) continue;
    const isDir = entry.fileName.endsWith('/') || entry.fileName.endsWith('\\');
    const safe = assertRelativeSafe(entry.fileName, `archive entry "${entry.fileName}"`);
    if (isSymlink(entry)) throw new ArchiveError(`archive entry "${entry.fileName}" is a symbolic link`);
    total += entry.uncompressedSize;
    if (total > maxTotal) throw new ArchiveError(`archive expands beyond the ${maxTotal} byte limit`);
    const key = safe.toLowerCase();
    if (!isDir && seen.has(key)) throw new ArchiveError(`archive contains duplicate entry "${safe}"`);
    seen.add(key);
    staged.push({ entry, segs: safe.split('/'), isDir });
  }
  let stripped: string | undefined;
  if (strip && staged.length > 0) {
    const first = staged[0]!.segs[0]!;
    const sharesTop = staged.every((s) => s.segs[0] === first);
    const hasNested = staged.some((s) => s.segs.length > 1);
    if (sharesTop && hasNested) stripped = first;
  }
  const items: PlannedEntry[] = [];
  for (const s of staged) {
    const segs = stripped ? s.segs.slice(1) : s.segs;
    if (segs.length === 0) continue; // the top folder entry itself
    items.push({ entry: s.entry, rel: segs.join('/'), isDir: s.isDir });
  }
  return { items, ...(stripped ? { stripped } : {}) };
}

export function looksLikeZip(file: string): boolean {
  try {
    const fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(4);
    fs.readSync(fd, buf, 0, 4, 0);
    fs.closeSync(fd);
    return buf[0] === 0x50 && buf[1] === 0x4b && (buf[2] === 3 || buf[2] === 5);
  } catch {
    return false;
  }
}
