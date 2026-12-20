import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadCatalog } from '../src/core/catalog.js';
import { DEFAULT_CONFIG } from '../src/core/config.js';
import { CATEGORIES, assertManifest, isExternalReference, validateManifest, forPlatform } from '../src/core/manifest.js';
import { programDir, rootPaths } from '../src/core/paths.js';

const base = { id: 'demo', name: 'Demo', description: 'd', category: 'AI & Dev' };
const release = { ...base, type: 'github-release', repo: 'acme/demo', asset: { pattern: 'demo-*.zip' }, launch: { kind: 'exe', path: 'demo.exe' } };

describe('PackageManifest validation', () => {
  it('accepts the three package types', () => {
    expect(validateManifest(release).ok).toBe(true);
    expect(validateManifest({ ...base, type: 'github-repo', repo: 'acme/web', launch: { kind: 'static', path: 'index.html' } }).ok).toBe(true);
    expect(validateManifest({ ...base, type: 'local-app', source: { path: 'Apps/x' }, launch: { kind: 'exe', path: 'x.exe' } }).ok).toBe(true);
    expect(validateManifest({ ...base, type: 'local-app', source: { url: 'http://127.0.0.1:3000' } }).ok).toBe(true);
  });

  it('exposes the LiberKey-style categories', () => {
    expect(CATEGORIES).toEqual(['AI & Dev', 'Audio & Media', 'Maps & 3D', 'Productivity', 'System & Files', 'Creative & Retro', 'Network', 'Radio & Hardware']);
  });

  it.each([
    [{ ...release, id: 'Bad Id' }, 'id'],
    [{ ...release, id: '../x' }, 'id'],
    [{ ...release, category: 'Games' }, 'category'],
    [{ ...release, type: 'npm-package' }, 'type'],
    [{ ...release, repo: 'not-a-repo' }, 'repo'],
    [{ ...release, repo: 'a/b/c' }, 'repo'],
    [{ ...release, asset: {} }, 'asset.pattern'],
    [{ ...release, asset: { pattern: 'a/b.zip' } }, 'asset.pattern'],
    [{ ...release, asset: { pattern: 'x.exe', saveAs: '../up.exe' } }, 'traversal'],
    [{ ...release, sha256: 'abc' }, 'sha256'],
    [{ ...release, launch: undefined }, 'launch'],
    [{ ...release, homepage: 'http://insecure.example' }, 'homepage'],
    [{ ...release, persist: ['../Data'] }, 'traversal'],
    [{ ...release, description: 'x'.repeat(401) }, 'description'],
    ['nope', 'object'],
  ])('rejects invalid manifest (%#)', (input, needle) => {
    const r = validateManifest(input);
    expect(r.ok).toBe(false);
    expect(r.errors.join(' ')).toContain(needle);
  });

  it('enforces portable relative launch paths', () => {
    for (const p of ['/abs/tool.exe', 'C:\\tool.exe', '..\\..\\tool.exe', 'a/../../b.exe']) {
      expect(validateManifest({ ...release, launch: { kind: 'exe', path: p } }).ok).toBe(false);
    }
    const ok = validateManifest({ ...release, launch: { kind: 'exe', path: 'bin\\tool.exe' } });
    expect(ok.manifest?.launch).toMatchObject({ path: 'bin/tool.exe' });
  });

  it('only allows bare command names and shell-safe args', () => {
    const cmd = (command: string, args?: string[]) => validateManifest({ ...base, type: 'github-repo', repo: 'a/b', launch: { kind: 'command', command, args } });
    expect(cmd('npm', ['run', 'dev']).ok).toBe(true);
    expect(cmd('npm run dev').ok).toBe(false);
    expect(cmd('..\\evil.exe').ok).toBe(false);
    expect(cmd('npm & calc').ok).toBe(false);
    expect(cmd('npm', ['"; calc; "']).ok).toBe(false);
    expect(cmd('npm', ['%PATH%']).ok).toBe(false);
  });

  it('restricts openUrl to localhost', () => {
    const v = (openUrl: string) => validateManifest({ ...base, type: 'github-repo', repo: 'a/b', launch: { kind: 'command', command: 'npm', openUrl } }).ok;
    expect(v('http://127.0.0.1:5173')).toBe(true);
    expect(v('http://localhost:3000/x')).toBe(true);
    expect(v('https://evil.example')).toBe(false);
  });

  it('rejects git method combined with release tracking', () => {
    expect(validateManifest({ ...base, type: 'github-repo', repo: 'a/b', method: 'git', track: 'release', launch: { kind: 'static', path: 'index.html' } }).ok).toBe(false);
  });

  it('local-app: relative paths only; ../ sibling references are flagged as non-portable', () => {
    const l = (p: string, mode = 'reference') => validateManifest({ ...base, type: 'local-app', mode, source: { path: p }, launch: { kind: 'static', path: 'index.html' } });
    expect(l('/abs/path').ok).toBe(false);
    expect(l('C:\\proj\\x').ok).toBe(false);
    expect(l('sub/../../x').ok).toBe(false);
    const sibling = l('../2611-woodland-rts/dist');
    expect(sibling.ok).toBe(true);
    expect(isExternalReference(sibling.manifest!)).toBe(true);
    expect(isExternalReference(l('../x', 'copy').manifest!)).toBe(false);
    expect(isExternalReference(l('Apps/inside').manifest!)).toBe(false);
  });

  it('assertManifest throws a readable error', () => {
    expect(() => assertManifest({ id: 'x' })).toThrow(/Invalid manifest "x"/);
  });
});

describe('shipped catalogs', () => {
  const load = (name: string) => JSON.parse(fs.readFileSync(path.join(programDir(), 'Catalog', name), 'utf8')) as { entries: unknown[] };

  it('starter catalog: 36 valid, unique entries across every category', () => {
    const { entries } = load('starter.json');
    expect(entries).toHaveLength(36);
    const parsed = entries.map(assertManifest);
    expect(new Set(parsed.map((m) => m.id)).size).toBe(36);
    expect(new Set(parsed.map((m) => m.category))).toEqual(new Set(CATEGORIES));
    for (const m of parsed) {
      expect(m.type).not.toBe('local-app');
      expect(['github-release', 'github-repo', 'github-installer', 'download', 'download-list'].includes(m.type)).toBe(true);
      expect(m.license, `${m.id} license`).toBeTruthy();
    }
  });

  it('my-tools catalog: the personal projects, kept apart from the public ones', () => {
    const parsed = load('mine.json').entries.map(assertManifest);
    expect(parsed.map((m) => m.id).sort()).toEqual(['jardin', 'thermal-printer-mcp']);
    expect(parsed.every((m) => m.type === 'github-repo' && m.repo.startsWith('groblox/'))).toBe(true);
    const starter = new Set(load('starter.json').entries.map((e) => (e as { id: string }).id));
    expect(parsed.filter((m) => starter.has(m.id))).toEqual([]);
  });

  it('everything an app runs on is in the starter catalog, for every system the app is for', () => {
    const starter = load('starter.json').entries.map(assertManifest);
    for (const m of [...starter, ...load('mine.json').entries.map(assertManifest)]) {
      for (const [platform, arch] of [['win32', 'x64'], ['darwin', 'arm64'], ['darwin', 'x64']] as const) {
        for (const need of forPlatform(m, platform, arch)?.needs ?? []) {
          const there = starter.find((s) => s.id === need);
          expect(there && forPlatform(there, platform, arch)?.launch?.kind, `${m.id} needs ${need} on ${platform}-${arch}`).toBe('exe');
        }
      }
    }
  });

  it('examples catalog: wraps Ben’s local vibe-coded projects as local-app entries', () => {
    const parsed = load('examples-ben-vibe.json').entries.map(assertManifest);
    expect(parsed.map((m) => m.id).sort()).toEqual(['dji-sightline', 'finance-trackr', 'musicfixer', 'riffle', 'woodland-rts']);
    expect(parsed.every((m) => m.type === 'local-app')).toBe(true);
  });

  it('ripgrep-all wraps rga with portable config/cache paths without overriding HOME, and sibling tools isolate state', () => {
    const byId = new Map(load('starter.json').entries.map(assertManifest).map((m) => [m.id, m]));
    const rga = byId.get('ripgrep-all')!;
    for (const arch of ['arm64', 'x64'] as const) {
      const mac = forPlatform(rga, 'darwin', arch)!;
      expect(mac.launch).toMatchObject({ kind: 'exe', path: 'bin/rga', console: true });
      const wrapper = mac.files?.['bin/rga'];
      expect(wrapper).toContain('#!/bin/sh');
      expect(wrapper).toContain('--rga-config-file=');
      expect(wrapper).toContain('--rga-cache-path=');
      expect(wrapper).toContain('VIBEKEY_DATA_DIR');
      expect(wrapper).toContain('msdos');
      expect(wrapper).toContain('exfat');
      expect(wrapper).not.toMatch(/\bHOME=/);
    }
    expect(forPlatform(rga, 'win32', 'x64')).toBeNull();

    const dngrep = forPlatform(byId.get('dngrep')!, 'win32', 'x64')!;
    expect(dngrep.files).toEqual({ 'dnGrep.Settings.dat': '' });
    expect(dngrep.persist).toContain('dnGrep.Settings.dat');

    expect(byId.get('nodejs')!.env).toMatchObject({
      NPM_CONFIG_CACHE: '{cache}/npm-cache',
      NPM_CONFIG_USERCONFIG: '{cache}/npmrc',
      NPM_CONFIG_UPDATE_NOTIFIER: 'false',
    });
    expect(byId.get('yt-dlp')!.env).toMatchObject({
      XDG_CONFIG_HOME: '{data}/config',
      XDG_CACHE_HOME: '{data}/cache',
    });
    expect(byId.get('mpv')!.env).toMatchObject({
      MPV_HOME: '{data}/config',
    });
  });

  it('mine catalog is disabled by default and opt-in when enabled', () => {
    expect(DEFAULT_CONFIG.catalogs.mine).toBe(false);
    const p = rootPaths(programDir());
    const off = loadCatalog(p, DEFAULT_CONFIG, 'win32', 'x64');
    expect(off.sources.find((s) => s.name === 'mine')?.enabled).toBe(false);
    expect(off.entries.some((e) => e.id === 'thermal-printer-mcp')).toBe(false);

    const on = loadCatalog(p, { ...DEFAULT_CONFIG, catalogs: { ...DEFAULT_CONFIG.catalogs, mine: true } }, 'win32', 'x64');
    expect(on.sources.find((s) => s.name === 'mine')?.enabled).toBe(true);
    expect(on.entries.some((e) => e.id === 'thermal-printer-mcp')).toBe(true);
  });
});
