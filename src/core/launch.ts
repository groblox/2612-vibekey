import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { findByGlob, type Engine } from './engine.js';
import { defaultSpawner, prependPath, shellCommand, type Spawner } from './proc.js';

export interface LaunchPlan {
  id: string;
  kind: 'exe' | 'command' | 'static' | 'url';
  /** Human-readable summary of what gets started. */
  description: string;
  file?: string;
  args?: string[];
  cwd?: string;
  url?: string;
  console?: boolean;
  started: boolean;
}

export interface LaunchContext {
  /** Base URL of a running VibeKey server (e.g. http://127.0.0.1:4490) used to serve static apps. */
  serverBase?: string;
  /** Resolve the plan but do not start anything. */
  dryRun?: boolean;
  spawner?: Spawner;
  fetchImpl?: typeof fetch;
}

export function browserCommand(url: string): { file: string; args: string[] } {
  if (process.platform === 'win32') return { file: 'rundll32.exe', args: ['url.dll,FileProtocolHandler', url] };
  if (process.platform === 'darwin') return { file: 'open', args: [url] };
  return { file: 'xdg-open', args: [url] };
}

export function openExternal(url: string, spawner: Spawner = defaultSpawner): void {
  const c = browserCommand(url);
  spawner(c.file, c.args, {});
}

export function folderCommand(dir: string): { file: string; args: string[] } {
  if (process.platform === 'win32') return { file: 'explorer.exe', args: [dir] };
  if (process.platform === 'darwin') return { file: 'open', args: [dir] };
  return { file: 'xdg-open', args: [dir] };
}

export function openFolder(engine: Engine, id: string, ctx: LaunchContext = {}): string {
  const info = engine.getInstalled(id);
  const dir = info ? engine.resolveAppRoot(info) : null;
  if (!dir || !fs.existsSync(dir)) throw new Error(`"${id}" is not installed.`);
  if (!ctx.dryRun) {
    const c = folderCommand(dir);
    (ctx.spawner ?? defaultSpawner)(c.file, c.args, {});
  }
  return dir;
}

async function waitForUrl(url: string, fetchImpl: typeof fetch, timeoutMs = 30_000): Promise<boolean> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    try {
      await fetchImpl(url, { signal: AbortSignal.timeout(1500) });
      return true;
    } catch {
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  return false;
}

/** Resolve what launching `id` means (without side effects) and, unless dryRun, start it. */
export async function launchApp(engine: Engine, id: string, ctx: LaunchContext = {}): Promise<LaunchPlan> {
  const info = engine.getInstalled(id);
  if (!info) throw new Error(`"${id}" is not installed. Install it first.`);
  const m = info.manifest;
  const appRoot = engine.resolveAppRoot(info);
  const spawner = ctx.spawner ?? defaultSpawner;
  const launch = m.launch ?? (m.type === 'local-app' && 'url' in m.source ? ({ kind: 'url', url: m.source.url } as const) : undefined);
  if (!launch) throw new Error(`"${id}" has no launch definition.`);

  const env: NodeJS.ProcessEnv = { ...engine.baseEnv(id), VIBEKEY_APP_DIR: appRoot };
  fs.mkdirSync(env.VIBEKEY_DATA_DIR!, { recursive: true });

  switch (launch.kind) {
    case 'exe': {
      const exe = findByGlob(appRoot, launch.path);
      if (!exe) throw new Error(`Launch target "${launch.path}" not found in ${appRoot}. Reinstall, or fix launch.path in the manifest.`);
      const args = launch.args ?? [];
      const cwd = path.dirname(exe);
      const plan: LaunchPlan = { id, kind: 'exe', description: `${path.basename(exe)} ${args.join(' ')}`.trim(), file: exe, args, cwd, console: launch.console === true, started: false };
      if (ctx.dryRun) return plan;
      if (process.platform === 'win32' && /\.(bat|cmd)$/i.test(exe)) {
        // Batch files need a shell; `start` gives them their own window.
        const cmdline = `start "VibeKey: ${id}" /D "${cwd}" "${exe}" ${args.join(' ')}`.trimEnd();
        spawner(process.env.ComSpec ?? 'cmd.exe', ['/d', '/c', cmdline], { cwd, env, verbatim: true });
      } else if (launch.console && process.platform === 'win32') {
        // Open a terminal with the app's folder on PATH so the tool is usable straight away.
        const cmdline = `start "VibeKey: ${id}" /D "${cwd}" cmd.exe /d /k ""${exe}" ${args.join(' ')}"`.trimEnd();
        spawner(process.env.ComSpec ?? 'cmd.exe', ['/d', '/c', cmdline], { cwd, env: prependPath(env, cwd), verbatim: true });
      } else {
        spawner(exe, args, { cwd, env: prependPath(env, cwd) });
      }
      return { ...plan, started: true };
    }
    case 'command': {
      const sc = shellCommand(launch.command, launch.args ?? []);
      const plan: LaunchPlan = {
        id,
        kind: 'command',
        description: [launch.command, ...(launch.args ?? [])].join(' '),
        file: launch.command,
        args: launch.args ?? [],
        cwd: appRoot,
        ...(launch.openUrl ? { url: launch.openUrl } : {}),
        started: false,
      };
      if (ctx.dryRun) return plan;
      spawner(sc.file, sc.args, { cwd: appRoot, env, verbatim: sc.verbatim });
      if (launch.openUrl) {
        const url = launch.openUrl;
        void waitForUrl(url, ctx.fetchImpl ?? fetch).then((ok) => {
          if (ok) openExternal(url, spawner);
        });
      }
      return { ...plan, started: true };
    }
    case 'static': {
      const file = findByGlob(appRoot, launch.path);
      if (!file) throw new Error(`Static entry "${launch.path}" not found in ${appRoot}.`);
      const rel = path.relative(appRoot, file).split(path.sep).map(encodeURIComponent).join('/');
      const url = ctx.serverBase ?`${ctx.serverBase}/app/${id}/${rel}` : pathToFileURL(file).href;
      const plan: LaunchPlan = { id, kind: 'static', description: `open ${rel} in your browser`, file, url, started: false };
      if (ctx.dryRun) return plan;
      openExternal(url, spawner);
      return { ...plan, started: true };
    }
    case 'url': {
      const plan: LaunchPlan = { id, kind: 'url', description: `open ${launch.url}`, url: launch.url, started: false };
      if (ctx.dryRun) return plan;
      openExternal(launch.url, spawner);
      return { ...plan, started: true };
    }
  }
}
