import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { UNSET_HOST_SETTINGS } from './contain.js';
import { findByGlob, isAppBundle, type Engine } from './engine.js';
import { globToRegExp, hasGlob } from './glob.js';
import { expandPlaceholders } from './manifest.js';
import { isAppleDouble } from './paths.js';
import { judge, listPort, rememberPid, startedPids, type ListPort } from './portowner.js';
import { cmdQuote, defaultSpawner, prependPath, shellCommand, type Spawner } from './proc.js';

export interface LaunchPlan {
  id: string;
  kind: 'exe' | 'command' | 'static' | 'url' | 'view';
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
  /** Who is listening on a port; the system is asked unless a test says. */
  listPort?: ListPort;
  /** Start (or reuse) a dedicated localhost server for an `isolated` static app; returns its base URL. */
  serveIsolated?: (id: string, appRoot: string) => Promise<string>;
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

const shellQuote = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;

/** Only Apple may hand out Rosetta, so its own installer asks for it, licence question included. */
const GET_ROSETTA = [
  'if ! /usr/bin/arch -x86_64 /usr/bin/true 2>/dev/null; then',
  "  echo 'This program was made for Intel Macs and needs Rosetta, which comes from Apple. Installing it needs the internet, once.'",
  '  /usr/sbin/softwareupdate --install-rosetta',
  'fi',
];

/** A Mac program with Intel code only: a 64-bit Mach-O file for that processor. */
function isIntelOnly(file: string): boolean {
  const head = Buffer.alloc(8);
  const fd = fs.openSync(file, 'r');
  try {
    fs.readSync(fd, head, 0, 8, 0);
  } finally {
    fs.closeSync(fd);
  }
  return head.readUInt32LE(0) === 0xfeedfacf && head.readUInt32LE(4) === 0x01000007;
}

/**
 * macOS: Terminal runs `.command` files, so write one that starts the tool and then stays open.
 * Terminal does not inherit our environment: every variable VibeKey changed has to be written into the
 * script. Only the changes are written, so tokens in the user's environment never reach the disk.
 */
function openInTerminal(spawner: Spawner, cwd: string, argv: string[], env: NodeJS.ProcessEnv, contained = false, binDir = cwd, rosetta = false) {
  const script = path.join(env.VIBEKEY_DATA_DIR!, 'launch.command');
  const lines = [
    '#!/bin/sh',
    '# Rewritten by VibeKey on every launch.',
    ...(contained ? UNSET_HOST_SETTINGS : []),
    ...Object.entries(env)
      .filter(([k, v]) => v !== undefined && /^[A-Za-z_][A-Za-z0-9_]*$/.test(k) && (/^VIBEKEY_(ROOT|APP_DIR|DATA_DIR)$/.test(k) || process.env[k] !== v))
      .map(([k, v]) => `export ${k}=${shellQuote(v!)}`),
    `export PATH=${shellQuote(binDir)}:"$PATH"`,
    `cd ${shellQuote(cwd)} || exit 1`,
    ...(rosetta ? GET_ROSETTA : []),
    argv.map(shellQuote).join(' '),
    'exec "${SHELL:-/bin/zsh}" -i',
  ];
  fs.writeFileSync(script, `${lines.join('\n')}\n`);
  fs.chmodSync(script, 0o755);
  return spawner('open', [script], {});
}

/** Replace `*.ext` with the names of the matching files in `dir`; `missing` is the first pattern that found none. */
function expandFiles(args: string[], dir: string): { args: string[]; missing?: string } {
  let missing: string | undefined;
  const out = args.flatMap((a) => {
    if (!hasGlob(a) || a.startsWith('-') || /[\\/]/.test(a)) return [a];
    const re = globToRegExp(a);
    const hits = fs.existsSync(dir) ? fs.readdirSync(dir).filter((n) => re.test(n) && !n.startsWith('-') && !isAppleDouble(n) && n !== '.DS_Store' && fs.statSync(path.join(dir, n)).isFile()).sort() : [];
    if (!hits.length) missing ??= a;
    return hits.length ? hits : [a];
  });
  return { args: out, ...(missing ? { missing } : {}) };
}

/** Windows: a new terminal window that stays open after the command finishes. */
function openInCmd(spawner: Spawner, id: string, cwd: string, commandLine: string, env: NodeJS.ProcessEnv) {
  return spawner(process.env.ComSpec ?? 'cmd.exe', ['/d', '/s', '/k', `"title VibeKey: ${id} & ${commandLine}"`], { cwd, env, verbatim: true });
}

async function reachable(url: string, fetchImpl: typeof fetch): Promise<boolean> {
  try {
    await fetchImpl(url, { signal: AbortSignal.timeout(1500) });
    return true;
  } catch {
    return false;
  }
}

/**
 * Whether the app's page is already being served, so that it only needs opening. Another program on the same port
 * answers just as well: its page is not opened, and the app is not started into a port that is taken. When the
 * system cannot say who it is, the answer is taken for the app's.
 */
async function alreadyUp(url: string, name: string, dirs: string[], record: string, ctx: LaunchContext): Promise<boolean> {
  if (!(await reachable(url, ctx.fetchImpl ?? fetch))) return false;
  const { hostname, port, protocol } = new URL(url);
  const number = Number(port) || (protocol === 'https:' ? 443 : 80);
  const owner = judge(await (ctx.listPort ?? listPort)(number), hostname, { dirs, pids: startedPids(record) });
  if (owner.kind !== 'foreign') return true;
  const { listener } = owner;
  throw new Error(`Port ${number} is in use by another program (${listener.name}, process ${listener.pid}), so ${name} was not started. Close that program and launch again. If that page is ${name} after all, open ${url} in your browser.`);
}

/**
 * Open the browser once the app answers, without holding up the launch. Only used when nothing answered before the
 * app was started, so what answers now is what was started.
 */
function openWhenUp(url: string, spawner: Spawner, fetchImpl: typeof fetch, timeoutMs = 30_000): void {
  const end = Date.now() + timeoutMs;
  void (async () => {
    while (Date.now() < end) {
      if (await reachable(url, fetchImpl)) return openExternal(url, spawner);
      await new Promise((r) => setTimeout(r, 500));
    }
  })();
}

/** Resolve what launching `id` means (without side effects) and, unless dryRun, start it. */
export async function launchApp(engine: Engine, id: string, ctx: LaunchContext = {}): Promise<LaunchPlan> {
  const info = engine.getInstalled(id);
  if (!info) throw new Error(`"${id}" is not installed. Install it first.`);
  const m = info.manifest;
  const appRoot = engine.resolveAppRoot(info);
  if (!ctx.dryRun) engine.prepareLaunch(id);
  const spawner = ctx.spawner ?? defaultSpawner;
  const launch = m.launch ?? (m.type === 'local-app' && 'url' in m.source ? ({ kind: 'url', url: m.source.url } as const) : undefined);
  if (!launch) throw new Error(`"${id}" has no launch definition.`);

  const env: NodeJS.ProcessEnv = { ...engine.appEnv(id), VIBEKEY_APP_DIR: appRoot };
  fs.mkdirSync(env.VIBEKEY_DATA_DIR!, { recursive: true });
  const ownDirs = [appRoot, env.VIBEKEY_DATA_DIR!];
  const record = path.join(engine.paths.state, 'started', `${id}.json`);

  switch (launch.kind) {
    case 'exe': {
      const exe = findByGlob(appRoot, launch.path);
      if (!exe) throw new Error(`Launch target "${launch.path}" not found in ${appRoot}. Repair the app, or fix launch.path in its manifest.`);
      const filled = (launch.args ?? []).map((a) => expandPlaceholders(a, engine.placeholders(id, appRoot)));
      // Where the program's own folder is, and where it is started from: not always the same.
      const binDir = info.method === 'installer' ? appRoot : path.dirname(exe);
      const cwd = launch.workdir === 'data' ? env.VIBEKEY_DATA_DIR! : binDir;
      const { args, missing } = launch.workdir === 'data' ? expandFiles(filled, cwd) : { args: filled, missing: undefined };
      const plan: LaunchPlan = { id, kind: 'exe', description: `${path.basename(exe)} ${args.join(' ')}`.trim(), file: exe, args, cwd, ...(launch.openUrl ? { url: launch.openUrl } : {}), console: launch.console === true, started: false };
      if (ctx.dryRun) return plan;
      // A web app that is already up only needs its page: a second server would fight over the port.
      if (launch.openUrl && (await alreadyUp(launch.openUrl, m.name, ownDirs, record, ctx))) {
        openExternal(launch.openUrl, spawner);
        return { ...plan, description: `open ${launch.openUrl}`, started: true };
      }
      if (missing) throw new Error(`Nothing to open yet: put ${missing} files in Data/${id}/ first.${m.offlineNote ? ` ${m.offlineNote}` : ''}`);
      let child;
      if (engine.platform === 'darwin' && isAppBundle(exe)) {
        child = spawner('open', ['-n', exe, ...(args.length ? ['--args', ...args] : [])], { cwd, env });
      } else if (engine.platform === 'darwin' && launch.console) {
        child = openInTerminal(spawner, cwd, [exe, ...args], env, info.method === 'installer', binDir, engine.arch === 'arm64' && isIntelOnly(exe));
      } else if (engine.platform === 'win32' && /\.(bat|cmd)$/i.test(exe)) {
        // Batch files need a shell; spawner's detached console gives them their own window.
        const cmdline = [exe, ...args].map(cmdQuote).join(' ');
        child = spawner(process.env.ComSpec ?? 'cmd.exe', ['/d', '/s', '/c', `"title VibeKey: ${id} & ${cmdline}"`], { cwd, env, verbatim: true });
      } else if (engine.platform === 'win32' && launch.console) {
        // Open a terminal with the app's folder on PATH so the tool is usable straight away.
        child = openInCmd(spawner, id, cwd, [exe, ...args].map(cmdQuote).join(' '), prependPath(env, binDir));
      } else {
        child = spawner(exe, args, { cwd, env: prependPath(env, binDir) });
      }
      if (launch.openUrl && child?.pid) rememberPid(record, child.pid);
      // Loading a large Python app from a USB drive can take minutes.
      if (launch.openUrl) openWhenUp(launch.openUrl, spawner, ctx.fetchImpl ?? fetch, 5 * 60_000);
      return { ...plan, started: true };
    }
    case 'command': {
      const args = (launch.args ?? []).map((a) => expandPlaceholders(a, engine.placeholders(id, appRoot)));
      const sc = shellCommand(launch.command, args);
      const plan: LaunchPlan = {
        id,
        kind: 'command',
        description: [launch.command, ...args].join(' '),
        file: launch.command,
        args,
        cwd: appRoot,
        ...(launch.openUrl ? { url: launch.openUrl } : {}),
        started: false,
      };
      if (ctx.dryRun) return plan;
      if (launch.openUrl && (await alreadyUp(launch.openUrl, m.name, ownDirs, record, ctx))) {
        openExternal(launch.openUrl, spawner);
        return { ...plan, description: `open ${launch.openUrl}`, started: true };
      }
      const argv = [launch.command, ...args];
      const child =
        launch.console && engine.platform === 'darwin'
          ? openInTerminal(spawner, appRoot, argv, env)
          : launch.console && engine.platform === 'win32'
            ? openInCmd(spawner, id, appRoot, argv.map(cmdQuote).join(' '), env)
            : spawner(sc.file, sc.args, { cwd: appRoot, env, verbatim: sc.verbatim });
      if (launch.openUrl && child?.pid) rememberPid(record, child.pid);
      if (launch.openUrl) openWhenUp(launch.openUrl, spawner, ctx.fetchImpl ?? fetch);
      return { ...plan, started: true };
    }
    case 'static': {
      const file = findByGlob(appRoot, launch.path);
      if (!file) throw new Error(`Static entry "${launch.path}" not found in ${appRoot}.`);
      const rel = path.relative(appRoot, file).split(path.sep).map(encodeURIComponent).join('/');
      let url = ctx.serverBase ? `${ctx.serverBase}/app/${id}/${rel}` : pathToFileURL(file).href;
      if (launch.isolated && !ctx.dryRun) {
        if (!ctx.serveIsolated) throw new Error(`"${id}" needs a local server; start it from the VibeKey UI or \`vibekey launch ${id}\`.`);
        url = `${await ctx.serveIsolated(id, appRoot)}/${rel === 'index.html' ? '' : rel}`;
      }
      const plan: LaunchPlan = { id, kind: 'static', description: `open ${rel} in your browser`, file, url, started: false };
      if (ctx.dryRun) return plan;
      openExternal(url, spawner);
      return { ...plan, started: true };
    }
    case 'view': {
      if (!ctx.serverBase) throw new Error(`${m.name} is a page of the launcher. Start \`vibekey ui\`, or use \`vibekey ${{ picture: 'identify', voice: 'transcribe' }[launch.view]} <file>\`.`);
      const url = `${ctx.serverBase}/#/${launch.view}`;
      const plan: LaunchPlan = { id, kind: 'view', description: `open ${m.name}`, url, started: false };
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
