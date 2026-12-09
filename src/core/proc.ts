import { execFile, spawn, type ChildProcess } from 'node:child_process';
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

/** Command + args for spawning a bare command name (npm, uv, python...) without a shell-injection surface. */
export function shellCommand(command: string, args: string[] = []): { file: string; args: string[]; verbatim: boolean } {
  if (process.platform === 'win32') {
    // Manifest validation guarantees command is a bare name and args contain no `"`/`%`/newlines.
    const quoted = [command, ...args].map((a) => (/[\s&|<>^()]/.test(a) || a === '' ? `"${a}"` : a)).join(' ');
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
