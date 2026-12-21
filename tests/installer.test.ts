import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { containedEnv, guardRegistry, pinVenv, relocateVenv, type RegRunner } from '../src/core/contain.js';
import { launchApp } from '../src/core/launch.js';
import { validateManifest } from '../src/core/manifest.js';
import { dirSize } from '../src/core/paths.js';
import type { ScriptRunner } from '../src/core/proc.js';
import { cleanupTmp, makeEngine, makeRoot, tmpDir } from './helpers/env.js';
import { MockGithub } from './helpers/mockgithub.js';

const manifest = {
  id: 'studio',
  name: 'Studio',
  description: 'A contained install',
  category: 'AI & Dev',
  type: 'github-installer',
  repo: 'acme/studio',
  script: 'install.ps1',
  env: { TOOL_HOME: '{home}', TOOL_DOCS: '{data}/documents', TOOL_FLAG: '1' },
  runtime: ['venv', 'cache'],
  venv: 'venv',
  launch: { kind: 'exe', path: 'venv/python.exe', args: ['-m', 'studio'], openUrl: 'http://127.0.0.1:8898' },
};

/** A registry held in memory, answering in reg.exe's output format. */
function fakeRegistry(initial: Record<string, Record<string, [string, string]>> = {}) {
  const keys = new Map(Object.entries(initial).map(([k, v]) => [k, new Map(Object.entries(v))]));
  const calls: string[][] = [];
  const reg: RegRunner = async (args) => {
    calls.push(args);
    const [verb, key, ...rest] = args as [string, string, ...string[]];
    const flag = (f: string) => (rest.includes(f) ? rest[rest.indexOf(f) + 1] : undefined);
    const name = flag('/v');
    const values = keys.get(key);
    if (verb === 'query') {
      if (!values || (name && !values.has(name))) throw new Error('not found');
      const [type, data] = name ? values.get(name)! : ['', ''];
      return name ? `\r\n${key}\r\n    ${name}    ${type}    ${data}\r\n` : key;
    }
    if (verb === 'add') (values ?? keys.set(key, new Map()).get(key)!).set(name!, [flag('/t')!, flag('/d')!]);
    else if (name) values?.delete(name);
    else keys.delete(key);
    return '';
  };
  return { reg, keys, calls };
}

const mock = new MockGithub();
beforeAll(async () => {
  await mock.start();
});
afterAll(async () => {
  await mock.stop();
  cleanupTmp();
});

describe('containment', () => {
  it('moves the profile into the home and drops host settings that point elsewhere', () => {
    const user = tmpDir();
    const home = path.join(tmpDir(), 'home');
    const sep = process.platform === 'win32' ? ';' : ':';
    const system = path.join(tmpDir(), 'bin');
    const env = containedEnv(
      home,
      { Path: [path.join(user, 'winget'), system].join(sep), UNSLOTH_HOME: 'elsewhere', HF_HOME: 'elsewhere', HF_TOKEN: 'keep', UV_CACHE_DIR: 'elsewhere', userprofile: user, EDITOR: 'vi' },
      process.platform,
      user,
    );
    expect(env.HOME).toBe(path.join(home, '_profile'));
    if (process.platform === 'win32') {
      expect(env.USERPROFILE).toBe(path.join(home, '_profile'));
      expect(env.LOCALAPPDATA).toBe(path.join(home, '_profile', 'AppData', 'Local'));
      expect(env.TEMP).toBe(path.join(home, '_tmp'));
      expect(env).not.toHaveProperty('userprofile');
    }
    expect(env).not.toHaveProperty('UNSLOTH_HOME');
    expect(env).not.toHaveProperty('HF_HOME');
    expect(env).not.toHaveProperty('UV_CACHE_DIR');
    expect(env.HF_TOKEN).toBe('keep');
    expect(env.EDITOR).toBe('vi');
    expect(env.Path).toBe(system);
  });

  it('re-points a venv after the folder moves, and leaves a current one alone', () => {
    const home = path.join(tmpDir(), 'Data', 'studio', 'home');
    const venv = path.join(home, 'venv');
    fs.mkdirSync(venv, { recursive: true });
    const cfg = path.join(venv, 'pyvenv.cfg');
    fs.writeFileSync(cfg, `home = ${path.join('X:', 'old', 'Data', 'studio', 'home', 'python', 'cp313')}\nversion_info = 3.13\n`);
    expect(relocateVenv(venv, home, 'Data/studio/home')).toBe(true);
    expect(fs.readFileSync(cfg, 'utf8')).toBe(`home = ${path.join(home, 'python', 'cp313')}\nversion_info = 3.13\n`);
    expect(relocateVenv(venv, home, 'Data/studio/home')).toBe(false);
  });

  it('swaps uv’s path-bound python.exe for CPython’s launcher on Windows', () => {
    const root = tmpDir();
    const base = path.join(root, 'python');
    const venv = path.join(root, 'venv');
    fs.mkdirSync(path.join(base, 'Lib', 'venv', 'scripts', 'nt'), { recursive: true });
    fs.mkdirSync(path.join(venv, 'Scripts'), { recursive: true });
    fs.writeFileSync(path.join(base, 'Lib', 'venv', 'scripts', 'nt', 'venvlauncher.exe'), 'cpython launcher');
    fs.writeFileSync(path.join(venv, 'Scripts', 'python.exe'), 'uv shim');
    fs.writeFileSync(path.join(venv, 'pyvenv.cfg'), `home = ${base}\r\nversion_info = 3.13\r\n`);
    pinVenv(venv, 'win32');
    expect(fs.readFileSync(path.join(venv, 'Scripts', 'python.exe'), 'utf8')).toBe('cpython launcher');
    expect(fs.existsSync(path.join(venv, 'Scripts', 'pythonw.exe'))).toBe(false);
  });

  it('counts hard-linked files once when sizing a folder', async () => {
    const dir = tmpDir();
    fs.mkdirSync(path.join(dir, 'cache'));
    fs.writeFileSync(path.join(dir, 'cache', 'wheel'), 'x'.repeat(100));
    fs.linkSync(path.join(dir, 'cache', 'wheel'), path.join(dir, 'installed'));
    expect(await dirSize(dir)).toBe(100);
  });

  it('puts back the per-user registry values an installer changed, even when it fails', async () => {
    const { reg, keys } = fakeRegistry({ 'HKCU\\Environment': { CUDA_PATH: ['REG_SZ', 'C:\\cuda'] } });
    const installer = async () => {
      await reg(['add', 'HKCU\\Environment', '/v', 'CUDA_PATH', '/t', 'REG_SZ', '/d', 'D:\\other', '/f']);
      await reg(['add', 'HKCU\\Environment', '/v', 'TORCHINDUCTOR_CACHE_DIR', '/t', 'REG_SZ', '/d', 'H:\\x', '/f']);
      await reg(['add', 'HKCU\\Software\\Unsloth', '/v', 'PathBackup', '/t', 'REG_EXPAND_SZ', '/d', 'p', '/f']);
      throw new Error('boom');
    };
    await expect(guardRegistry(installer, reg, 'win32')).rejects.toThrow('boom');
    expect(Object.fromEntries(keys.get('HKCU\\Environment')!)).toEqual({ CUDA_PATH: ['REG_SZ', 'C:\\cuda'] });
    expect(keys.has('HKCU\\Software\\Unsloth')).toBe(false);
  });

  it('leaves an existing install’s registry values untouched and never calls reg.exe off Windows', async () => {
    const win = fakeRegistry({ 'HKCU\\Software\\Unsloth': { PathBackup: ['REG_EXPAND_SZ', 'mine'] } });
    expect((await guardRegistry(async () => 1, win.reg, 'win32')).restored).toEqual([]);
    expect(win.calls.every((c) => c[0] === 'query')).toBe(true);
    const mac = fakeRegistry();
    await guardRegistry(async () => 1, mac.reg, 'darwin');
    expect(mac.calls).toEqual([]);
  });
});

describe('github-installer manifests', () => {
  const errors = (over: Record<string, unknown>) => validateManifest({ ...manifest, ...over }).errors.join('; ');

  it('accepts the shape used here', () => {
    expect(validateManifest(manifest).errors).toEqual([]);
  });

  it.each([
    [{ script: '../install.ps1' }, /script/],
    [{ script: 'install.exe' }, /\.ps1 or \.sh/],
    [{ env: { PATH: 'x' } }, /env\.PATH/],
    [{ env: { USERPROFILE: 'C:/' } }, /env\.USERPROFILE/],
    [{ env: { OK: 'a\nb' } }, /single-line/],
    [{ runtime: ['../..'] }, /runtime/],
    [{ venv: 'C:/venv' }, /venv/],
    [{ launch: { kind: 'url', url: 'https://example.com' } }, /exe launch/],
    [{ launch: { kind: 'exe', path: 'a.exe', openUrl: 'http://example.com' } }, /localhost/],
  ])('rejects %j', (over, message) => {
    expect(errors(over)).toMatch(message);
  });
});

describe('installing a github-installer package', () => {
  const release = (tag: string) => {
    mock.add({ full_name: 'acme/studio', releases: [{ tag, assets: [] }], files: { 'install.ps1': `# installer ${tag}` } });
  };

  /** Stands in for PowerShell: lays out what the real script would, inside whatever home it was given. */
  function fakeScript(seen: { args: string[]; env: NodeJS.ProcessEnv; script: string }[], fail = false): ScriptRunner {
    return async (_file, args, opts) => {
      seen.push({ args, env: opts.env, script: fs.readFileSync(args.at(-1)!, 'utf8') });
      if (fail) throw new Error('The install script failed with exit code 1.');
      for (const [rel, data] of [['venv/python.exe', 'exe'], ['cache/blob', 'x'], ['accounts/chats.db', 'mine']] as const) {
        fs.mkdirSync(path.dirname(path.join(opts.cwd, rel)), { recursive: true });
        if (!fs.existsSync(path.join(opts.cwd, rel))) fs.writeFileSync(path.join(opts.cwd, rel), data);
      }
      opts.onLine?.('installed');
    };
  }

  const setup = (fail = false) => {
    const root = makeRoot([manifest]);
    const seen: Parameters<typeof fakeScript>[0] = [];
    const engine = makeEngine(root, mock, { platform: 'win32', reg: fakeRegistry().reg, runScript: fakeScript(seen, fail) });
    return { root, engine, seen, home: path.join(engine.paths.data, 'studio', 'home') };
  };

  it('runs the script at the release tag, contained, and launches from the home', async () => {
    release('v1');
    const { root, engine, seen, home } = setup();
    const phases: string[] = [];
    const r = await engine.install('studio', (p) => phases.push(p.phase));
    expect(r.version).toBe('v1');
    expect(phases).toContain('setup');
    expect(seen[0]!.script).toBe('# installer v1');
    expect(seen[0]!.args).toContain('RemoteSigned');
    expect(seen[0]!.env.TOOL_HOME).toBe(home);
    expect(seen[0]!.env.TOOL_DOCS).toBe(path.join(root, 'Data', 'studio', 'documents'));
    expect(seen[0]!.env.USERPROFILE).toBe(path.join(home, '_profile'));
    expect(engine.hasRollback('studio')).toBe(false);
    const plan = await launchApp(engine, 'studio', { dryRun: true });
    expect(plan.file).toBe(path.join(home, 'venv', 'python.exe'));
    expect(plan.cwd).toBe(home);
    expect(plan.url).toBe('http://127.0.0.1:8898');
    expect((await engine.health()).healthy).toBe(true);
  });

  it('only opens the page when the app is already running', async () => {
    release('v1');
    const { engine } = setup();
    await engine.install('studio');
    const started: string[] = [];
    const plan = await launchApp(engine, 'studio', { spawner: (file, args) => (started.push([file, ...args].join(' ')), undefined), fetchImpl: async () => new Response('ok'), listPort: async () => null });
    expect(plan.description).toBe('open http://127.0.0.1:8898');
    expect(started).toHaveLength(1);
    expect(started[0]).not.toContain('python');
  });

  it('updates in the same home, and uninstall deletes the software but keeps the user’s files', async () => {
    release('v1');
    const { engine, seen, home } = setup();
    await engine.install('studio');
    release('v2');
    const r = await engine.update('studio');
    expect([r.previousVersion, r.version]).toEqual(['v1', 'v2']);
    expect(seen[1]!.env.TOOL_HOME).toBe(home);
    await engine.remove('studio');
    expect(fs.existsSync(path.join(home, 'venv'))).toBe(false);
    expect(fs.existsSync(path.join(home, 'cache'))).toBe(false);
    expect(fs.readFileSync(path.join(home, 'accounts', 'chats.db'), 'utf8')).toBe('mine');
    expect(engine.getInstalled('studio')).toBeNull();
  });

  it('carries the containment into the macOS Terminal script without writing other variables to disk', async () => {
    release('v1');
    mock.add({ full_name: 'acme/studio', releases: [{ tag: 'v1', assets: [] }], files: { 'install.sh': '# installer' } });
    const mac = { ...manifest, script: 'install.sh', launch: { kind: 'exe', path: 'venv/python.exe', console: true } };
    const root = makeRoot([mac]);
    const engine = makeEngine(root, mock, { platform: 'darwin', arch: 'arm64', runScript: fakeScript([]) });
    await engine.install('studio');
    process.env.VIBEKEY_TEST_SECRET = 'do-not-write';
    try {
      await launchApp(engine, 'studio', { spawner: () => undefined });
    } finally {
      delete process.env.VIBEKEY_TEST_SECRET;
    }
    const script = fs.readFileSync(path.join(root, 'Data', 'studio', 'launch.command'), 'utf8');
    const home = path.join(root, 'Data', 'studio', 'home-mac');
    expect(script).toContain(`export HOME='${path.join(home, '_profile')}'`);
    expect(script).toContain(`export TOOL_HOME='${home}'`);
    expect(script).toContain('unset "$v"');
    expect(script.indexOf('unset "$v"')).toBeLessThan(script.indexOf('export TOOL_HOME'));
    expect(script).not.toContain('do-not-write');
  });

  it('does not record an install whose script failed', async () => {
    release('v1');
    const { engine } = setup(true);
    await expect(engine.install('studio')).rejects.toThrow(/exit code 1/);
    expect(engine.getInstalled('studio')).toBeNull();
  });
});
