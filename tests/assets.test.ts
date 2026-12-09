import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { globMatch, globToRegExp, hasGlob, matchAsset } from '../src/core/glob.js';
import { assertManifest } from '../src/core/manifest.js';
import { programDir } from '../src/core/paths.js';

const a = (name: string) => ({ name, size: 1, browser_download_url: `https://x/${name}` });

describe('glob', () => {
  it('matches *, ** and ? case-insensitively', () => {
    expect(globMatch('*win*x64*.zip', 'Tool-1.2-WIN-X64-portable.zip')).toBe(true);
    expect(globMatch('*.exe', 'a.exe.sig')).toBe(false);
    expect(globMatch('**/rg.exe', 'rg.exe')).toBe(true);
    expect(globMatch('**/rg.exe', 'a/b/rg.exe')).toBe(true);
    expect(globMatch('*/rg.exe', 'a/b/rg.exe')).toBe(false);
    expect(globMatch('v?.zip', 'v1.zip')).toBe(true);
  });
  it('escapes regex metacharacters', () => {
    expect(globToRegExp('a.b+c(1).zip').test('a.b+c(1).zip')).toBe(true);
    expect(globToRegExp('a.b.zip').test('aXb.zip')).toBe(false);
  });
  it('detects glob syntax', () => {
    expect(hasGlob('bin/x.exe')).toBe(false);
    expect(hasGlob('**/x.exe')).toBe(true);
  });
});

describe('matchAsset', () => {
  const assets = ['t-1.0-linux.tar.gz', 't-1.0-win-x64.zip', 't-1.0-win-x64.zip.sha256', 't-1.0-win-arm64.zip', 't-1.0-win-x64-debug.zip'].map(a);

  it('picks the single match', () => {
    expect(matchAsset(assets, 't-*-win-x64.zip').asset?.name).toBe('t-1.0-win-x64.zip');
  });
  it('honours excludes', () => {
    expect(matchAsset(assets, 't-*-win-*.zip', ['*arm64*', '*debug*']).asset?.name).toBe('t-1.0-win-x64.zip');
  });
  it('reports ambiguity instead of guessing', () => {
    const r = matchAsset(assets, 't-*-win-*.zip');
    expect(r.asset).toBeUndefined();
    expect(r.error).toMatch(/ambiguous/);
    expect(r.matches).toHaveLength(3);
  });
  it('reports a clear no-match error', () => {
    expect(matchAsset(assets, 'nothing-*.zip').error).toMatch(/no release asset matches/);
  });
});

describe('starter catalog asset patterns vs. real release asset names (snapshot of GitHub API, 2026-12-09)', () => {
  const real: Record<string, string[]> = {
    ripgrep: ['ripgrep-16.0.0-aarch64-pc-windows-msvc.zip', 'ripgrep-16.0.0-aarch64-pc-windows-msvc.zip.sha256', 'ripgrep-16.0.0-i686-pc-windows-msvc.zip', 'ripgrep-16.0.0-x86_64-pc-windows-gnu.zip', 'ripgrep-16.0.0-x86_64-pc-windows-msvc.zip', 'ripgrep-16.0.0-x86_64-pc-windows-msvc.zip.sha256', 'ripgrep-16.0.0-x86_64-apple-darwin.tar.gz'],
    jq: ['jq-1.8.2.zip', 'jq-win64.exe', 'jq-windows-amd64.exe', 'jq-windows-arm64.exe', 'jq-windows-i386.exe'],
    'yt-dlp': ['yt-dlp.exe', 'yt-dlp_arm64.exe', 'yt-dlp_win.zip', 'yt-dlp_win_arm64.zip', 'yt-dlp_x86.exe', 'yt-dlp_linux.zip'],
    ffmpeg: ['ffmpeg-9.1-essentials_build.zip', 'ffmpeg-9.1-full_build-shared.zip', 'ffmpeg-9.1-full_build.zip'],
    mpv: ['mpv-v0.42.0-x86_64-pc-windows-msvc.zip', 'mpv-v0.42.0-x86_64-pc-windows-msvc-pdb.zip', 'mpv-v0.42.0-aarch64-pc-windows-msvc.zip', 'mpv-v0.42.0-x86_64-w64-mingw32-full.zip', 'mpv-v0.42.0-i686-w64-mingw32.zip', 'libmpv-v0.42.0-x86_64-w64-mingw32-gpl.zip'],
    localsend: ['LocalSend-1.19.0-windows-arm-64.zip', 'LocalSend-1.19.0-windows-x86-64.exe', 'LocalSend-1.19.0-windows-x86-64.zip', 'LocalSend-CLI-1.19.0-windows-x86-64.exe'],
    'flow-launcher': ['Flow-Launcher-Portable.zip', 'Flow-Launcher-Setup.exe'],
    fd: ['fd-v10.5.2-aarch64-pc-windows-msvc.zip', 'fd-v10.5.2-i686-pc-windows-msvc.zip', 'fd-v10.5.2-x86_64-pc-windows-gnu.zip', 'fd-v10.5.2-x86_64-pc-windows-msvc.zip'],
    bottom: ['bottom_aarch64-pc-windows-msvc.zip', 'bottom_i686-pc-windows-msvc.zip', 'bottom_x86_64-pc-windows-gnu.zip', 'bottom_x86_64-pc-windows-msvc.zip', 'choco.zip'],
    'dosbox-staging': ['dosbox-staging-windows-x64-v0.83.1-setup.exe', 'dosbox-staging-windows-x64-v0.83.1.zip'],
    pixelorama: ['Pixelorama-Windows-32bit.zip', 'Pixelorama-Windows-64bit.zip', 'Pixelorama_v1.2.4_setup.exe'],
  };
  const entries = (JSON.parse(fs.readFileSync(path.join(programDir(), 'Catalog', 'starter.json'), 'utf8')) as { entries: unknown[] }).entries.map(assertManifest);

  for (const m of entries) {
    if (m.type !== 'github-release') continue;
    it(`${m.id}: pattern "${m.asset.pattern}" resolves to exactly one asset`, () => {
      const r = matchAsset((real[m.id] ?? []).map(a), m.asset.pattern, m.asset.exclude);
      expect(r.error).toBeUndefined();
      expect(r.matches).toHaveLength(1);
    });
  }
});
