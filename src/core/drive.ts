import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

// The drive VibeKey is on: how much room it has, and what its format cannot do. Nothing here writes to it.

export interface DriveSpace {
  free: number;
  total: number;
}

/** Room on the drive that holds `dir`, which need not exist yet. Null when the system does not say. */
export async function driveSpace(dir: string): Promise<DriveSpace | null> {
  for (let at = path.resolve(dir); ; at = path.dirname(at)) {
    try {
      const s = await fs.promises.statfs(at);
      return { free: s.bavail * s.bsize, total: s.blocks * s.bsize };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT' || at === path.dirname(at)) return null;
    }
  }
}

const formats = new Map<string, Promise<string | null>>();

/**
 * How the drive is formatted, in lower case (`exfat`, `fat32`, `ntfs`, `apfs`…), or null when that cannot be told.
 * Asking starts a system program, so the answer is kept: it cannot change while VibeKey runs from the drive.
 */
export function driveFormat(dir: string): Promise<string | null> {
  const key = path.parse(path.resolve(dir)).root + (process.platform === 'win32' ? '' : path.resolve(dir));
  let known = formats.get(key);
  if (!known) formats.set(key, (known = process.platform === 'win32' ? windowsFormat(key) : Promise.resolve(darwinFsType(dir))));
  return known;
}

/** `fsutil` wants administrator rights and answers in the system's language; .NET needs neither. */
function windowsFormat(root: string): Promise<string | null> {
  if (!/^[a-z]:\\$/i.test(root)) return Promise.resolve(null); // a network folder
  const env = { ...process.env, VIBEKEY_DRIVE: root };
  return new Promise((resolve) =>
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '[IO.DriveInfo]::new($env:VIBEKEY_DRIVE).DriveFormat'], { env, timeout: 10_000, windowsHide: true }, (e, out) => resolve(e ? null : out.trim().toLowerCase() || null)),
  );
}

/** Parse the filesystem type (e.g. `msdos`, `exfat`, `apfs`) for `dir` from macOS `df -P` and `mount` output. */
export function parseDarwinFsType(dfOut: string, mountOut: string): string | null {
  const row = dfOut.trim().split(/\r?\n/).at(-1);
  const m = row && /^(\S+)\s+\d+\s+\d+\s+\d+\s+\d+%\s+(.+)$/.exec(row);
  if (!m) return null;
  const [, dev, mountPoint] = m;
  for (const line of mountOut.split(/\r?\n/)) {
    if (!line.startsWith(`${dev} on ${mountPoint} (`)) continue;
    const type = /\(([^,)]+)/.exec(line.slice(dev!.length + 4 + mountPoint!.length))?.[1];
    if (type) return type.trim().toLowerCase();
  }
  return null;
}

export function darwinFsType(dir: string): string | null {
  if (process.platform !== 'darwin') return null;
  try {
    const dfOut = execFileSync('/bin/df', ['-P', dir], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] });
    const mountOut = execFileSync('/sbin/mount', [], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] });
    return parseDarwinFsType(dfOut, mountOut);
  } catch {
    return null;
  }
}

/** The computer's own drive, which nobody carries to another system. */
function isSystemDrive(root: string, platform: string, env: NodeJS.ProcessEnv): boolean {
  if (platform === 'darwin') return !root.startsWith('/Volumes/');
  return path.win32.parse(root).root.toLowerCase() === `${(env.SystemDrive ?? 'C:').toLowerCase()}\\`;
}

/** What the format gets in the way of, in words for the person; null when it is fine for both systems. */
export function formatAdvice(format: string | null, root: string, platform: string = process.platform, env: NodeJS.ProcessEnv = process.env): string | null {
  if (!format) return null;
  if (/^(fat|fat32|msdos)$/.test(format)) return 'FAT32 cannot hold files above 4 GB, such as large maps and AI models. exFAT can, on Windows and Mac. Formatting erases a drive, so copy VibeKey somewhere else first.';
  if (isSystemDrive(root, platform, env)) return null;
  if (format === 'ntfs') return 'A Mac can read an NTFS drive but not write to it, so VibeKey does not run from it there. To use this drive with both, format it as exFAT. Formatting erases a drive, so copy VibeKey somewhere else first.';
  if (/^(apfs|hfs)/.test(format)) return 'Windows cannot read a drive in this Mac format. To use it with both, format it as exFAT. Formatting erases a drive, so copy VibeKey somewhere else first.';
  return null;
}

const NAMES: Record<string, string> = { fat32: 'FAT32', msdos: 'FAT32', fat: 'FAT', exfat: 'exFAT', ntfs: 'NTFS', apfs: 'APFS', hfs: 'Mac OS Extended', refs: 'ReFS' };
export const formatName = (format: string): string => NAMES[format] ?? format;

/** The disk ran out while something was written, whoever was writing: Node, git, tar, uv or a vendor's script. */
export const isDiskFull = (e: unknown): boolean => (e as NodeJS.ErrnoException)?.code === 'ENOSPC' || /ENOSPC|no space left on device|not enough space on the disk/i.test((e as Error)?.message ?? '');
