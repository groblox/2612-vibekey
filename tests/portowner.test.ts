// A page that answers on an app's port is only the app's when the app's own program serves it.
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import type { ChildProcess } from 'node:child_process';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { launchApp, type LaunchContext } from '../src/core/launch.js';
import { chainOf, judge, listPort, parseLsof, parseNetstat, rememberPid, startedPids, type Listener } from '../src/core/portowner.js';
import type { Spawner } from '../src/core/proc.js';
import { APPS, cleanupTmp, makeEngine, makeRoot, tmpDir } from './helpers/env.js';

afterEach(cleanupTmp);

const listener = (over: Partial<Listener> = {}): Listener => ({ pid: 900, name: 'other', address: '127.0.0.1', chain: [900, 4], paths: [], ...over });
const own = { dirs: ['/drive/Apps/tool'], pids: [500] };

describe('reading what the system says about a port', () => {
  it('takes only the listening sockets of the port from netstat, in any language', () => {
    const out = [
      'Aktive Verbindungen',
      '  Proto  Lokale Adresse         Remoteadresse          Status           PID',
      '  TCP    127.0.0.1:8791         0.0.0.0:0              ABHÖREN          11',
      '  TCP    0.0.0.0:8791           0.0.0.0:0              LISTENING        12',
      '  TCP    [::]:8791              [::]:0                 LISTENING        13',
      '  TCP    127.0.0.1:8791         127.0.0.1:50001        ESTABLISHED      11',
      '  TCP    127.0.0.1:50001        127.0.0.1:8791         ESTABLISHED      99',
      '  TCP    127.0.0.1:18791        0.0.0.0:0              LISTENING        14',
      '  UDP    0.0.0.0:8791           *:*                                     15',
    ].join('\r\n');
    expect(parseNetstat(out, 8791)).toEqual([
      { pid: 11, address: '127.0.0.1' },
      { pid: 12, address: '0.0.0.0' },
      { pid: 13, address: '::' },
    ]);
  });

  it('reads the fields of lsof', () => {
    expect(parseLsof('p41\ncnode\nfcwd\nn/Volumes/Kit/site\nftxt\nn/usr/local/bin/node\nftxt\nn/usr/lib/dyld\np42\ncControlCe\nf9\nn*:5000\n')).toEqual([
      { pid: 41, name: 'node', file: 'cwd', value: '/Volumes/Kit/site' },
      { pid: 41, name: 'node', file: 'txt', value: '/usr/local/bin/node' },
      { pid: 41, name: 'node', file: 'txt', value: '/usr/lib/dyld' },
      { pid: 42, name: 'ControlCe', file: '9', value: '*:5000' },
    ]);
  });

  it('follows a process back to the ones that started it, and stops at a loop', () => {
    expect(chainOf(30, new Map([[30, 20], [20, 10], [10, 0]]))).toEqual([30, 20, 10]);
    expect(chainOf(30, new Map([[30, 20], [20, 30]]))).toEqual([30, 20]);
  });
});

describe('whose page it is', () => {
  it('knows the app by a process VibeKey started, its folder, or its command line', () => {
    for (const mine of [{ chain: [900, 500] }, { paths: ['/drive/Apps/tool/bin/server'] }, { paths: ['/drive/Apps/tool'] }, { command: 'python /drive/Apps/tool/main.py' }]) {
      expect(judge([listener(mine)], '127.0.0.1', own, 'linux'), JSON.stringify(mine)).toEqual({ kind: 'ours' });
    }
  });

  it('calls another program foreign, also one from a folder whose name only begins the same', () => {
    for (const theirs of [{}, { paths: ['/drive/Apps/tool2/server'] }, { command: 'node /drive/Apps/tool-old/x.js' }]) {
      expect(judge([listener(theirs)], '127.0.0.1', own, 'linux'), JSON.stringify(theirs)).toEqual({ kind: 'foreign', listener: listener(theirs) });
    }
  });

  it('reads Windows and Mac paths without regard to case or slashes', () => {
    const windows = { dirs: ['\\Kit\\Apps\\tool'], pids: [] };
    expect(judge([listener({ paths: ['\\kit\\apps\\TOOL\\tool.exe'] })], '127.0.0.1', windows, 'win32').kind).toBe('ours');
    expect(judge([listener({ paths: ['/Drive/apps/Tool/x'] })], '127.0.0.1', own, 'darwin').kind).toBe('ours');
    expect(judge([listener({ paths: ['/Drive/apps/Tool/x'] })], '127.0.0.1', own, 'linux').kind).toBe('foreign');
  });

  it('judges the program that takes the connection: the exact address before the wildcard', () => {
    const app = listener({ pid: 1, chain: [1, 500], address: '0.0.0.0' });
    const other = listener({ address: '127.0.0.1' });
    expect(judge([app, other], '127.0.0.1', own, 'linux')).toEqual({ kind: 'foreign', listener: other });
    expect(judge([app], '127.0.0.1', own, 'linux').kind).toBe('ours');
    // `localhost` is either address family.
    expect(judge([listener({ chain: [500], address: '::1' })], 'localhost', own, 'linux').kind).toBe('ours');
    expect(judge([listener({ address: '*' })], 'localhost', own, 'linux').kind).toBe('foreign');
  });

  it('says it cannot tell when the system gives nothing to go on', () => {
    for (const nothing of [null, [], [listener({ address: '198.51.100.7' })]]) expect(judge(nothing, '127.0.0.1', own, 'linux')).toEqual({ kind: 'unknown' });
  });

  it('remembers what it started until the computer restarts', () => {
    const file = path.join(tmpDir(), 'deep', 'tool.json');
    expect(startedPids(file)).toEqual([]);
    for (const pid of [1, 2, 1, 3, 4, 5, 6, 7, 8, 9]) rememberPid(file, pid);
    expect(startedPids(file)).toEqual([1, 3, 4, 5, 6, 7, 8, 9]); // the last eight, each once
    fs.writeFileSync(file, JSON.stringify({ boot: 1000, pids: [7] })); // another start of this or another computer
    expect(startedPids(file)).toEqual([]);
    fs.writeFileSync(file, '{"boot":');
    expect(startedPids(file)).toEqual([]);
  });
});

// ───────────── launching into a busy port ─────────────

const server = http.createServer((_q, res) => res.end('someone else'));
let url = '';
beforeAll(async () => {
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => {
  server.closeAllConnections();
  server.close();
});

async function site(openUrl: string) {
  const entry = { id: 'site', name: 'Site', description: 'd', category: 'AI & Dev', type: 'local-app', mode: 'copy', source: { path: 'src-site' }, launch: { kind: 'command', command: 'npm', args: ['start'], openUrl } };
  const root = makeRoot([entry]);
  fs.mkdirSync(path.join(root, 'src-site'));
  fs.writeFileSync(path.join(root, 'src-site', 'package.json'), '{}');
  const engine = makeEngine(root);
  await engine.install('site');
  const calls: string[] = [];
  const spawner: Spawner = (file, args) => {
    calls.push([file, ...args].join(' '));
    return { pid: 4242 } as ChildProcess;
  };
  const record = path.join(engine.paths.state, 'started', 'site.json');
  return { root, engine, calls, spawner, record, app: path.join(root, APPS, 'site') };
}

describe('launching an app whose port is taken', () => {
  const answers: LaunchContext['fetchImpl'] = async () => new Response('ok');

  it('does not open another program’s page, and starts nothing', async () => {
    const { engine, calls, spawner } = await site('http://127.0.0.1:8123');
    const listening = async () => [listener({ name: 'python.exe', pid: 77, chain: [77] })];
    await expect(launchApp(engine, 'site', { spawner, fetchImpl: answers, listPort: listening })).rejects.toThrow(
      'Port 8123 is in use by another program (python.exe, process 77), so Site was not started. Close that program and launch again. If that page is Site after all, open http://127.0.0.1:8123 in your browser.',
    );
    expect(calls).toEqual([]);
  });

  it('only opens the page when the program on the port runs from the app’s folder', async () => {
    const { engine, calls, spawner, app } = await site('http://127.0.0.1:8123');
    const listening = async (port: number) => (port === 8123 ? [listener({ paths: [path.join(app, 'server.exe')] })] : []);
    expect((await launchApp(engine, 'site', { spawner, fetchImpl: answers, listPort: listening })).description).toBe('open http://127.0.0.1:8123');
    expect(calls).toHaveLength(1);
    expect(calls[0]).not.toContain('npm');
  });

  it('opens the page as before when the system cannot say who is listening', async () => {
    const { engine, calls, spawner } = await site('http://127.0.0.1:8123');
    expect((await launchApp(engine, 'site', { spawner, fetchImpl: answers, listPort: async () => null })).description).toBe('open http://127.0.0.1:8123');
    expect(calls).toHaveLength(1);
  });

  it('knows its own server again by the process it started', async () => {
    const { engine, calls, spawner, record } = await site('http://127.0.0.1:8123');
    let asked = 0;
    const later: LaunchContext['fetchImpl'] = async () => {
      if (!asked++) throw new Error('nothing there yet');
      return new Response('ok');
    };
    expect((await launchApp(engine, 'site', { spawner, fetchImpl: later })).description).toBe('npm start');
    expect(startedPids(record)).toEqual([4242]);
    // A grandchild of that process now serves the port.
    const listening = async () => [listener({ pid: 6000, chain: [6000, 5000, 4242] })];
    await expect.poll(() => calls.length).toBe(2); // npm, then the page
    expect((await launchApp(engine, 'site', { spawner, fetchImpl: answers, listPort: listening })).description).toBe('open http://127.0.0.1:8123');
  });

  // The real thing: this test process serves the port, asked of the system Windows and macOS run on.
  it.skipIf(process.platform !== 'win32' && process.platform !== 'darwin')('asks the system who holds the port', async () => {
    const found = await listPort(Number(new URL(url).port));
    expect(found?.map((l) => l.pid)).toContain(process.pid);
    const { engine, calls, spawner, record } = await site(url);
    await expect(launchApp(engine, 'site', { spawner })).rejects.toThrow(new RegExp(`in use by another program \\(.+, process ${process.pid}\\)`));
    expect(calls).toEqual([]);
    rememberPid(record, process.pid);
    expect((await launchApp(engine, 'site', { spawner })).description).toBe(`open ${url}`);
  });
});
