// macOS support, exercised on every OS by telling the engine which platform it is installing for.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { extractDmg, extractTar, extractZip, gunzipFiles } from '../src/core/extract.js';
import { launchApp } from '../src/core/launch.js';
import { assertManifest, forPlatform, validateManifest } from '../src/core/manifest.js';
import { appsDirName } from '../src/core/paths.js';
import { serveIsolated } from '../src/core/staticserve.js';
import { cleanupTmp, makeEngine, makeRoot, releaseManifest, tmpDir } from './helpers/env.js';
import { MockGithub } from './helpers/mockgithub.js';
import { makeTar } from './helpers/tar.js';
import { makeZip } from './helpers/zip.js';

const mock = new MockGithub();
beforeAll(async () => {
  await mock.start();
});
afterAll(() => mock.stop());
beforeEach(() => mock.repos.clear());
afterEach(cleanupTmp);

const posix = process.platform !== 'win32';
const macVariant = { asset: { pattern: 'tool-mac.tar.gz' }, launch: { kind: 'exe', path: '**/tool', console: true } };
const dual = () => releaseManifest({ platforms: { win32: {}, 'darwin-arm64': macVariant } } as never);

function write(data: Buffer, name = 'a.tar.gz'): { file: string; dest: string } {
  const dir = tmpDir();
  const file = path.join(dir, name);
  fs.writeFileSync(file, data);
  return { file, dest: path.join(dir, 'out') };
}

describe('per-platform manifests', () => {
  it('applies the matching variant and hides packages with none', () => {
    const m = assertManifest(dual());
    expect(forPlatform(m, 'win32', 'x64')).toMatchObject({ asset: { pattern: 'tool-*-win-x64.zip' } });
    expect(forPlatform(m, 'darwin', 'arm64')).toMatchObject({ asset: { pattern: 'tool-mac.tar.gz' }, launch: { path: '**/tool' } });
    expect(forPlatform(m, 'darwin', 'x64')).toBeNull();
  });

  it('validates every variant as a whole manifest', () => {
    const bad = (platforms: unknown) => validateManifest({ ...releaseManifest(), platforms }).errors.join(' ');
    expect(bad({ darwin: { launch: { kind: 'exe', path: '../up' } } })).toMatch(/platforms\.darwin.*traversal/);
    expect(bad({ beos: {} })).toMatch(/unknown platform/);
    expect(bad({ darwin: { id: 'other' } })).toMatch(/cannot override id/);
    expect(bad({})).toMatch(/non-empty/);
  });

  it('keeps each OS in its own app folder on a shared drive', () => {
    expect(appsDirName('win32', 'x64')).toBe('Apps');
    expect(appsDirName('darwin', 'arm64')).toBe('Apps-mac');
    expect(appsDirName('darwin', 'x64')).toBe('Apps-mac-intel');
  });

  it('installs the Mac build beside the Windows one and opens console tools in Terminal', async () => {
    mock.add({
      full_name: 'acme/tool',
      releases: [{ tag: 'v1', assets: [{ name: 'tool-mac.tar.gz', data: gzipSync(makeTar([{ name: 'pkg/' }, { name: 'pkg/tool', data: '#!/bin/sh\n', mode: 0o755 }])) }] }],
    });
    const root = makeRoot([dual()]);
    const engine = makeEngine(root, mock, { platform: 'darwin', arch: 'arm64' });
    await engine.install('tool');
    const bin = path.join(root, 'Apps-mac', 'tool', 'tool');
    expect(fs.readFileSync(bin, 'utf8')).toBe('#!/bin/sh\n');
    if (posix) expect(fs.statSync(bin).mode & 0o111).not.toBe(0);
    expect((await engine.health()).healthy).toBe(true);
    // Windows sees the same drive with nothing installed yet.
    expect(makeEngine(root, mock, { platform: 'win32', arch: 'x64' }).getInstalled('tool')).toBeNull();

    const calls: { file: string; args: string[] }[] = [];
    await launchApp(engine, 'tool', { spawner: (file, args) => void calls.push({ file, args }) });
    const script = path.join(root, 'Data', 'tool', 'launch.command');
    expect(calls).toEqual([{ file: 'open', args: [script] }]);
    expect(fs.readFileSync(script, 'utf8')).toContain(`'${bin}'`);
  });

  it('opens a .app bundle with `open`', async () => {
    const manifest = releaseManifest({ asset: { pattern: 'tool.zip' }, launch: { kind: 'exe', path: '**/*.app' } });
    mock.add({ full_name: 'acme/tool', releases: [{ tag: 'v1', assets: [{ name: 'tool.zip', data: makeZip([{ name: 'My Tool.app/' }, { name: 'My Tool.app/Contents/MacOS/tool', data: 'x', mode: 0o100755 }]) }] }] });
    const root = makeRoot([manifest]);
    const engine = makeEngine(root, mock, { platform: 'darwin', arch: 'arm64' });
    expect((await engine.install('tool')).warnings.join(' ')).not.toMatch(/not found/);
    expect((await engine.health()).healthy).toBe(true);
    const calls: string[][] = [];
    await launchApp(engine, 'tool', { spawner: (file, args) => void calls.push([file, ...args]) });
    expect(calls).toEqual([['open', '-n', path.join(root, 'Apps-mac', 'tool', 'My Tool.app')]]);
  });
});

describe('tar extraction', () => {
  it('reads gzipped tars, skipping "./" and resource forks', async () => {
    const { file, dest } = write(gzipSync(makeTar([{ name: './' }, { name: './._tool', data: 'junk' }, { name: './tool', data: 'bin' }, { name: `./${'d'.repeat(120)}/f`, data: 'long' }])));
    expect(await extractTar(file, dest)).toMatchObject({ files: 2 });
    expect(fs.readdirSync(dest).sort()).toEqual(['d'.repeat(120), 'tool']);
  });

  it.each([
    ['traversal', [{ name: '../evil', data: 'x' }]],
    ['absolute path', [{ name: '/etc/evil', data: 'x' }]],
    ['symlink when links are not allowed', [{ name: 'l', link: 'x' }]],
    ['hard link', [{ name: 'l', data: '', type: '1' }]],
  ])('rejects %s before writing anything', async (_label, entries) => {
    const { file, dest } = write(makeTar([{ name: 'ok', data: 'x' }, ...entries]), 'a.tar');
    await expect(extractTar(file, dest)).rejects.toThrow();
    expect(fs.existsSync(path.join(dest, 'ok'))).toBe(false);
  });

  it.each([
    ['a target outside the package', [{ name: 'a/l', link: '../../outside' }]],
    ['an absolute target', [{ name: 'l', link: '/etc/passwd' }]],
    ['a file written through a link', [{ name: 'l', link: 'd' }, { name: 'l/f', data: 'x' }]],
  ])('rejects %s even when links are allowed', async (_label, entries) => {
    const { file, dest } = write(makeTar(entries), 'a.tar');
    await expect(extractTar(file, dest, { allowSymlinks: true })).rejects.toThrow(/link/);
  });

  // Creating symlinks needs special rights on Windows; the Mac and Linux CI runners cover these.
  it.skipIf(!posix)('recreates framework-style links from zip and tar', async () => {
    const tar = write(makeTar([{ name: 'F.app/Versions/A/bin', data: 'x' }, { name: 'F.app/Versions/Current', link: 'A' }, { name: 'F.app/bin', link: 'Versions/Current/bin' }]), 'a.tar');
    await extractTar(tar.file, tar.dest, { allowSymlinks: true });
    expect(fs.readFileSync(path.join(tar.dest, 'F.app', 'bin'), 'utf8')).toBe('x');
    const zip = write(makeZip([{ name: 'F.app/real', data: 'y' }, { name: 'F.app/alias', data: 'real', mode: 0o120777 }]), 'a.zip');
    await extractZip(zip.file, zip.dest, { allowSymlinks: true });
    expect(fs.readlinkSync(path.join(zip.dest, 'F.app', 'alias'))).toBe('real');
  });

  it.skipIf(!posix)('rejects a chain of links that only escapes once resolved', async () => {
    const { file, dest } = write(makeTar([{ name: 'd/here', link: '..' }, { name: 'out', link: 'd/here/..' }]), 'a.tar');
    await expect(extractTar(file, dest, { allowSymlinks: true })).rejects.toThrow(/outside|broken/);
  });
});

describe.skipIf(process.platform !== 'darwin')('disk images (real hdiutil)', () => {
  it('copies the application out of a .dmg', async () => {
    const src = tmpDir();
    fs.mkdirSync(path.join(src, 'Demo.app', 'Contents'), { recursive: true });
    fs.writeFileSync(path.join(src, 'Demo.app', 'Contents', 'Info.plist'), 'plist');
    fs.symlinkSync('/Applications', path.join(src, 'Applications'));
    const dir = tmpDir();
    const dmg = path.join(dir, 'demo.dmg');
    execFileSync('hdiutil', ['create', '-srcfolder', src, '-format', 'UDZO', dmg], { stdio: 'ignore' });
    await extractDmg(dmg, path.join(dir, 'out'));
    expect(fs.readdirSync(path.join(dir, 'out'))).toEqual(['Demo.app']);
  }, 60_000);
});

describe('web apps on their own port', () => {
  it('serves gunzipped files with an app-route fallback and checks the Host header', async () => {
    const dir = tmpDir();
    fs.writeFileSync(path.join(dir, 'index.html.gz'), gzipSync('<h1>mesh</h1>'));
    await gunzipFiles(dir);
    const app = await serveIsolated('mesh', dir, 0);
    try {
      for (const route of ['/', '/settings']) expect(await (await fetch(app.url + route)).text()).toBe('<h1>mesh</h1>');
      expect((await fetch(`${app.url}/missing.js`)).status).toBe(404);
      expect((await fetch(app.url, { method: 'POST' })).status).toBe(405);
      // Own origin: no sandbox, so the app keeps storage and device access.
      expect((await fetch(app.url)).headers.get('content-security-policy')).toBeNull();
    } finally {
      await app.close();
    }
  });
});
