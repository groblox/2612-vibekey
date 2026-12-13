import fs from 'node:fs';
import path from 'node:path';
import { containedEnv, ensureContainedDirs, guardRegistry, type RegRunner } from './contain.js';
import type { GithubInstallerManifest } from './manifest.js';
import type { ScriptRunner } from './proc.js';
import type { RootPaths } from './paths.js';

/** Where a `github-installer` package lives. Per-OS like Apps/, because the binaries are; it sits under Data/ so updates keep it. */
export function installerHome(paths: RootPaths, id: string): string {
  return path.join(paths.data, id, `home${path.basename(paths.apps).slice('Apps'.length)}`);
}

export function installerEnv(paths: RootPaths, m: GithubInstallerManifest, base: NodeJS.ProcessEnv, platform: string): NodeJS.ProcessEnv {
  const home = installerHome(paths, m.id);
  const vars: Record<string, string> = { home, data: path.join(paths.data, m.id), root: paths.root };
  const env = containedEnv(home, base, platform);
  for (const [key, value] of Object.entries(m.env ?? {})) {
    const expanded = value.replace(/\{(home|data|root)\}/g, (_, name: string) => vars[name]!);
    env[key] = value.startsWith('{') ? path.normalize(expanded) : expanded;
  }
  return env;
}

export function scriptCommand(script: string, platform: string): { file: string; args: string[] } {
  const windows = platform === 'win32';
  if (windows !== /\.ps1$/i.test(script)) throw new Error(`Install script "${path.basename(script)}" cannot run on ${windows ? 'Windows' : 'this operating system'}.`);
  if (!windows) return { file: '/bin/sh', args: [script] };
  const powershell = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  // RemoteSigned, not Bypass: the script VibeKey just downloaded carries no web mark, and policy set by an admin still wins.
  return { file: powershell, args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'RemoteSigned', '-File', script] };
}

export interface InstallerRun {
  paths: RootPaths;
  manifest: GithubInstallerManifest;
  script: string;
  base: NodeJS.ProcessEnv;
  platform: string;
  run: ScriptRunner;
  reg?: RegRunner;
  onLine?: (line: string) => void;
}

/** Run the vendor's script contained, then undo the few things it records outside the root anyway. Returns warnings. */
export async function runInstaller(o: InstallerRun): Promise<string[]> {
  const home = installerHome(o.paths, o.manifest.id);
  const env = installerEnv(o.paths, o.manifest, o.base, o.platform);
  ensureContainedDirs(env);
  const { file, args } = scriptCommand(o.script, o.platform);
  const logFile = path.join(o.paths.data, o.manifest.id, 'install.log');
  // Unsloth falls back to C:\tc for its compiler cache when a path is too long or has spaces.
  const fallbackCache = o.platform === 'win32' ? 'C:\\tc' : null;
  const hadFallback = !!fallbackCache && fs.existsSync(fallbackCache);
  try {
    const { restored } = await guardRegistry(() => o.run(file, args, { cwd: home, env, logFile, ...(o.onLine ? { onLine: o.onLine } : {}) }), o.reg, o.platform);
    return restored.length ? [`Removed per-user Windows settings the installer added: ${restored.join(', ')}.`] : [];
  } finally {
    if (fallbackCache && !hadFallback) {
      try {
        fs.rmdirSync(fallbackCache); // only succeeds when empty
      } catch {
        /* not created, or in use */
      }
    }
  }
}
