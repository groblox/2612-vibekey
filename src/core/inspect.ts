import { matchAsset } from './glob.js';
import { GithubError, parseRepoInput, type GhAsset, type GhRelease, type GhRepo, type GithubClient } from './github.js';
import { validateManifest, type Category, type LaunchSpec, type PackageManifest } from './manifest.js';

export type DetectionKind = 'github-release' | 'static-web' | 'node' | 'python' | 'phone-app' | 'generic';

export interface InspectResult {
  repo: { fullName: string; description: string | null; license: string | null; stars?: number; defaultBranch: string; archived: boolean; url: string; latestRelease: string | null };
  detection: { kind: DetectionKind; reason: string; candidates: string[] };
  manifest: PackageManifest;
  warnings: string[];
}

const NOT_WINDOWS = /(linux|darwin|macos|osx|android|\bios\b|freebsd|musl|appimage|\.deb|\.rpm|\.apk|\.dmg|\.pkg)/i;
const NOT_PORTABLE = /(setup|installer|install|uninstall|\.msi|\.msix|\.appx|-pdb|\.pdb|symbols|debug|source|src\.|sbom|\.blockmap)/i;
const NOT_X64 = /(arm64|aarch64|\barm\b|i686|i386|ia32|win32|x86(?!_64)|32-?bit)/i;

/** Rank release assets by how much they look like a 64-bit Windows portable build. null = not a candidate. */
export function scoreAsset(name: string): number | null {
  const n = name.toLowerCase();
  if (!/\.(zip|exe)$/.test(n)) return null;
  if (NOT_WINDOWS.test(n) || NOT_PORTABLE.test(n)) return null;
  const windowsy = /(win|windows|msvc|mingw)/.test(n) || n.endsWith('.exe');
  if (!windowsy) return null;
  let s = 0;
  if (n.includes('portable')) s += 50;
  if (/(x64|x86_64|x86-64|amd64|win64|64-?bit)/.test(n)) s += 20;
  if (NOT_X64.test(n)) s -= 40;
  if (n.endsWith('.zip')) s += 10;
  if (n.includes('msvc')) s += 3;
  return s;
}

const MAC_NAME = /(darwin|macos|mac-os|osx|apple|(^|[-_.])mac([-_.]|$)|\.dmg$)/;
const MAC_ARM = /(arm64|aarch64|apple[-_]?silicon|[-_.]arm([-_.]|$))/;
const MAC_INTEL = /(x86[-_]64|x86[-_]?32|x64|amd64|intel|64bit|x86)/;

/** Rank release assets as macOS downloads for one CPU. null = not a candidate. */
export function scoreMacAsset(name: string, arch: 'arm64' | 'x64'): number | null {
  const n = name.toLowerCase();
  if (!MAC_NAME.test(n)) return null;
  if (/(sha256|sha512|checksum|\.sig$|\.asc$|\.pkg$|-pdb|symbols|debug|source|sbom|blockmap|(^|[-_.])ios([-_.]|$))/.test(n)) return null;
  const archive = /\.(tar\.gz|tgz|zip)$/.test(n);
  const dmg = n.endsWith('.dmg');
  // No extension at all means a bare binary, e.g. `jq-macos-arm64`.
  if (!archive && !dmg && /\.[a-z][a-z0-9]{0,8}$/.test(n)) return null;
  const arm = MAC_ARM.test(n);
  const intel = !arm && MAC_INTEL.test(n);
  // Rosetta runs Intel builds on Apple Silicon, never the reverse.
  if (arch === 'x64' && arm) return null;
  let s = arch === 'arm64' ? (arm ? 30 : intel ? -20 : 0) : intel ? 30 : 0;
  if (n.includes('universal')) s += 25;
  return s + (archive ? 10 : dmg ? 5 : 8);
}

/** The asset + launch halves of a manifest for one macOS download. */
function macVariant(asset: string, tag: string, short: string, isCli: boolean, release: GhRelease) {
  const lower = asset.toLowerCase();
  const raw = !/\.(tar\.gz|tgz|zip|dmg)$/.test(lower);
  let pattern = toPattern(asset, tag);
  if (matchAsset(release.assets, pattern).asset?.name !== asset) pattern = asset;
  const bundle = lower.endsWith('.dmg') || lower.includes('.app.') || !isCli;
  const launch: LaunchSpec = raw
    ? { kind: 'exe', path: short, ...(isCli ? { args: ['--help'], console: true } : {}) }
    : bundle
      ? { kind: 'exe', path: '**/*.app' }
      : { kind: 'exe', path: `**/${short}`, args: ['--help'], console: true };
  return { asset: { pattern, ...(raw ? { saveAs: short } : {}) }, launch };
}

function toPattern(name: string, tag: string): string {
  const noV = tag.replace(/^v/i, '');
  let p = name;
  for (const v of [tag, noV]) if (v) p = p.split(v).join('*');
  if (p === name) p = p.replace(/\d+\.\d+(?:\.\d+)*/g, '*');
  return p.replace(/\*{2,}/g, '*');
}

function slug(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 63) || 'app';
}

export function guessCategory(text: string): Category {
  const t = text.toLowerCase();
  const rules: [Category, RegExp][] = [
    ['Maps & 3D', /\b(maps?|gis|gps|gpx|drone|geo\w*|3d|three\.?js|cesium|lidar|mapping|terrain|webgl)\b/],
    ['Audio & Media', /\b(audio|music|video|media|ffmpeg|podcast|image|photo|player|recording|subtitle|stream\w*|youtube)\b/],
    ['Creative & Retro', /\b(game|retro|pixel|emulator|sprite|synth|drawing|paint|art|dos|chiptune|creative|animation)\b/],
    ['Productivity', /\b(notes?|todo|task|finance|budget|calendar|productivity|markdown|journal|launcher|screenshot|transfer|clipboard)\b/],
    ['System & Files', /\b(files?|disk|system|monitor|backup|filesystem|process|find|sync|archive|search|terminal)\b/],
  ];
  for (const [cat, re] of rules) if (re.test(t)) return cat;
  return 'AI & Dev';
}

function cleanDescription(d: string | null, fallback: string): string {
  const s = (d ?? '').replace(/:[a-z0-9_+-]+:/gi, '').replace(/\s+/g, ' ').trim();
  return (s || fallback).slice(0, 300);
}

/** uv fetches Python and a project's packages. They go to a fixed place: the program's own folder is moved once it is ready. */
const PYTHON = { needs: ['uv'], env: { UV_PROJECT_ENVIRONMENT: '{cache}/venv' } };

async function detectRepoKind(gh: GithubClient, repo: string): Promise<{ kind: DetectionKind; reason: string; launch: LaunchSpec; setup?: { command: string; args?: string[] }[]; extra?: Pick<PackageManifest, 'needs' | 'env'>; notes: string[] }> {
  const notes: string[] = [];
  const entries = await gh.listContents(repo, '');
  const names = new Set(entries.filter((e) => e.type === 'file').map((e) => e.name));
  if (names.has('package.json')) {
    let pkg: { scripts?: Record<string, string>; main?: string; devDependencies?: Record<string, string>; dependencies?: Record<string, string> } = {};
    try {
      pkg = JSON.parse((await gh.getFileText(repo, 'package.json')) ?? '{}') as typeof pkg;
    } catch {
      notes.push('package.json could not be parsed');
    }
    const scripts = pkg.scripts ?? {};
    const isVite = !!(pkg.devDependencies?.vite ?? pkg.dependencies?.vite);
    let launch: LaunchSpec | undefined;
    if (scripts.start) launch = { kind: 'command', command: 'npm', args: ['start'] };
    else if (scripts.dev) launch = { kind: 'command', command: 'npm', args: ['run', 'dev'], ...(isVite ? { openUrl: 'http://localhost:5173' } : {}) };
    else if (pkg.main && /^[\w./-]+$/.test(pkg.main) && !pkg.main.includes('..')) launch = { kind: 'command', command: 'node', args: [pkg.main] };
    if (!launch) {
      notes.push('package.json has no start/dev script — set launch manually');
      launch = { kind: 'command', command: 'npm', args: ['start'] };
    }
    return { kind: 'node', reason: 'package.json found (Node.js app)', launch, setup: [{ command: 'npm', args: ['install'] }], extra: { needs: ['nodejs'] }, notes };
  }
  if (names.has('pyproject.toml') || names.has('requirements.txt') || names.has('main.py') || names.has('app.py')) {
    if (names.has('pyproject.toml')) {
      const toml = (await gh.getFileText(repo, 'pyproject.toml')) ?? '';
      const m = /\[project\.scripts\]\s*\n\s*([A-Za-z0-9_.-]+)\s*=/.exec(toml);
      if (m) return { kind: 'python', reason: `pyproject.toml defines script "${m[1]}"`, launch: { kind: 'command', command: 'uv', args: ['run', m[1]!] }, setup: [{ command: 'uv', args: ['sync'] }], extra: PYTHON, notes };
    }
    const entry = names.has('main.py') ? 'main.py' : names.has('app.py') ? 'app.py' : null;
    if (entry) {
      const run = ['run', ...(names.has('requirements.txt') ? ['--with-requirements', 'requirements.txt'] : [])];
      // Reporting a version already fetches Python and the listed packages, so the first launch needs no internet.
      const setup = [{ command: 'uv', args: [...run, 'python', '--version'] }];
      return { kind: 'python', reason: `${entry} found (Python app)`, launch: { kind: 'command', command: 'uv', args: [...run, entry] }, setup, extra: PYTHON, notes };
    }
    notes.push('Python project without a recognised entry point — set launch manually');
    return { kind: 'python', reason: 'Python project metadata found', launch: { kind: 'command', command: 'uv', args: ['run', 'python', '-m', slug(repo.split('/')[1]!).replace(/-/g, '_')] }, extra: PYTHON, notes };
  }
  if (names.has('index.html')) {
    return { kind: 'static-web', reason: 'index.html at repo root (static web app)', launch: { kind: 'static', path: 'index.html' }, notes };
  }
  const folders = new Set(entries.filter((e) => e.type === 'dir').map((e) => e.name.toLowerCase()));
  if (['android', 'ios', 'iphone'].some((d) => folders.has(d))) {
    notes.push('It holds nothing that runs on a computer, so there is nothing to install. Saving it only adds a link to its page.');
    return { kind: 'phone-app', reason: 'the source code of a phone app', launch: { kind: 'url', url: `https://github.com/${repo}` }, notes };
  }
  notes.push('No runnable entry point detected — the launch action opens the repository page');
  return { kind: 'generic', reason: 'no release assets or recognised app layout', launch: { kind: 'url', url: `https://github.com/${repo}` }, notes };
}

/**
 * Inspect any GitHub repo and generate a ready-to-save manifest.
 * Uses portable Windows and macOS release assets when there are any; otherwise treats it as a vibe-coded web/Node/Python repo.
 */
export async function inspectGithub(gh: GithubClient, input: string): Promise<InspectResult> {
  const parsed = parseRepoInput(input);
  if (!parsed) throw new Error('Enter a GitHub repo as owner/repo or a github.com URL');
  const repoName = parsed.repo;
  let repo: GhRepo;
  try {
    repo = await gh.getRepo(repoName);
  } catch (e) {
    if (e instanceof GithubError && e.status === 404) throw new Error(`GitHub repo ${repoName} was not found (or is private)`);
    throw e;
  }
  const warnings: string[] = [];
  if (repo.archived) warnings.push('This repository is archived — it will not receive updates.');
  if (!repo.license) warnings.push('No license detected on the repository.');
  const release: GhRelease | null = await gh.getLatestRelease(repoName);
  const short = repo.full_name.split('/')[1]!;
  const id = slug(short);
  const text = `${repo.description ?? ''} ${(repo.topics ?? []).join(' ')} ${short}`;
  const common = {
    id,
    name: short,
    description: cleanDescription(repo.description, `${repo.full_name} on GitHub`),
    category: guessCategory(text),
    homepage: repo.html_url,
    ...(repo.license?.spdx_id && repo.license.spdx_id !== 'NOASSERTION' ? { license: repo.license.spdx_id } : {}),
    tags: (repo.topics ?? []).slice(0, 8),
  };
  const isCli = /\b(cli|command-line|command line|terminal|tui)\b/i.test(text);

  let manifest: PackageManifest | undefined;
  let detection: InspectResult['detection'] | undefined;

  if (release) {
    const ranked = release.assets
      .map((a: GhAsset) => ({ a, s: scoreAsset(a.name) }))
      .filter((x): x is { a: GhAsset; s: number } => x.s !== null)
      .sort((x, y) => y.s - x.s || x.a.name.length - y.a.name.length);
    const best = ranked[0] && ranked[0].s > -30 ? ranked[0] : undefined;
    let win: { asset: { pattern: string; saveAs?: string }; launch: LaunchSpec } | undefined;
    if (best) {
      let pattern = toPattern(best.a.name, release.tag_name);
      if (matchAsset(release.assets, pattern).asset?.name !== best.a.name) pattern = best.a.name;
      const isExe = /\.exe$/i.test(best.a.name);
      const exeName = `${short}.exe`;
      win = {
        asset: { pattern, ...(isExe ? { saveAs: exeName } : {}) },
        launch: isExe ? { kind: 'exe', path: exeName, ...(isCli ? { args: ['--help'], console: true } : {}) } : { kind: 'exe', path: `**/${short}*.exe` },
      };
      if (!isExe) warnings.push(`Launch path "**/${short}*.exe" is a guess — check the executable name inside the archive.`);
      if (ranked.length > 1) warnings.push(`Also available: ${ranked.slice(1, 4).map((r) => r.a.name).join(', ')}`);
    }

    const macBest = (arch: 'arm64' | 'x64') =>
      release.assets
        .map((a: GhAsset) => ({ a, s: scoreMacAsset(a.name, arch) }))
        .filter((x): x is { a: GhAsset; s: number } => x.s !== null)
        .sort((x, y) => y.s - x.s || x.a.name.length - y.a.name.length)[0]?.a.name;
    const arm = macBest('arm64');
    const intel = macBest('x64');
    const macArm = arm ? macVariant(arm, release.tag_name, short, isCli, release) : undefined;
    const macIntel = intel ? macVariant(intel, release.tag_name, short, isCli, release) : undefined;

    const base = win ?? macArm ?? macIntel;
    if (base) {
      const platforms = {
        ...(win ? { win32: {} } : {}),
        ...(macArm ? { 'darwin-arm64': base === macArm ? {} : macArm } : {}),
        ...(macIntel ? { 'darwin-x64': base === macIntel ? {} : macIntel } : {}),
      };
      manifest = { ...common, type: 'github-release', repo: repo.full_name, ...base, platforms };
      if (macArm || macIntel) warnings.push(`macOS download: ${[...new Set([arm, intel].filter(Boolean))].join(', ')} — check its launch path too.`);
      else warnings.push('No macOS download found, so this will only be offered on Windows.');
      detection = {
        kind: 'github-release',
        reason: best ? `Windows portable asset "${best.a.name}" in release ${release.tag_name}` : `macOS asset "${arm ?? intel}" in release ${release.tag_name}`,
        candidates: best ? ranked.map((r) => r.a.name) : [...new Set([arm, intel].filter((x): x is string => !!x))],
      };
    }
  }

  if (!manifest) {
    const k = await detectRepoKind(gh, repo.full_name);
    manifest = {
      ...common,
      type: 'github-repo',
      repo: repo.full_name,
      track: release ? 'release' : 'branch',
      method: 'auto',
      ...(k.setup ? { setup: k.setup } : {}),
      launch: k.launch,
      ...k.extra,
    };
    warnings.push(...k.notes);
    if (k.setup) warnings.push(`Install runs: ${k.setup.map((s) => [s.command, ...(s.args ?? [])].join(' ')).join(' && ')} — review before installing.`);
    detection = { kind: k.kind, reason: k.reason, candidates: [] };
  }

  const v = validateManifest(manifest);
  if (!v.ok || !v.manifest) throw new Error(`Generated manifest is invalid: ${v.errors.join('; ')}`);
  return {
    repo: {
      fullName: repo.full_name,
      description: repo.description,
      license: repo.license?.spdx_id ?? null,
      ...(repo.stargazers_count !== undefined ? { stars: repo.stargazers_count } : {}),
      defaultBranch: repo.default_branch,
      archived: repo.archived,
      url: repo.html_url,
      latestRelease: release?.tag_name ?? null,
    },
    detection: detection!,
    manifest: v.manifest,
    warnings,
  };
}
