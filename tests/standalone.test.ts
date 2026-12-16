import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { chromium, expect as pw, type Browser } from '@playwright/test';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { runCli } from '../src/cli.js';
import { startServer, type RunningServer } from '../src/server/server.js';
import { homeOf, misplaced } from '../src/standalone.js';
import { cleanupTmp, makeEngine, makeRoot, releaseManifest } from './helpers/env.js';
import { MockGithub } from './helpers/mockgithub.js';

const mock = new MockGithub();
const POST = { method: 'POST', headers: { 'x-vibekey': '1', 'content-type': 'application/json' } };
beforeAll(() => mock.start());
afterAll(async () => {
  await mock.stop();
  cleanupTmp();
});

describe('where the product keeps its files', () => {
  it('is the folder that holds the program, or the app bundle', () => {
    expect(homeOf(path.join('D:', 'Tools', 'VibeKey.exe'))).toBe(path.join('D:', 'Tools'));
    expect(homeOf('/Volumes/Stick/VibeKey.app/Contents/MacOS/VibeKey')).toBe('/Volumes/Stick');
    expect(homeOf('/Volumes/My Stick/VibeKey 2.app/Contents/MacOS/VibeKey')).toBe('/Volumes/My Stick');
  });

  it('refuses places whose contents disappear', () => {
    expect(misplaced('/private/var/folders/x/T/AppTranslocation/1/d/VibeKey.app/Contents/MacOS/VibeKey')).toMatch(/Move VibeKey/);
    expect(misplaced(path.join(os.tmpdir(), 'Temp1_VibeKey-Windows.zip', 'VibeKey.exe'))).toMatch(/Unzip VibeKey/);
    expect(misplaced(path.resolve('/stick/VibeKey.exe'))).toBeNull();
  });
});

describe('a server that ends with its window', () => {
  let srv: RunningServer;
  let browser: Browser | undefined;
  const ended = vi.fn();
  const start = async (opts: object = { onIdle: ended, idleMs: 400 }) => {
    ended.mockClear();
    srv = await startServer({ engine: makeEngine(makeRoot([releaseManifest()]), mock), port: 0, ...opts });
  };
  afterEach(async () => {
    await browser?.close();
    browser = undefined;
    await srv.close();
  });
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const open = async () => {
    browser = await chromium.launch().catch(() => chromium.launch({ channel: 'msedge' }));
    const page = await browser.newPage();
    await page.goto(srv.url);
    await pw(page.locator('.card')).toHaveCount(1);
    return page;
  };

  it('keeps running while the window is open or reloaded, and ends after it closes', async () => {
    // Long enough for a reload on a busy computer; each sleep is longer still, so an early end would show.
    await start({ onIdle: ended, idleMs: 2000 });
    const page = await open();
    await sleep(2500);
    expect(ended).not.toHaveBeenCalled();
    await page.reload();
    await pw(page.locator('.card')).toHaveCount(1);
    await sleep(2500);
    expect(ended).not.toHaveBeenCalled();
    await page.close();
    await expect.poll(() => ended.mock.calls.length, { timeout: 8000 }).toBe(1);
  }, 30_000);

  it('waits longer for the first window', async () => {
    await start();
    await sleep(1200);
    expect(ended).not.toHaveBeenCalled();
  });

  it('ends at once with Quit, and says so', async () => {
    await start({ onIdle: ended });
    const page = await open();
    const closed = page.waitForEvent('close', { timeout: 1500 }).catch(() => undefined);
    await page.getByRole('button', { name: 'Quit VibeKey' }).click();
    await expect.poll(() => ended.mock.calls.length).toBe(1);
    await closed;
    if (!page.isClosed()) await pw(page.getByText('VibeKey has closed')).toBeVisible();
  });

  it('says so in a window whose program has stopped', async () => {
    await start();
    const page = await open();
    await srv.close();
    await pw(page.getByText('VibeKey has closed')).toBeVisible();
  });

  it('has no Quit when it was started from a terminal', async () => {
    await start({});
    const page = await open();
    await pw(page.getByRole('button', { name: 'Quit VibeKey' })).toBeHidden();
    expect((await fetch(`${srv.url}/api/quit`, { ...POST, body: '{}' })).status).toBe(400);
  });
});

describe('a port that is taken', () => {
  const io = () => {
    const lines: string[] = [];
    return { lines, out: (l: string) => void lines.push(l), err: (l: string) => void lines.push(l) };
  };

  it('is recognised as this VibeKey only when it serves the same folder', async () => {
    const root = makeRoot([releaseManifest()]);
    const srv = await startServer({ engine: makeEngine(root, mock), port: 0 });
    const args = ['ui', '--no-open', '--port', String(srv.port), '--root'];
    const same = io();
    expect(await runCli([...args, root], same)).toBe(0);
    expect(same.lines.join()).toContain('already running');
    const other = io();
    expect(await runCli([...args, makeRoot([releaseManifest()])], other)).toBe(1);
    expect(other.lines.join()).toContain('in use by another program');
    await srv.close();
  });

  it('is passed over by the packaged program', async () => {
    const blocker = http.createServer((_q, s) => s.end('something else'));
    await new Promise<void>((r) => blocker.listen(0, '127.0.0.1', r));
    const { port } = blocker.address() as AddressInfo;
    const root = makeRoot([releaseManifest()]);
    fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({ port }));
    const seen = io();
    const done = runCli(['ui', '--no-open', '--root', root], seen, process.env, { standalone: true });
    await expect.poll(() => seen.lines.join()).toContain('VibeKey is running at');
    const url = /http:\/\/[\d.:]+/.exec(seen.lines.join())![0];
    expect(url).not.toContain(`:${port}`);
    await fetch(`${url}/api/quit`, { ...POST, body: '{}' });
    expect(await done).toBe(0);
    blocker.close();
  });
});
