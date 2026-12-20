import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';
import yauzl from 'yauzl';
import { assertRelativeSafe, isAppleDouble, isInside, resolveInside } from './paths.js';

export interface ExtractOptions {
  /** Drop a single shared top-level folder (e.g. `ffmpeg-9.1-essentials_build/`). Default true. */
  stripTopLevel?: boolean;
  maxEntries?: number;
  maxTotalBytes?: number;
  /** macOS only: application bundles rely on relative symlinks. Each must stay inside the destination. */
  allowSymlinks?: boolean;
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

const MAX_ENTRIES = 200_000;
const MAX_TOTAL = 8 * 1024 ** 3;

/** One archive member, independent of the archive format. */
interface RawEntry<S> {
  name: string;
  isDir: boolean;
  size: number;
  mode: number;
  /** Symlink target. */
  link?: string;
  source: S;
}

interface PlannedEntry<S> extends RawEntry<S> {
  rel: string; // safe, normalized, post-strip
}

/** Pure planning step: throws ArchiveError/PathSecurityError on any unsafe entry, before anything is written. */
function planEntries<S>(entries: RawEntry<S>[], opts: ExtractOptions): { items: PlannedEntry<S>[]; stripped?: string } {
  const maxTotal = opts.maxTotalBytes ?? MAX_TOTAL;
  const staged: { entry: RawEntry<S>; segs: string[] }[] = [];
  let total = 0;
  const seen = new Set<string>();
  for (const entry of entries) {
    const unified = entry.name.replace(/\\/g, '/');
    // macOS Finder / resource-fork clutter, and the "./" root entry some tar tools write.
    if (unified.startsWith('__MACOSX/') || /(^|\/)(\._[^/]*|\.DS_Store)$/.test(unified) || /^(\.\/?)+$/.test(unified)) continue;
    const safe = assertRelativeSafe(entry.name, `archive entry "${entry.name}"`);
    if (entry.link !== undefined && !opts.allowSymlinks) throw new ArchiveError(`archive entry "${entry.name}" is a symbolic link`);
    total += entry.size;
    if (total > maxTotal) throw new ArchiveError(`archive expands beyond the ${maxTotal} byte limit`);
    const key = safe.toLowerCase();
    if (!entry.isDir && seen.has(key)) throw new ArchiveError(`archive contains duplicate entry "${safe}"`);
    seen.add(key);
    staged.push({ entry, segs: safe.split('/') });
  }
  let stripped: string | undefined;
  if (opts.stripTopLevel !== false && staged.length > 0) {
    const first = staged[0]!.segs[0]!;
    const sharesTop = staged.every((s) => s.segs[0] === first);
    const hasNested = staged.some((s) => s.segs.length > 1);
    // A wrapper is a folder: a file or link by that name is content, not packaging.
    const isFolder = staged.every((s) => s.segs.length > 1 || s.entry.isDir);
    // A lone `Foo.app/` is the application itself, not a wrapper folder.
    if (sharesTop && hasNested && isFolder && !/\.app$/i.test(first)) stripped = first;
  }
  const items: PlannedEntry<S>[] = [];
  for (const s of staged) {
    const segs = stripped ? s.segs.slice(1) : s.segs;
    if (segs.length === 0) continue; // the top folder entry itself
    items.push({ ...s.entry, rel: segs.join('/') });
  }
  checkLinks(items);
  return { items, ...(stripped ? { stripped } : {}) };
}

function checkLinks(items: PlannedEntry<unknown>[]): void {
  const links = new Set<string>();
  for (const i of items) {
    if (i.link === undefined) continue;
    const to = path.posix.join(path.posix.dirname(i.rel), i.link);
    if (!i.link || i.link.includes('\0') || i.link.includes('\\') || i.link.startsWith('/') || to === '..' || to.startsWith('../')) {
      throw new ArchiveError(`symbolic link "${i.rel}" points outside the package`);
    }
    links.add(i.rel.toLowerCase());
  }
  if (!links.size) return;
  for (const i of items) {
    const segs = i.rel.toLowerCase().split('/');
    for (let n = 1; n < segs.length; n++) {
      if (links.has(segs.slice(0, n).join('/'))) throw new ArchiveError(`archive entry "${i.rel}" is written through a symbolic link`);
    }
  }
}

/** Every symlink under `dir` must resolve (through any chain of links) to something inside `dir`. */
export function assertLinksInside(dir: string): void {
  // `.native` follows links the way the OS will. The JS `realpathSync` collapses `..` textually first,
  // which lets a chain of links pass the check while really leading outside.
  const base = fs.realpathSync.native(dir);
  const walk = (d: string): void => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, e.name);
      if (e.isDirectory()) walk(full);
      if (!e.isSymbolicLink()) continue;
      let real: string;
      try {
        real = fs.realpathSync.native(full);
      } catch {
        throw new ArchiveError(`symbolic link "${path.relative(dir, full)}" is broken`);
      }
      if (!isInside(base, real)) throw new ArchiveError(`symbolic link "${path.relative(dir, full)}" points outside the package`);
    }
  };
  walk(dir);
}

async function writeEntries<S>(destDir: string, items: PlannedEntry<S>[], open: (source: S) => Promise<Readable>): Promise<{ files: number; bytes: number }> {
  fs.mkdirSync(destDir, { recursive: true });
  let files = 0;
  let bytes = 0;
  for (const p of items) {
    if (p.link !== undefined) continue;
    const target = resolveInside(destDir, p.rel, `archive entry "${p.name}"`);
    if (p.isDir) {
      fs.mkdirSync(target, { recursive: true });
      continue;
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    await pipeline(await open(p.source), fs.createWriteStream(target, { flags: 'wx' }));
    if (p.mode & 0o111) fs.chmodSync(target, 0o755);
    files++;
    bytes += p.size;
  }
  // Links go in last, so no file is ever written through one.
  const links = items.filter((p) => p.link !== undefined);
  for (const p of links) {
    const target = resolveInside(destDir, p.rel, `archive entry "${p.name}"`);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.symlinkSync(p.link!, target);
  }
  if (links.length) assertLinksInside(destDir);
  return { files, bytes };
}

// ───────────────────────── zip ─────────────────────────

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

function zipStream(zf: yauzl.ZipFile, entry: yauzl.Entry): Promise<Readable> {
  return new Promise((resolve, reject) => {
    zf.openReadStream(entry, (err, s) => (err || !s ? reject(new ArchiveError(err?.message ?? 'cannot read entry')) : resolve(s as Readable)));
  });
}

async function zipLinkTarget(zf: yauzl.ZipFile, entry: yauzl.Entry): Promise<string> {
  if (entry.uncompressedSize > 4096) throw new ArchiveError(`symbolic link "${entry.fileName}" has an oversized target`);
  const chunks: Buffer[] = [];
  for await (const c of await zipStream(zf, entry)) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * Validate every entry of the archive BEFORE writing anything (Zip Slip / traversal / absolute paths /
 * drive letters / symlinks / size bombs), then extract into `destDir`.
 */
export async function extractZip(zipFile: string, destDir: string, opts: ExtractOptions = {}): Promise<ExtractResult> {
  const zf = await openZip(zipFile);
  try {
    const raw: RawEntry<yauzl.Entry>[] = [];
    for (const e of await readAllEntries(zf, opts.maxEntries ?? MAX_ENTRIES)) {
      const mode = (e.externalFileAttributes >>> 16) & 0xffff;
      const isLink = (mode & 0o170000) === 0o120000;
      raw.push({
        name: e.fileName,
        isDir: e.fileName.endsWith('/') || e.fileName.endsWith('\\'),
        size: e.uncompressedSize,
        mode,
        // Without permission to link, the target is irrelevant: planning rejects the entry.
        ...(isLink ? { link: opts.allowSymlinks ? await zipLinkTarget(zf, e) : '' } : {}),
        source: e,
      });
    }
    const planned = planEntries(raw, opts);
    const written = await writeEntries(destDir, planned.items, (e) => zipStream(zf, e));
    return { ...written, ...(planned.stripped ? { strippedTopLevel: planned.stripped } : {}) };
  } finally {
    zf.close();
  }
}

export function looksLikeZip(file: string): boolean {
  const buf = magic(file);
  return buf[0] === 0x50 && buf[1] === 0x4b && (buf[2] === 3 || buf[2] === 5);
}

function magic(file: string): Buffer {
  const buf = Buffer.alloc(4);
  try {
    const fd = fs.openSync(file, 'r');
    fs.readSync(fd, buf, 0, 4, 0);
    fs.closeSync(fd);
  } catch {
    /* unreadable: matches nothing */
  }
  return buf;
}

// ───────────────────────── tar / tar.gz ─────────────────────────

/** Passes data through until it exceeds `max` bytes. */
function limit(max: number): Transform {
  let seen = 0;
  return new Transform({
    transform(chunk: Buffer, _enc, cb) {
      seen += chunk.length;
      if (seen > max) cb(new ArchiveError(`archive expands beyond the ${max} byte limit`));
      else cb(null, chunk);
    },
  });
}

interface TarSpan {
  offset: number;
  size: number;
}

const BLOCK = 512;

function cstr(b: Buffer, start: number, length: number): string {
  const field = b.subarray(start, start + length);
  const end = field.indexOf(0);
  return field.toString('utf8', 0, end === -1 ? length : end);
}

function tarNumber(b: Buffer, start: number, length: number): number {
  if (b[start]! & 0x80) {
    // GNU base-256, used for values that do not fit in octal.
    let n = b[start]! & 0x7f;
    for (let i = start + 1; i < start + length; i++) n = n * 256 + b[i]!;
    return n;
  }
  const s = cstr(b, start, length).trim();
  if (s && !/^[0-7]+$/.test(s)) throw new ArchiveError('corrupt tar header');
  return s ? parseInt(s, 8) : 0;
}

/** pax records: "<length> <key>=<value>\n". */
function paxRecords(data: Buffer): Record<string, string> {
  const out: Record<string, string> = {};
  for (let pos = 0; pos < data.length; ) {
    const space = data.indexOf(0x20, pos);
    const length = space === -1 ? NaN : Number(data.toString('utf8', pos, space));
    if (!(length > 0) || pos + length > data.length) break;
    const record = data.toString('utf8', space + 1, pos + length - 1);
    const eq = record.indexOf('=');
    if (eq > 0) out[record.slice(0, eq)] = record.slice(eq + 1);
    pos += length;
  }
  return out;
}

function readTar(fd: number, fileSize: number, maxEntries: number): RawEntry<TarSpan>[] {
  const read = (offset: number, size: number): Buffer => {
    const b = Buffer.alloc(size);
    if (fs.readSync(fd, b, 0, size, offset) !== size) throw new ArchiveError('truncated tar archive');
    return b;
  };
  const out: RawEntry<TarSpan>[] = [];
  let pos = 0;
  let next: { name?: string; link?: string; size?: number } = {};
  while (pos + BLOCK <= fileSize) {
    const h = read(pos, BLOCK);
    if (h.every((x) => x === 0)) break;
    let sum = 0;
    for (let i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? 0x20 : h[i]!;
    if (sum !== tarNumber(h, 148, 8)) throw new ArchiveError('not a tar archive (bad header checksum)');
    const type = String.fromCharCode(h[156]!);
    const size = next.size ?? tarNumber(h, 124, 12);
    const offset = pos + BLOCK;
    if (offset + size > fileSize) throw new ArchiveError('truncated tar archive');
    pos = offset + Math.ceil(size / BLOCK) * BLOCK;

    if (type === 'L' || type === 'K' || type === 'x' || type === 'g') {
      if (size > 1024 * 1024) throw new ArchiveError('oversized tar header record');
      const data = read(offset, size);
      if (type === 'L') next.name = cstr(data, 0, data.length);
      else if (type === 'K') next.link = cstr(data, 0, data.length);
      else if (type === 'x') {
        const r = paxRecords(data);
        next = { ...next, ...(r.path ? { name: r.path } : {}), ...(r.linkpath ? { link: r.linkpath } : {}), ...(r.size ? { size: Number(r.size) } : {}) };
      }
      continue;
    }

    const prefix = cstr(h, 257, 6).startsWith('ustar') ? cstr(h, 345, 155) : '';
    const name = next.name ?? (prefix ? `${prefix}/${cstr(h, 0, 100)}` : cstr(h, 0, 100));
    const link = next.link ?? cstr(h, 157, 100);
    next = {};
    const isDir = type === '5' || name.endsWith('/');
    if (!isDir && !['0', '\0', '7', '2'].includes(type)) throw new ArchiveError(`archive entry "${name}" is not a plain file, folder or symbolic link`);
    out.push({
      name,
      isDir,
      size: isDir || type === '2' ? 0 : size,
      mode: tarNumber(h, 100, 8),
      ...(type === '2' ? { link } : {}),
      source: { offset, size },
    });
    if (out.length > maxEntries) throw new ArchiveError(`archive has more than ${maxEntries} entries`);
  }
  return out;
}

/** Same guarantees as `extractZip`, for `.tar` and `.tar.gz`. */
export async function extractTar(tarFile: string, destDir: string, opts: ExtractOptions = {}): Promise<ExtractResult> {
  const head = magic(tarFile);
  const gzipped = head[0] === 0x1f && head[1] === 0x8b;
  const plain = gzipped ? `${tarFile}.tar` : tarFile;
  let fd: number | undefined;
  try {
    if (gzipped) {
      try {
        // Headers and padding come on top of the file bytes, hence the slack.
        await pipeline(fs.createReadStream(tarFile), createGunzip(), limit((opts.maxTotalBytes ?? MAX_TOTAL) + 256 * 1024 ** 2), fs.createWriteStream(plain));
      } catch (e) {
        throw e instanceof ArchiveError ? e : new ArchiveError(`cannot decompress: ${(e as Error).message}`);
      }
    }
    fd = fs.openSync(plain, 'r');
    const planned = planEntries(readTar(fd, fs.fstatSync(fd).size, opts.maxEntries ?? MAX_ENTRIES), opts);
    const written = await writeEntries(destDir, planned.items, async ({ offset, size }) => {
      return size === 0 ? Readable.from([]) : fs.createReadStream(plain, { start: offset, end: offset + size - 1 });
    });
    return { ...written, ...(planned.stripped ? { strippedTopLevel: planned.stripped } : {}) };
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
    if (gzipped) fs.rmSync(plain, { force: true });
  }
}

// ───────────────────────── tar.bz2, tar.xz, 7z ─────────────────────────

/**
 * Node cannot read these, so a program of the system turns the archive into a plain tar for {@link extractTar}:
 * the `tar` of Windows and macOS, which copies the entries (`@-`) without unpacking any, and `bunzip2` on Linux.
 */
export async function archiveToTar(source: string, dest: string, maxTotalBytes = MAX_TOTAL): Promise<void> {
  const fd = fs.openSync(source, 'r');
  const [program, args] = process.platform === 'linux' ? ['/usr/bin/bunzip2', ['-c']] : [systemTar(), ['-cf', '-', '@-']];
  const child = spawn(program, args, { stdio: [fd, 'pipe', 'pipe'], windowsHide: true });
  let stderr = '';
  child.stderr!.on('data', (d: Buffer) => (stderr += d.toString()));
  const exit = new Promise<number | null>((resolve, reject) => {
    child.on('error', reject);
    child.on('close', resolve);
  });
  try {
    const [code] = await Promise.all([exit, pipeline(child.stdout!, limit(maxTotalBytes), fs.createWriteStream(dest))]);
    if (code !== 0) throw new ArchiveError(`cannot decompress: ${stderr.trim() || `exit code ${code}`}`);
  } catch (e) {
    child.kill();
    throw e instanceof ArchiveError ? e : new ArchiveError(`cannot decompress: ${(e as Error).message}`);
  } finally {
    fs.closeSync(fd);
  }
}

/** The system's own bsdtar. Git for Windows puts another `tar`, which knows fewer formats, first on the PATH. */
export const systemTar = (): string => (process.platform === 'win32' ? path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe') : '/usr/bin/tar');

// ───────────────────────── msi (Windows) ─────────────────────────

/**
 * Unpack a Windows Installer package without installing it. An "administrative install" (`msiexec /a`)
 * only lays the files out in a folder: nothing is registered, and no registry entry or shortcut is made.
 */
export async function extractMsi(msiFile: string, destDir: string): Promise<void> {
  const named = `${destDir}.msi`; // msiexec insists on the extension
  fs.renameSync(msiFile, named);
  try {
    const msiexec = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'msiexec.exe');
    await new Promise<void>((resolve, reject) => {
      execFile(msiexec, ['/a', `"${named}"`, '/qn', `TARGETDIR="${destDir}"`], { windowsVerbatimArguments: true, windowsHide: true, timeout: 20 * 60_000 }, (err) =>
        err ? reject(new ArchiveError(`msiexec could not unpack the installer (${(err as { code?: number | string }).code ?? err.message})`)) : resolve(),
      );
    });
    // msiexec leaves a copy of the package beside the files; it is not part of the program.
    for (const f of fs.readdirSync(destDir)) if (/\.msi$/i.test(f)) fs.rmSync(path.join(destDir, f), { force: true });
  } finally {
    fs.rmSync(named, { force: true });
  }
}

// ───────────────────────── dmg (macOS) ─────────────────────────

function hdiutil(args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = execFile('hdiutil', args, { timeout: 5 * 60_000 }, (err, _out, stderr) => (err ? reject(new ArchiveError(`hdiutil ${args[0]} failed: ${(stderr || err.message).toString().trim()}`)) : resolve()));
    child.stdin?.end('Y\n'); // some images show a licence agreement before mounting
  });
}

/**
 * Mount a disk image read-only, copy the application(s) out of it and unmount.
 * The mount point is on the Mac's own disk, only for as long as the copy takes: macOS refuses to mount an image
 * on a folder of a USB drive ("Permission denied"). The image itself and the copy stay where they are.
 */
export async function extractDmg(dmgFile: string, destDir: string): Promise<void> {
  const mount = fs.mkdtempSync(path.join(os.tmpdir(), 'vibekey-dmg-'));
  let attached = false;
  try {
    await hdiutil(['attach', '-nobrowse', '-readonly', '-noautoopen', '-mountpoint', mount, dmgFile]);
    attached = true;
    const apps = fs.readdirSync(mount, { withFileTypes: true }).filter((e) => e.isDirectory() && !isAppleDouble(e.name) && /\.app$/i.test(e.name));
    if (!apps.length) throw new ArchiveError('disk image contains no application');
    for (const a of apps) fs.cpSync(path.join(mount, a.name), path.join(destDir, a.name), { recursive: true, verbatimSymlinks: true });
    assertLinksInside(destDir);
  } finally {
    if (attached) await hdiutil(['detach', mount, '-force']).catch(() => undefined);
    try {
      fs.rmdirSync(mount); // never recursive: it may still be a mounted volume
    } catch {
      /* the system clears its temporary folder */
    }
  }
}

// ───────────────────────── gzip'd files ─────────────────────────

/** Replace every `x.gz` under `dir` with `x`. */
export async function gunzipFiles(dir: string, maxTotalBytes = 1024 ** 3): Promise<void> {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) await gunzipFiles(full, maxTotalBytes);
    if (!e.isFile() || isAppleDouble(e.name) || !/\.gz$/i.test(e.name) || /\.tar\.gz$/i.test(e.name)) continue;
    const target = full.slice(0, -3);
    if (fs.existsSync(target)) continue;
    await pipeline(fs.createReadStream(full), createGunzip(), limit(maxTotalBytes), fs.createWriteStream(target, { flags: 'wx' }));
    fs.rmSync(full);
  }
}
