import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { globMatch, globToRegExp, hasGlob, matchAsset } from '../src/core/glob.js';
import { assertManifest, forPlatform } from '../src/core/manifest.js';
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

  // macOS and newer entries, snapshot 2026-12-13.
  const extra: Record<string, string[]> = {
    ripgrep: ['ripgrep-16.0.0-aarch64-apple-darwin.tar.gz', 'ripgrep-16.0.0-x86_64-apple-darwin.tar.gz'],
    jq: ['jq-macos-amd64', 'jq-macos-arm64', 'jq-osx-amd64'],
    'yt-dlp': ['yt-dlp', 'yt-dlp.tar.gz', 'yt-dlp_macos', 'yt-dlp_macos.zip'],
    ffmpeg: ['ffmpeg-osx-arm64.zip', 'ffmpeg-osx-x64.zip', 'ffmpeg-windows-x64.zip'],
    mpv: ['mpv-v0.42.0-macos-15-arm.zip', 'mpv-v0.42.0-macos-15-arm.zip.asc', 'mpv-v0.42.0-macos-15-intel.zip', 'mpv-v0.42.0-macos-26-arm.zip'],
    localsend: ['LocalSend-1.19.1.dmg', 'LocalSend-CLI-1.19.1-macos-arm-64.tar.gz'],
    fd: ['fd-v10.5.2-aarch64-apple-darwin.tar.gz', 'fd-v10.5.2-x86_64-apple-darwin.tar.gz'],
    bottom: ['bottom_aarch64-apple-darwin.tar.gz', 'bottom_x86_64-apple-darwin.tar.gz'],
    'dosbox-staging': ['dosbox-staging-macOS-v0.83.1.dmg'],
    pixelorama: ['Pixelorama-Mac.dmg'],
    dngrep: ['dnGrep.5.1.15.0.ARM64.zip', 'dnGrep.5.1.15.0.x64.zip', 'dnGREP.5.1.15.x64.msi'],
    'ripgrep-all': ['ripgrep_all-v0.10.10-aarch64-apple-darwin.tar.gz', 'ripgrep_all-v0.10.10-x86_64-apple-darwin.tar.gz'],
    trippy: ['trippy-0.13.0-aarch64-apple-darwin.tar.gz', 'trippy-0.13.0-x86_64-apple-darwin.tar.gz', 'trippy-0.13.0-x86_64-pc-windows-gnu.zip', 'trippy-0.13.0-x86_64-pc-windows-msvc.zip'],
    gping: ['gping-macOS-arm64.tar.gz', 'gping-macOS-x86_64.tar.gz', 'gping-Windows-msvc-x86_64.zip'],
    'angry-ip-scanner': ['ipscan-3.12.2-macArm64.zip', 'ipscan-3.12.2-macX86.zip', 'ipscan-3.12.2-setup.exe', 'ipscan-3.12.2-win.exe'],
    'arduino-ide': ['arduino-ide_2.3.11_macOS_64bit.zip', 'arduino-ide_2.3.11_macOS_arm64.zip', 'arduino-ide_2.3.11_Windows_64bit.zip', 'arduino-ide_2.3.11_Windows_64bit.exe'],
    esptool: ['esptool-v5.7.0-macos-amd64.tar.gz', 'esptool-v5.7.0-macos-arm64.tar.gz', 'esptool-v5.7.0-windows-amd64.zip'],
    'meshcore-open': ['meshcore-open-99.0.5+31-macos.zip', 'meshcore-open-99.0.5+31-web.zip', 'meshcore-open-99.0.5+31-windows-x64.zip'],
    'meshtastic-web': ['build.tar'],
    'llama-cpp': ['cudart-llama-bin-win-cuda-13.5-x64.zip', 'llama-b12977-bin-macos-arm64.tar.gz', 'llama-b12977-bin-macos-x64.tar.gz', 'llama-b12977-bin-win-cpu-x64.zip', 'llama-b12977-bin-win-cuda-13.5-x64.zip', 'llama-b12977-bin-win-vulkan-arm64.zip', 'llama-b12977-bin-win-vulkan-x64.zip', 'llama-b12977-bin-ubuntu-vulkan-x64.tar.gz'],
    imagemagick: ['x64.7z', 'arm64.7z', 'x64.cdx.json', 'macos-arm64.tar.xz', 'macos-arm64.cdx.json', 'linux-x64.tar.xz', 'HDRI-x64.7z', 'HDRI-macos-arm64.tar.xz'].map((x) => `ImageMagick-7.1.2-38-portable-Q16-${x}`).concat('ImageMagick-7.1.2-38-portable-Q8-x64.7z', 'ImageMagick-7.1.2-38-Windows.7z', 'ImageMagick-7.1.2-38.tar.xz'),
    pandoc: ['pandoc-3.14-arm64-macOS.pkg', 'pandoc-3.14-arm64-macOS.zip', 'pandoc-3.14-linux-amd64.tar.gz', 'pandoc-3.14-wasm.zip', 'pandoc-3.14-windows-x86_64.msi', 'pandoc-3.14-windows-x86_64.zip', 'pandoc-3.14-x86_64-macOS.pkg', 'pandoc-3.14-x86_64-macOS.zip'],
    calibre: ['calibre-64bit-9.20.0.msi', 'calibre-arm64-9.20.0.msi', 'calibre-9.20.0.dmg', 'calibre-portable-installer-9.20.0.exe', 'calibre-9.20.0-x86_64.txz', 'calibre-9.20.0-arm64.txz', 'calibre-9.20.0.tar.xz'],
    java: ['OpenJDK25U-jdk_x64_windows_hotspot_25.0.5.1_2.zip', 'OpenJDK25U-jre_x64_windows_hotspot_25.0.5.1_2.zip', 'OpenJDK25U-jre_x64_windows_hotspot_25.0.5.1_2.zip.sha256.txt', 'OpenJDK25U-jre_x64_windows_hotspot_25.0.5.1_2.msi', 'OpenJDK25U-jre_aarch64_mac_hotspot_25.0.5.1_2.tar.gz', 'OpenJDK25U-jre_aarch64_mac_hotspot_25.0.5.1_2.tar.gz.json', 'OpenJDK25U-jre_x64_mac_hotspot_25.0.5.1_2.tar.gz', 'OpenJDK25U-jre_x64_mac_hotspot_25.0.5.1_2.pkg'],
    uv: ['uv-aarch64-apple-darwin.tar.gz', 'uv-aarch64-apple-darwin.tar.gz.sha256', 'uv-x86_64-apple-darwin.tar.gz', 'uv-aarch64-pc-windows-msvc.zip', 'uv-i686-pc-windows-msvc.zip', 'uv-x86_64-pc-windows-msvc.zip', 'uv-x86_64-pc-windows-msvc.zip.sha256'],
  };

  for (const base of entries) {
    for (const [platform, arch] of [['win32', 'x64'], ['darwin', 'arm64'], ['darwin', 'x64']] as const) {
      const m = forPlatform(base, platform, arch);
      if (!m || m.type !== 'github-release') continue;
      it(`${m.id} on ${platform}-${arch}: pattern "${m.asset.pattern}" resolves to exactly one asset`, () => {
        const names = [...new Set([...(real[m.id] ?? []), ...(extra[m.id] ?? [])])];
        const r = matchAsset(names.map(a), m.asset.pattern, m.asset.exclude);
        expect(r.error).toBeUndefined();
        expect(r.matches).toHaveLength(1);
      });
    }
  }
});
