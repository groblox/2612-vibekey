import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Which program holds a port. A page that answers is only an app's when that app's program serves it.

/** A program listening on the port that was asked about. */
export interface Listener {
  pid: number;
  name: string;
  /** An IP address, or one that stands for all of them (`0.0.0.0`, `::`, `*`). */
  address: string;
  /** This process and the ones that started it, as far as they are still running. */
  chain: number[];
  /** Its program file and working folder, as far as the system tells. */
  paths: string[];
  command?: string;
}

/** Null when the system does not say. */
export type ListPort = (port: number) => Promise<Listener[] | null>;

/** What is known of an app: the folders it runs from, and the processes VibeKey started for it. */
export interface OwnProcesses {
  dirs: string[];
  pids: number[];
}

export type Verdict = { kind: 'ours' | 'unknown' } | { kind: 'foreign'; listener: Listener };

/** Whether the program that answers `host` is one of the app's. `unknown` when that cannot be told. */
export function judge(listeners: Listener[] | null, host: string, own: OwnProcesses, platform: string = process.platform): Verdict {
  const addresses = host === 'localhost' ? ['127.0.0.1', '::1'] : [host];
  // A program bound to the very address takes the connection before one bound to all of them.
  const exact = (listeners ?? []).filter((l) => addresses.includes(l.address));
  const serving = exact.length ? exact : (listeners ?? []).filter((l) => ['0.0.0.0', '::', '*'].includes(l.address));
  if (!serving.length) return { kind: 'unknown' };

  const fold = (p: string): string => {
    const s = p.replace(/\\/g, '/').replace(/\/+$/, '');
    return platform === 'win32' || platform === 'darwin' ? s.toLowerCase() : s;
  };
  // The system names files by their real path, which is not the given one behind a link or a mapped drive.
  const real = (p: string): string => {
    try {
      return fs.realpathSync.native(p);
    } catch {
      return p;
    }
  };
  const dirs = [...new Set(own.dirs.flatMap((d) => [fold(d), fold(real(d))]))];
  const mine = (l: Listener): boolean =>
    l.chain.some((pid) => own.pids.includes(pid)) ||
    dirs.some((d) => l.paths.some((p) => fold(p) === d || fold(p).startsWith(`${d}/`)) || (l.command !== undefined && fold(l.command).includes(`${d}/`)));
  return serving.some(mine) ? { kind: 'ours' } : { kind: 'foreign', listener: serving[0]! };
}

// ───────────── processes VibeKey started ─────────────

/** A process number only means something until the computer restarts, or on the computer it was given out on. */
const bootedAt = (): number => Date.now() / 1000 - os.uptime();

export function startedPids(file: string): number[] {
  try {
    const saved = JSON.parse(fs.readFileSync(file, 'utf8')) as { boot?: unknown; pids?: unknown };
    if (typeof saved.boot !== 'number' || Math.abs(saved.boot - bootedAt()) > 300 || !Array.isArray(saved.pids)) return [];
    return saved.pids.filter((p): p is number => Number.isInteger(p) && p > 0);
  } catch {
    return [];
  }
}

/** Remember a process started for an app, for a later launch from this window or another one. */
export function rememberPid(file: string, pid: number): void {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ boot: Math.round(bootedAt()), pids: [...startedPids(file).filter((p) => p !== pid), pid].slice(-8) }));
  } catch {
    /* without it, the program's folder still tells */
  }
}

// ───────────── asking the system ─────────────

/** `netstat -ano`: a listening socket has no far end, which holds in every language Windows speaks. */
export function parseNetstat(out: string, port: number): { pid: number; address: string }[] {
  return out.split(/\r?\n/).flatMap((line) => {
    const [proto, local, far, , pid] = line.trim().split(/\s+/);
    const at = /^\[?(.*?)\]?:(\d+)$/.exec(local ?? '');
    if (proto !== 'TCP' || (far !== '0.0.0.0:0' && far !== '[::]:0') || !at || Number(at[2]) !== port) return [];
    return [{ pid: Number(pid), address: at[1]! }];
  });
}

/** `lsof -F pcfn`: one field a line, `p` starting each process. */
export function parseLsof(out: string): { pid: number; name: string; file: string; value: string }[] {
  let pid = 0;
  let name = '';
  let file = '';
  return out.split('\n').flatMap((line) => {
    const value = line.slice(1);
    if (line[0] === 'p') [pid, name, file] = [Number(value), '', ''];
    else if (line[0] === 'c') name = value;
    else if (line[0] === 'f') file = value;
    else if (line[0] === 'n') return [{ pid, name, file, value }];
    return [];
  });
}

/** A process and its parents, from a table of who started whom. */
export function chainOf(pid: number, parents: Map<number, number>): number[] {
  const chain = [pid];
  for (let p = parents.get(pid); p !== undefined && p > 0 && !chain.includes(p); p = parents.get(p)) chain.push(p);
  return chain;
}

const ask = (file: string, args: string[]): Promise<string | null> =>
  new Promise((resolve) => execFile(file, args, { timeout: 15_000, windowsHide: true, maxBuffer: 32 * 1024 * 1024 }, (e, out) => resolve(e ? null : out)));

interface WindowsProcess {
  ProcessId: number;
  ParentProcessId: number;
  Name: string;
  ExecutablePath: string | null;
  CommandLine: string | null;
}

/** By full path, so that a file of the same name in VibeKey's folder is never run instead. */
const system32 = (file: string): string => path.win32.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', file);

async function windowsListeners(port: number): Promise<Listener[] | null> {
  const table = await ask(system32('netstat.exe'), ['-ano']);
  if (table === null) return null;
  const found = parseNetstat(table, port);
  if (!found.length) return [];
  const script = '[Console]::OutputEncoding = [Text.Encoding]::UTF8; Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,ExecutablePath,CommandLine | ConvertTo-Json -Compress';
  const out = await ask(system32('WindowsPowerShell\\v1.0\\powershell.exe'), ['-NoProfile', '-NonInteractive', '-Command', script]);
  let processes: Map<number, WindowsProcess>;
  try {
    processes = new Map((JSON.parse(out!) as WindowsProcess[]).map((p) => [p.ProcessId, p]));
  } catch {
    return null;
  }
  const parents = new Map([...processes.values()].map((p) => [p.ProcessId, p.ParentProcessId]));
  return found.map(({ pid, address }) => {
    const p = processes.get(pid);
    return {
      pid,
      address,
      name: p?.Name ?? 'unknown',
      chain: chainOf(pid, parents),
      paths: p?.ExecutablePath ? [p.ExecutablePath] : [],
      ...(p?.CommandLine ? { command: p.CommandLine } : {}),
    };
  });
}

/** macOS, and Linux where `lsof` is installed. */
async function unixListeners(port: number): Promise<Listener[] | null> {
  const lsof = process.platform === 'darwin' ? '/usr/sbin/lsof' : 'lsof';
  // It fails both when nothing listens and when it is missing; either way there is nothing to go on.
  const out = await ask(lsof, ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-Fpcfn']);
  if (out === null) return null;
  const found = parseLsof(out).flatMap(({ pid, name, value }) => {
    const address = /^\[?(.*?)\]?:\d+$/.exec(value)?.[1];
    return address === undefined ? [] : [{ pid, name, address }];
  });
  if (!found.length) return [];
  const [files, ps] = await Promise.all([ask(lsof, ['-nP', '-a', '-p', [...new Set(found.map((f) => f.pid))].join(','), '-d', 'cwd,txt', '-Fpcfn']), ask('/bin/ps', ['-axo', 'pid=,ppid=,command='])]);
  if (files === null || ps === null) return null;
  const parents = new Map<number, number>();
  const commands = new Map<number, string>();
  for (const line of ps.split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (!m) continue;
    parents.set(Number(m[1]), Number(m[2]));
    commands.set(Number(m[1]), m[3]!);
  }
  const opened = parseLsof(files);
  return found.map((f) => {
    const mine = opened.filter((o) => o.pid === f.pid);
    // The first `txt` is the program; the rest are libraries it loaded.
    const paths = [mine.find((o) => o.file === 'cwd')?.value, mine.find((o) => o.file === 'txt')?.value].filter((p): p is string => !!p);
    const command = commands.get(f.pid);
    return { ...f, chain: chainOf(f.pid, parents), paths, ...(command ? { command } : {}) };
  });
}

export const listPort: ListPort = (port) => (process.platform === 'win32' ? windowsListeners(port) : unixListeners(port));
