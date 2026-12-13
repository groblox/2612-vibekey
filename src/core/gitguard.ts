/**
 * Data-loss protection for moving a git install between commits (update / rollback).
 *
 * The contract: local edits are never discarded. A tree with modified tracked files is refused before
 * anything is touched, declared `persist` paths are carried across, and `git reset --hard` is never used.
 */
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { resolveInside } from './paths.js';
import { git } from './proc.js';

export interface GuardOptions {
  dir: string;
  /** Commit the working tree is about to move to. */
  target: string;
  /** Relative paths whose current content wins over whatever git or `setup` would put there. */
  persist: string[];
  /** Tracked files `setup` itself rewrote last time (path -> fingerprint); not user edits while unchanged. */
  setupChanges: Record<string, string>;
  /** Folder under which persisted files are copied while git runs; kept if they cannot be put back. */
  backupParent: string;
}

/** Case-insensitive filesystems must not let `userdata` and `UserData` look like different paths. */
const fold = (p: string) => (process.platform === 'win32' || process.platform === 'darwin' ? p.toLowerCase() : p);
const under = (p: string, dir: string) => fold(p) === fold(dir) || fold(p).startsWith(`${fold(dir)}/`);
const nul = (out: string) => out.split('\0').filter(Boolean);
const lstat = (p: string) => {
  try {
    return fs.lstatSync(p);
  } catch {
    return undefined;
  }
};

function fileList(files: string[]): string {
  const shown = files.slice(0, 50).map((f) => `\n  ${f}`);
  return `${shown.join('')}${files.length > 50 ? `\n  …and ${files.length - 50} more` : ''}`;
}

/** Tracked files that differ from HEAD, in the working tree or in the index. */
async function dirtyFiles(dir: string): Promise<string[]> {
  const diff = ['diff', '--name-only', '--no-renames', '--ignore-submodules', '-z'];
  return [...new Set([...nul(await git([...diff, 'HEAD'], dir)), ...nul(await git([...diff, '--cached', 'HEAD'], dir))])];
}

/** Put tracked files back to HEAD. Staged additions are only unstaged (and deleted when `removeAdded`). */
async function revert(dir: string, files: string[], removeAdded: boolean): Promise<void> {
  const added = new Set(nul(await git(['diff', '--cached', '--name-only', '--no-renames', '--diff-filter=A', '-z', 'HEAD'], dir)));
  for (const f of files) {
    if (added.has(f)) {
      await git(['--literal-pathspecs', 'rm', '--cached', '--force', '--quiet', '--', f], dir);
      if (removeAdded) fs.rmSync(path.join(dir, f), { force: true });
    } else await git(['--literal-pathspecs', 'checkout', '--quiet', 'HEAD', '--', f], dir);
  }
}

function fingerprint(file: string): string {
  const st = lstat(file);
  if (!st) return 'deleted';
  if (!st.isFile()) return 'other';
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

/** Everything `setup` left modified, to be recorded so the next update does not mistake it for user edits. */
export async function setupFingerprints(dir: string, persist: string[]): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const f of await dirtyFiles(dir)) {
    if (!persist.some((p) => under(f, p))) out[f] = fingerprint(path.join(dir, f));
  }
  return out;
}

/** Files and links (never following links) at or below `rel`. */
function walk(dir: string, rel: string, out: string[]): void {
  const full = path.join(dir, rel);
  const st = lstat(full);
  if (!st) return;
  if (!st.isDirectory()) out.push(rel);
  else for (const name of fs.readdirSync(full)) if (name !== '.git') walk(dir, `${rel}/${name}`, out);
}

/** Untracked (or ignored) files on disk that checking out `target` would overwrite. */
async function inTheWay(dir: string, target: string): Promise<{ files: string[]; shapes: string[] }> {
  const diff = async (filter: string) => nul(await git(['diff', '--name-only', '--no-renames', `--diff-filter=${filter}`, '-z', 'HEAD', target], dir));
  const gone = new Set((await diff('D')).map(fold));
  const files: string[] = [];
  const shapes: string[] = []; // file <-> folder conflicts
  for (const added of await diff('A')) {
    if (gone.has(fold(added))) continue; // case-only rename
    const parts = added.split('/');
    const blocker = parts.slice(0, -1).map((_, i) => parts.slice(0, i + 1).join('/')).find((p) => {
      const st = lstat(path.join(dir, p));
      return st !== undefined && !st.isDirectory() && !gone.has(fold(p));
    });
    if (blocker) {
      shapes.push(blocker);
      continue;
    }
    const st = lstat(path.join(dir, added));
    if (!st) continue;
    if (!st.isDirectory()) files.push(added);
    else {
      const inside: string[] = [];
      walk(dir, added, inside);
      if (inside.some((f) => !gone.has(fold(f)))) shapes.push(added);
    }
  }
  return { files, shapes };
}

function sameEntry(a: string, b: string): boolean {
  const x = lstat(a);
  const y = lstat(b);
  if (!x || !y) return false;
  if (x.isSymbolicLink() && y.isSymbolicLink()) return fs.readlinkSync(a) === fs.readlinkSync(b);
  return x.isFile() && y.isFile() && x.size === y.size && fs.readFileSync(a).equals(fs.readFileSync(b));
}

function copyEntries(from: string, to: string, files: string[]): void {
  for (const rel of files) {
    const src = path.join(from, rel);
    const dst = path.join(to, rel);
    if (sameEntry(src, dst)) continue; // don't rewrite (possibly locked) files that did not change
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    if (lstat(dst)?.isDirectory()) throw new Error(`${rel} is now a folder`);
    fs.rmSync(dst, { force: true });
    fs.cpSync(src, dst, { recursive: true, verbatimSymlinks: true });
  }
}

/**
 * Run `apply` (which moves the working tree to `target` and may run `setup`) without risking local data.
 * Throws before touching anything if local changes are in the way; on any later failure the starting
 * commit and every pre-existing change are restored. `action` words the error messages.
 */
export async function guardedMove(o: GuardOptions, action: 'update' | 'roll back', apply: () => Promise<void>): Promise<void> {
  const { dir, target } = o;
  if (!lstat(path.join(dir, '.git'))) throw new Error(`Cannot ${action}: ${path.basename(dir)} is no longer a git checkout.`);
  const persist = o.persist.filter((p) => fold(p.split('/')[0]!) !== '.git');
  const kept = (f: string) => persist.some((p) => under(f, p));

  const dirty = await dirtyFiles(dir);
  const modified = dirty.filter((f) => !kept(f) && o.setupChanges[f] !== fingerprint(path.join(dir, f)));
  const incoming = await inTheWay(dir, target);
  const untracked = [...incoming.files.filter((f) => !kept(f) && !dirty.includes(f)), ...incoming.shapes];
  if (modified.length || untracked.length) {
    const why = [
      ...(modified.length ? [`Tracked files with local changes:${fileList(modified)}`] : []),
      ...(untracked.length ? [`Local files that would be overwritten:${fileList(untracked)}`] : []),
    ].join('\n');
    throw new Error(
      `Refusing to ${action}: it could destroy your local changes in ${path.basename(path.dirname(dir))}/${path.basename(dir)}/. Nothing was changed.\n${why}\n` +
        'Save those files somewhere else and restore the originals (or list them under "persist" in the manifest), then try again.',
    );
  }

  const before = await git(['rev-parse', 'HEAD'], dir);
  const persisted: string[] = [];
  for (const p of persist) {
    resolveInside(dir, p, 'persist');
    walk(dir, p, persisted);
  }
  const deleted = dirty.filter((f) => !lstat(path.join(dir, f)));
  const carry = [...new Set([...persisted, ...incoming.files, ...dirty.filter((f) => lstat(path.join(dir, f)))])];
  const backup = path.join(o.backupParent, `.git-backup-${randomBytes(4).toString('hex')}`);
  fs.mkdirSync(backup, { recursive: true });
  copyEntries(dir, backup, carry);

  let restored = false;
  const putBack = (files: string[]) => {
    try {
      copyEntries(backup, dir, files);
      restored = true;
    } catch (e) {
      throw new Error(`Could not put your local files back (${(e as Error).message}). Copies are in Data/${path.basename(o.backupParent)}/${path.basename(backup)}/.`);
    }
  };

  try {
    try {
      await revert(dir, dirty, true);
      for (const f of incoming.files) fs.rmSync(path.join(dir, f), { force: true }); // backed up above
      await apply();
    } catch (e) {
      const short = before.slice(0, 7);
      let outcome = `was rolled back to ${short}`;
      try {
        // The tree held no unsaved changes when we started, so whatever is modified now came from git or setup.
        await revert(dir, await dirtyFiles(dir), false);
        // --keep (not --hard) aborts instead of overwriting anything modified.
        if ((await git(['rev-parse', 'HEAD'], dir)) !== before) await git(['reset', '--keep', before], dir);
      } catch (undo) {
        outcome = `could NOT be rolled back to ${short} automatically (${(undo as Error).message})`;
      }
      putBack(carry);
      for (const f of deleted) fs.rmSync(path.join(dir, f), { force: true }); // it was deleted before, too
      throw new Error(`${action === 'update' ? 'Update' : 'Rollback'} failed and ${outcome}: ${(e as Error).message}`);
    }
    putBack(carry.filter(kept));
  } finally {
    if (restored) fs.rmSync(backup, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}
