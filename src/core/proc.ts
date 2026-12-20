import { execFile, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';

export interface RunResult {
  stdout: string;
  stderr: string;
}

export function runFile(file: string, args: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number } = {}): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      { cwd: opts.cwd, env: opts.env ?? process.env, timeout: opts.timeoutMs ?? 10 * 60_000, windowsHide: true, maxBuffer: 32 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) {
          const e = new Error(`${file} ${args.join(' ')} failed: ${(stderr || err.message).toString().trim().slice(-800)}`);
          reject(e);
        } else resolve({ stdout: stdout.toString(), stderr: stderr.toString() });
      },
    );
  });
}

/** A port nothing uses, for a program started for one page. */
export const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const s = net.createServer().once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address() as net.AddressInfo;
      s.close(() => resolve(port));
    });
  });

/** It has stopped, or never started. */
export const ended = (c: ChildProcess): boolean => c.exitCode !== null || c.signalCode !== null || c.pid === undefined;

let gitChecked: boolean | undefined;
export async function gitAvailable(): Promise<boolean> {
  if (gitChecked === undefined) {
    try {
      await runFile('git', ['--version'], { timeoutMs: 8000 });
      gitChecked = true;
    } catch {
      gitChecked = false;
    }
  }
  return gitChecked;
}

export async function git(args: string[], cwd?: string): Promise<string> {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: 'echo' };
  const r = await runFile('git', ['-c', 'protocol.ext.allow=never', ...args], { cwd, env, timeoutMs: 15 * 60_000 });
  return r.stdout.trim();
}

/** Quote one argument for a single-layer Windows `cmd.exe /d /s /c` or `/k` command line. */
export function cmdQuote(a: string): string {
  if (a === '') return '""';
  if (!/[\s&|<>^()%]/.test(a)) return a;
  // In cmd.exe command-line mode, %VAR% is expanded even inside quotes while ^ is literal inside quotes.
  // Splitting around % puts ^% outside quotes so % stays literal without exposing other metacharacters.
  return a
    .split('%')
    .map((part) => (part ? `"${part}"` : ''))
    .join('^%');
}

/** Command + args for spawning a bare command name (npm, uv, python...) without a shell-injection surface. */
export function shellCommand(command: string, args: string[] = []): { file: string; args: string[]; verbatim: boolean } {
  if (process.platform === 'win32') {
    const quoted = [command, ...args].map(cmdQuote).join(' ');
    return { file: process.env.ComSpec ?? 'cmd.exe', args: ['/d', '/s', '/c', `"${quoted}"`], verbatim: true };
  }
  return { file: command, args, verbatim: false };
}

export function runCommand(command: string, args: string[], opts: { cwd: string; env?: NodeJS.ProcessEnv; timeoutMs?: number }): Promise<RunResult> {
  const sc = shellCommand(command, args);
  return new Promise((resolve, reject) => {
    execFile(
      sc.file,
      sc.args,
      { cwd: opts.cwd, env: opts.env ?? process.env, timeout: opts.timeoutMs ?? 15 * 60_000, windowsHide: true, windowsVerbatimArguments: sc.verbatim, maxBuffer: 32 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) reject(new Error(`\`${command} ${args.join(' ')}\` failed: ${(stderr || err.message).toString().trim().slice(-800)}`));
        else resolve({ stdout: stdout.toString(), stderr: stderr.toString() });
      },
    );
  });
}

export type ScriptRunner = (
  file: string,
  args: string[],
  opts: { cwd: string; env: NodeJS.ProcessEnv; logFile: string; onLine?: (line: string) => void; timeoutMs?: number },
) => Promise<void>;

/** Run a long installer: everything goes to `logFile`, each line is reported, and a hang kills the whole tree. */
export const runScript: ScriptRunner = (file, args, opts) =>
  new Promise((resolve, reject) => {
    fs.mkdirSync(path.dirname(opts.logFile), { recursive: true });
    const log = fs.openSync(opts.logFile, 'w');
    const posix = process.platform !== 'win32';
    const child = spawn(file, args, { cwd: opts.cwd, env: opts.env, stdio: ['ignore', 'pipe', 'pipe'], detached: posix, windowsHide: true });
    const tail: string[] = [];
    let pending = '';
    const take = (chunk: Buffer) => {
      fs.writeSync(log, chunk);
      const lines = (pending + chunk.toString()).split(/\r\n|\n|\r/);
      pending = lines.pop() ?? '';
      for (const raw of lines) {
        // eslint-disable-next-line no-control-regex
        const line = raw.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, '').trim();
        if (!line) continue;
        tail.push(line);
        if (tail.length > 8) tail.shift();
        opts.onLine?.(line.slice(0, 200));
      }
    };
    child.stdout.on('data', take);
    child.stderr.on('data', take);
    const limit = opts.timeoutMs ?? 3 * 60 * 60_000;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      if (!posix) spawn('taskkill', ['/pid', String(child.pid), '/t', '/f'], { stdio: 'ignore', windowsHide: true });
      else if (child.pid) process.kill(-child.pid, 'SIGKILL');
    }, limit);
    const done = (error?: Error) => {
      clearTimeout(timer);
      fs.closeSync(log);
      if (error) reject(error);
      else resolve();
    };
    child.on('error', (e) => done(e));
    child.on('close', (code) => {
      if (code === 0) return done();
      const why = timedOut ? `did not finish within ${Math.round(limit / 60_000)} minutes` : `failed with exit code ${code}`;
      done(new Error(`The install script ${why}. Full log: ${opts.logFile}\n${tail.join('\n').slice(-800)}`));
    });
  });

export type Spawner = (file: string, args: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv; verbatim?: boolean; detached?: boolean }) => ChildProcess | undefined;

export const defaultSpawner: Spawner = (file, args, opts) => {
  const child = spawn(file, args, {
    cwd: opts.cwd,
    env: opts.env ?? process.env,
    detached: opts.detached ?? true,
    stdio: 'ignore',
    windowsVerbatimArguments: opts.verbatim,
    windowsHide: false,
  });
  child.on('error', () => undefined);
  child.unref();
  return child;
};

export function prependPath(env: NodeJS.ProcessEnv, dir: string): NodeJS.ProcessEnv {
  const key = Object.keys(env).find((k) => k.toLowerCase() === 'path') ?? 'PATH';
  return { ...env, [key]: `${dir}${path.delimiter}${env[key] ?? ''}` };
}
