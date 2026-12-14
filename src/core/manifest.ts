import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { assertRelativeSafe, PathSecurityError } from './paths.js';

export const CATEGORIES = [
  'AI & Dev',
  'Audio & Media',
  'Maps & 3D',
  'Productivity',
  'System & Files',
  'Creative & Retro',
  'Network',
  'Radio & Hardware',
] as const;
export type Category = (typeof CATEGORIES)[number];

export type LaunchSpec =
  /** `workdir: 'data'` starts it in Data/<id>; an argument such as `*.zim` then lists the matching files there. */
  | { kind: 'exe'; path: string; args?: string[]; openUrl?: string; console?: boolean; workdir?: 'data' }
  | { kind: 'command'; command: string; args?: string[]; openUrl?: string; console?: boolean }
  /** `isolated` serves the app on its own localhost port, so it keeps browser storage and USB/Bluetooth access. */
  | { kind: 'static'; path: string; isolated?: boolean }
  | { kind: 'url'; url: string }
  /** A page of the launcher itself that drives the program at `path`. */
  | { kind: 'view'; view: ViewName; path: string };

const VIEWS = ['picture', 'voice'] as const;
/** Pages of the launcher that a package can be behind. */
export type ViewName = (typeof VIEWS)[number];

/** File name -> what it must be. */
export type ModelFiles = Record<string, { size: number; sha256: string }>;

/** A large data file or archive of them that the tool needs, kept in `Data/<id>/models/<folder>/`. */
export interface ModelSpec {
  name: string;
  folder: string;
  url: string;
  size: number;
  sha256: string;
  /** The files to keep, as they are once unpacked. */
  files: ModelFiles;
  /** Other versions that are used if one is already on the computer. They are never downloaded. */
  alternatives?: { name: string; files: ModelFiles }[];
}

interface BaseManifest {
  id: string;
  name: string;
  description: string;
  category: Category;
  homepage?: string;
  license?: string;
  tags?: string[];
  /** Relative paths inside the app folder that must survive updates (copied old -> new). */
  persist?: string[];
  /** Extra variables for setup and launch; `{app}`, `{data}`, `{cache}`, `{root}` (and `{home}` for installers) are expanded. */
  env?: Record<string, string>;
  launch?: LaunchSpec;
  /** What this tool still needs (downloads, sign-ins, data) before it works with no internet. */
  offlineNote?: string;
  /**
   * Ids of other packages this one runs on (Java, Node.js). They are installed first, stay installed packages of
   * their own, and for setup and launch their programs are on PATH and their `env` applies.
   */
  needs?: string[];
  /** Small text files to add to a downloaded program, such as a script that adapts it. `#!` makes one executable. */
  files?: Record<string, string>;
  /** Installed along with the program: copied from this computer when it already has them, else downloaded. */
  models?: ModelSpec[];
  /**
   * Per-OS overrides of the fields above. When present it is authoritative: the package is only offered
   * on the platforms listed (an empty object means "the fields above work here as they are").
   */
  platforms?: Partial<Record<PlatformKey, PlatformVariant>>;
}

export const PLATFORM_KEYS = ['win32', 'darwin', 'darwin-arm64', 'darwin-x64'] as const;
export type PlatformKey = (typeof PLATFORM_KEYS)[number];
const VARIANT_FIELDS = ['repo', 'asset', 'launch', 'persist', 'setup', 'sha256', 'stripTopLevel', 'gunzip', 'offlineNote', 'script', 'env', 'runtime', 'venv', 'url', 'version', 'needs', 'files'] as const;
export type PlatformVariant = Partial<Record<(typeof VARIANT_FIELDS)[number], unknown>>;

export interface GithubReleaseManifest extends BaseManifest {
  type: 'github-release';
  repo: string;
  /** `buildTagAsset` names a text asset of the release holding the tag of the build whose assets to use. */
  asset: { pattern: string; exclude?: string[]; saveAs?: string; buildTagAsset?: string };
  prerelease?: boolean;
  sha256?: string;
  stripTopLevel?: boolean;
  /** Decompress `*.gz` files after unpacking (web bundles built to be served pre-compressed). */
  gunzip?: boolean;
}

export interface SetupStep {
  command: string;
  args?: string[];
}

export interface GithubRepoManifest extends BaseManifest {
  type: 'github-repo';
  repo: string;
  track?: 'release' | 'branch';
  ref?: string;
  method?: 'auto' | 'git' | 'zipball';
  setup?: SetupStep[];
}

/**
 * A vendor's own install script, run contained: its profile, temp and cache folders and everything it
 * installs live in `Data/<id>/home*`, which persists across updates. `launch` is relative to that home.
 */
export interface GithubInstallerManifest extends BaseManifest {
  type: 'github-installer';
  repo: string;
  /** Path of the install script in the repository, fetched at the latest release tag. */
  script: string;
  /** Folders under the home that only hold reinstallable software; uninstall deletes these and keeps the rest. */
  runtime?: string[];
  /** Python venv under the home, re-pointed after the portable folder moves. */
  venv?: string;
}

/** A build published outside GitHub. Version and checksum are pinned here; a new version means editing the manifest. */
export interface DownloadManifest extends BaseManifest {
  type: 'download';
  url: string;
  version: string;
  sha256: string;
  stripTopLevel?: boolean;
  saveAs?: string;
}

/**
 * A project outside GitHub that publishes a `sha256sum` list beside its downloads, always at the same address.
 * The newest version is whatever the list names, so this one updates by itself.
 */
export interface DownloadListManifest extends BaseManifest {
  type: 'download-list';
  list: string;
  /** Name of the file to fetch from the list's folder; the one `*` stands for the version. */
  asset: { pattern: string };
  stripTopLevel?: boolean;
}

export interface LocalAppManifest extends BaseManifest {
  type: 'local-app';
  source: { path: string } | { url: string };
  mode?: 'reference' | 'copy';
}

export type PackageManifest = GithubReleaseManifest | GithubRepoManifest | GithubInstallerManifest | DownloadManifest | DownloadListManifest | LocalAppManifest;

export interface ValidationResult {
  ok: boolean;
  errors: string[];
  manifest?: PackageManifest;
}

const ID_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
const REPO_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/;
// Arguments end up in a cmd.exe command line on Windows; forbid characters that cmd expands inside quotes.
const UNSAFE_ARG = /["%\r\n\0`]/;
const BARE_COMMAND = /^[A-Za-z0-9._+-]+$/;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

export function isHttpUrl(v: unknown, httpsOnly = false): boolean {
  if (typeof v !== 'string') return false;
  try {
    const u = new URL(v);
    return httpsOnly ? u.protocol === 'https:' : u.protocol === 'https:' || u.protocol === 'http:';
  } catch {
    return false;
  }
}

/**
 * Fill `{app}`, `{data}`, `{cache}`, `{root}` or `{home}`, turning what follows (`{data}/a/b`) into a native path.
 * `{dataUrl}` gives the same place as a `file:` address, which is how some programs want it.
 */
export function expandPlaceholders(value: string, vars: Record<string, string>): string {
  return value.replace(/\{(app|data|cache|root|home)(Url)?\}((?:\/[^\s{}"';]*)?)/g, (whole, name: string, url: string | undefined, rest: string) => {
    if (!vars[name]) return whole;
    const native = path.join(vars[name]!, rest);
    return url ? pathToFileURL(native).href : native;
  });
}

/** File name a download URL ends in; it decides how the file is unpacked. */
export function urlFileName(url: string): string {
  return decodeURIComponent(new URL(url).pathname.split('/').pop() ?? '');
}

function isLocalhostUrl(v: string): boolean {
  try {
    const u = new URL(v);
    return (u.protocol === 'http:' || u.protocol === 'https:') && ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname);
  } catch {
    return false;
  }
}

function strArray(v: unknown, label: string, errors: string[], max = 64): string[] | undefined {
  if (v === undefined) return undefined;
  if (!Array.isArray(v) || v.length > max || v.some((x) => typeof x !== 'string')) {
    errors.push(`${label}: must be an array of strings`);
    return undefined;
  }
  return v as string[];
}

function checkArgs(args: string[] | undefined, label: string, errors: string[]): void {
  for (const a of args ?? []) if (UNSAFE_ARG.test(a)) errors.push(`${label}: argument contains unsafe character (" % newline backtick)`);
}

function localUrl(v: unknown, errors: string[]): string | undefined {
  if (v === undefined) return undefined;
  if (typeof v === 'string' && isLocalhostUrl(v)) return v;
  errors.push('launch.openUrl: must be a localhost http(s) URL');
  return undefined;
}

/** Variables a manifest may not set: they decide where a contained tool reads, writes and finds programs. */
const RESERVED_ENV = /^(PATH|PATHEXT|COMSPEC|SYSTEMROOT|WINDIR|HOME|HOMEDRIVE|HOMEPATH|USERPROFILE|APPDATA|LOCALAPPDATA|TEMP|TMP|TMPDIR|NODE_OPTIONS|VIBEKEY_.*|LD_.*|DYLD_.*)$/i;

function validateEnv(v: unknown, errors: string[]): Record<string, string> | undefined {
  if (v === undefined) return undefined;
  if (!isObj(v) || Object.keys(v).length > 32) {
    errors.push('env: must be an object of at most 32 variables');
    return undefined;
  }
  for (const [key, value] of Object.entries(v)) {
    if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(key) || RESERVED_ENV.test(key)) errors.push(`env.${key}: not a variable a manifest may set`);
    else if (typeof value !== 'string' || /[\r\n\0]/.test(value)) errors.push(`env.${key}: must be a single-line string`);
  }
  return v as Record<string, string>;
}

function validateFiles(v: unknown, errors: string[]): Record<string, string> | undefined {
  if (v === undefined) return undefined;
  if (!isObj(v) || Object.keys(v).length > 8) {
    errors.push('files: must be an object of at most 8 files');
    return undefined;
  }
  const out: Record<string, string> = {};
  for (const [name, text] of Object.entries(v)) {
    if (typeof text !== 'string' || text.length > 4000) errors.push(`files.${name}: must be text of at most 4000 chars`);
    else out[safeRelative(name, 'files', errors)] = text;
  }
  return out;
}

function safeRelative(value: unknown, label: string, errors: string[]): string {
  try {
    return assertRelativeSafe(value, label);
  } catch (e) {
    errors.push((e as Error).message);
    return '';
  }
}

function validateModels(v: unknown, errors: string[]): ModelSpec[] | undefined {
  if (v === undefined) return undefined;
  if (!Array.isArray(v) || v.length > 8) {
    errors.push('models: must be an array of at most 8');
    return undefined;
  }
  const plainName = (n: unknown): boolean => typeof n === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(n) && !n.endsWith('.');
  const isSha = (s: unknown): boolean => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s);
  const isSize = (n: unknown): boolean => Number.isSafeInteger(n) && (n as number) > 0;
  const isName = (n: unknown): boolean => typeof n === 'string' && n.trim().length > 0 && n.length <= 80;
  const filesOk = (f: unknown): f is ModelFiles => isObj(f) && Object.keys(f).length > 0 && Object.keys(f).length <= 32 && Object.entries(f).every(([name, x]) => plainName(name) && isObj(x) && isSize(x.size) && isSha(x.sha256));
  for (const [i, m] of v.entries()) {
    const at = `models[${i}]`;
    if (!isObj(m)) {
      errors.push(`${at}: must be an object`);
      continue;
    }
    if (!isName(m.name)) errors.push(`${at}.name: required, at most 80 chars`);
    if (!plainName(m.folder)) errors.push(`${at}.folder: must be a plain folder name`);
    if (typeof m.url !== 'string' || !(isHttpUrl(m.url, true) || isLocalhostUrl(m.url))) errors.push(`${at}.url: must be an https URL`);
    else if (!plainName(urlFileName(m.url))) errors.push(`${at}.url: must end in a plain file name`);
    if (!isSize(m.size)) errors.push(`${at}.size: required, in bytes`);
    if (!isSha(m.sha256)) errors.push(`${at}.sha256: required (64 lowercase hex chars)`);
    if (!filesOk(m.files)) errors.push(`${at}.files: must map plain file names to {size, sha256}`);
    const alternatives = m.alternatives ?? [];
    if (!Array.isArray(alternatives) || alternatives.length > 8) errors.push(`${at}.alternatives: must be an array of at most 8`);
    else if (isObj(m.files)) {
      const names = Object.keys(m.files).sort().join();
      for (const a of alternatives) if (!isObj(a) || !isName(a.name) || !filesOk(a.files) || Object.keys(a.files).sort().join() !== names) errors.push(`${at}.alternatives: each needs a name and the same file names as the model`);
    }
  }
  return v as ModelSpec[];
}

function validateLaunch(v: unknown, errors: string[]): LaunchSpec | undefined {
  if (v === undefined) return undefined;
  if (!isObj(v)) {
    errors.push('launch: must be an object');
    return undefined;
  }
  const kind = v.kind;
  const args = strArray(v.args, 'launch.args', errors);
  checkArgs(args, 'launch.args', errors);
  const relCheck = (val: unknown, label: string): string | undefined => {
    try {
      return assertRelativeSafe(val, label);
    } catch (e) {
      errors.push(e instanceof PathSecurityError ? e.message : `${label}: invalid`);
      return undefined;
    }
  };
  switch (kind) {
    case 'exe': {
      const p = relCheck(v.path, 'launch.path');
      if (!p) return undefined;
      if (v.console !== undefined && typeof v.console !== 'boolean') errors.push('launch.console: must be boolean');
      const openUrl = localUrl(v.openUrl, errors);
      if (v.workdir !== undefined && v.workdir !== 'data') errors.push('launch.workdir: must be "data"');
      return { kind: 'exe', path: p, ...(args ? { args } : {}), ...(openUrl ? { openUrl } : {}), ...(v.console === true ? { console: true } : {}), ...(v.workdir === 'data' ? { workdir: 'data' as const } : {}) };
    }
    case 'command': {
      if (typeof v.command !== 'string' || !BARE_COMMAND.test(v.command)) {
        errors.push('launch.command: must be a bare command name (no paths, spaces or shell characters)');
        return undefined;
      }
      const openUrl = localUrl(v.openUrl, errors);
      if (v.console !== undefined && typeof v.console !== 'boolean') errors.push('launch.console: must be boolean');
      return { kind: 'command', command: v.command, ...(args ? { args } : {}), ...(openUrl ? { openUrl } : {}), ...(v.console === true ? { console: true } : {}) };
    }
    case 'static': {
      const p = relCheck(v.path, 'launch.path');
      if (v.isolated !== undefined && typeof v.isolated !== 'boolean') errors.push('launch.isolated: must be boolean');
      return p ? { kind: 'static', path: p, ...(v.isolated === true ? { isolated: true } : {}) } : undefined;
    }
    case 'url': {
      if (!isHttpUrl(v.url)) {
        errors.push('launch.url: must be an http(s) URL');
        return undefined;
      }
      return { kind: 'url', url: v.url as string };
    }
    case 'view': {
      const p = relCheck(v.path, 'launch.path');
      if (!(VIEWS as readonly unknown[]).includes(v.view)) errors.push(`launch.view: must be one of ${VIEWS.join(' | ')}`);
      return p ? { kind: 'view', view: v.view as ViewName, path: p } : undefined;
    }
    default:
      errors.push('launch.kind: must be one of exe | command | static | url | view');
      return undefined;
  }
}

function validatePlatforms(input: Record<string, unknown>, errors: string[]): PackageManifest['platforms'] {
  const raw = input.platforms;
  if (raw === undefined) return undefined;
  if (!isObj(raw) || Object.keys(raw).length === 0) {
    errors.push('platforms: must be a non-empty object');
    return undefined;
  }
  const { platforms: _platforms, ...base } = input;
  for (const [key, variant] of Object.entries(raw)) {
    if (!(PLATFORM_KEYS as readonly string[]).includes(key)) errors.push(`platforms.${key}: unknown platform (use ${PLATFORM_KEYS.join(' | ')})`);
    else if (!isObj(variant)) errors.push(`platforms.${key}: must be an object`);
    else {
      const extra = Object.keys(variant).filter((k) => !(VARIANT_FIELDS as readonly string[]).includes(k));
      if (extra.length) errors.push(`platforms.${key}: cannot override ${extra.join(', ')}`);
      // Each variant must be a valid manifest in its own right once merged.
      for (const e of validateManifest({ ...base, ...variant }).errors) errors.push(`platforms.${key}: ${e}`);
    }
  }
  return raw as PackageManifest['platforms'];
}

/**
 * The manifest as it applies to one OS / CPU, or null when the package is not available there.
 * macOS looks up `darwin-<arch>` then `darwin`; every other OS uses `win32` (the base definition).
 */
export function forPlatform(m: PackageManifest, platform: string = process.platform, arch: string = process.arch): PackageManifest | null {
  if (!m.platforms) return m;
  const os = platform === 'darwin' ? 'darwin' : 'win32';
  const variant = (m.platforms as Record<string, PlatformVariant | undefined>)[`${os}-${arch}`] ?? m.platforms[os];
  if (!variant) return null;
  // Merge, then re-validate so overridden paths are normalized the same way as the base ones.
  const { platforms, ...base } = m;
  const merged = validateManifest({ ...base, ...variant }).manifest;
  return merged ? { ...merged, platforms } : null;
}

/** Validate untrusted JSON into a typed PackageManifest. Never throws. */
export function validateManifest(input: unknown): ValidationResult {
  const errors: string[] = [];
  if (!isObj(input)) return { ok: false, errors: ['manifest: must be an object'] };

  const id = input.id;
  if (typeof id !== 'string' || !ID_RE.test(id)) errors.push('id: must match [a-z0-9][a-z0-9-]{0,62}');
  const name = input.name;
  if (typeof name !== 'string' || name.trim().length === 0 || name.length > 80) errors.push('name: required, 1-80 chars');
  const description = input.description;
  if (typeof description !== 'string' || description.length > 400) errors.push('description: required string, max 400 chars');
  const category = input.category;
  if (typeof category !== 'string' || !(CATEGORIES as readonly string[]).includes(category)) {
    errors.push(`category: must be one of ${CATEGORIES.join(' | ')}`);
  }
  if (input.homepage !== undefined && !isHttpUrl(input.homepage, true)) errors.push('homepage: must be an https URL');
  if (input.license !== undefined && (typeof input.license !== 'string' || input.license.length > 60)) errors.push('license: must be a short string');
  const tags = strArray(input.tags, 'tags', errors, 20);
  const persistRaw = strArray(input.persist, 'persist', errors, 32);
  const persist: string[] | undefined = persistRaw
    ?.map((p) => {
      try {
        return assertRelativeSafe(p, 'persist');
      } catch (e) {
        errors.push((e as Error).message);
        return '';
      }
    })
    .filter(Boolean);
  const env = validateEnv(input.env, errors);
  const launch = validateLaunch(input.launch, errors);
  if (input.offlineNote !== undefined && (typeof input.offlineNote !== 'string' || input.offlineNote.length > 300)) errors.push('offlineNote: must be a string of at most 300 chars');
  const models = validateModels(input.models, errors);
  const needs = strArray(input.needs, 'needs', errors, 8);
  if (needs?.some((n) => !ID_RE.test(n) || n === id)) errors.push('needs: must be ids of other packages');
  if (needs?.length && input.type === 'github-installer') errors.push('needs: not for github-installer packages, which bring their own software');
  const files = validateFiles(input.files, errors);
  if (files && !['github-release', 'download', 'download-list'].includes(input.type as string)) errors.push('files: only for downloaded programs');
  const platforms = validatePlatforms(input, errors);

  const base = {
    id: id as string,
    name: (name as string)?.trim?.() ?? '',
    description: description as string,
    category: category as Category,
    ...(input.homepage ? { homepage: input.homepage as string } : {}),
    ...(input.license ? { license: input.license as string } : {}),
    ...(tags ? { tags } : {}),
    ...(persist?.length ? { persist } : {}),
    ...(env && Object.keys(env).length ? { env } : {}),
    ...(launch ? { launch } : {}),
    ...(typeof input.offlineNote === 'string' ? { offlineNote: input.offlineNote } : {}),
    ...(models?.length ? { models } : {}),
    ...(needs?.length ? { needs } : {}),
    ...(files && Object.keys(files).length ? { files } : {}),
    ...(platforms ? { platforms } : {}),
  };

  let manifest: PackageManifest | undefined;
  switch (input.type) {
    case 'github-release': {
      const repo = input.repo;
      if (typeof repo !== 'string' || !REPO_RE.test(repo)) errors.push('repo: must look like owner/name');
      const asset = input.asset;
      let spec: GithubReleaseManifest['asset'] | undefined;
      if (!isObj(asset) || typeof asset.pattern !== 'string' || asset.pattern.length === 0 || asset.pattern.includes('/')) {
        errors.push('asset.pattern: required glob matching a release asset name');
      } else {
        const exclude = strArray(asset.exclude, 'asset.exclude', errors);
        let saveAs: string | undefined;
        if (asset.saveAs !== undefined) {
          try {
            saveAs = assertRelativeSafe(asset.saveAs, 'asset.saveAs');
          } catch (e) {
            errors.push((e as Error).message);
          }
        }
        const pointer = asset.buildTagAsset;
        if (pointer !== undefined && (typeof pointer !== 'string' || !/^[A-Za-z0-9._-]{1,100}$/.test(pointer))) errors.push('asset.buildTagAsset: must be an asset file name');
        spec = { pattern: asset.pattern, ...(exclude ? { exclude } : {}), ...(saveAs ? { saveAs } : {}), ...(typeof pointer === 'string' ? { buildTagAsset: pointer } : {}) };
      }
      if (input.sha256 !== undefined && (typeof input.sha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(input.sha256))) errors.push('sha256: must be 64 hex chars');
      if (input.prerelease !== undefined && typeof input.prerelease !== 'boolean') errors.push('prerelease: must be boolean');
      if (input.stripTopLevel !== undefined && typeof input.stripTopLevel !== 'boolean') errors.push('stripTopLevel: must be boolean');
      if (input.gunzip !== undefined && typeof input.gunzip !== 'boolean') errors.push('gunzip: must be boolean');
      if (!launch) errors.push('launch: required for github-release packages');
      if (spec) {
        manifest = {
          ...base,
          type: 'github-release',
          repo: repo as string,
          asset: spec,
          ...(input.prerelease === true ? { prerelease: true } : {}),
          ...(typeof input.sha256 === 'string' ? { sha256: input.sha256.toLowerCase() } : {}),
          ...(typeof input.stripTopLevel === 'boolean' ? { stripTopLevel: input.stripTopLevel } : {}),
          ...(input.gunzip === true ? { gunzip: true } : {}),
        };
      }
      break;
    }
    case 'github-repo': {
      const repo = input.repo;
      if (typeof repo !== 'string' || !REPO_RE.test(repo)) errors.push('repo: must look like owner/name');
      if (input.track !== undefined && input.track !== 'release' && input.track !== 'branch') errors.push('track: must be release | branch');
      if (input.method !== undefined && !['auto', 'git', 'zipball'].includes(input.method as string)) errors.push('method: must be auto | git | zipball');
      if (input.ref !== undefined && (typeof input.ref !== 'string' || !/^[A-Za-z0-9._/-]{1,100}$/.test(input.ref) || input.ref.startsWith('-') || input.ref.includes('..'))) {
        errors.push('ref: must be a plain branch or tag name');
      }
      if (input.method === 'git' && input.track === 'release') errors.push('method "git" only supports track "branch" (releases are fetched as archives)');
      let setup: SetupStep[] | undefined;
      if (input.setup !== undefined) {
        if (!Array.isArray(input.setup) || input.setup.length > 8) errors.push('setup: must be an array of at most 8 steps');
        else {
          setup = [];
          for (const [i, s] of input.setup.entries()) {
            if (!isObj(s) || typeof s.command !== 'string' || !BARE_COMMAND.test(s.command)) {
              errors.push(`setup[${i}].command: must be a bare command name`);
              continue;
            }
            const a = strArray(s.args, `setup[${i}].args`, errors);
            checkArgs(a, `setup[${i}].args`, errors);
            setup.push({ command: s.command, ...(a ? { args: a } : {}) });
          }
        }
      }
      if (!launch) errors.push('launch: required for github-repo packages');
      manifest = {
        ...base,
        type: 'github-repo',
        repo: repo as string,
        ...(input.track ? { track: input.track as 'release' | 'branch' } : {}),
        ...(typeof input.ref === 'string' ? { ref: input.ref } : {}),
        ...(input.method ? { method: input.method as 'auto' | 'git' | 'zipball' } : {}),
        ...(setup?.length ? { setup } : {}),
      };
      break;
    }
    case 'github-installer': {
      const repo = input.repo;
      if (typeof repo !== 'string' || !REPO_RE.test(repo)) errors.push('repo: must look like owner/name');
      const script = safeRelative(input.script, 'script', errors);
      if (script && !/\.(ps1|sh)$/i.test(script)) errors.push('script: must be a .ps1 or .sh file');
      const runtime = strArray(input.runtime, 'runtime', errors, 32)?.map((r) => safeRelative(r, 'runtime', errors));
      const venv = input.venv === undefined ? undefined : safeRelative(input.venv, 'venv', errors);
      if (launch?.kind !== 'exe') errors.push('launch: github-installer packages need an exe launch');
      manifest = {
        ...base,
        type: 'github-installer',
        repo: repo as string,
        script,
        ...(runtime?.length ? { runtime } : {}),
        ...(venv ? { venv } : {}),
      };
      break;
    }
    case 'download': {
      const url = input.url;
      if (typeof url !== 'string' || !(isHttpUrl(url, true) || isLocalhostUrl(url))) errors.push('url: must be an https URL');
      else {
        try {
          assertRelativeSafe(urlFileName(url), 'url file name');
        } catch {
          errors.push('url: must end in a plain file name');
        }
      }
      if (typeof input.version !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._+-]{0,39}$/.test(input.version)) errors.push('version: required, e.g. "1.2.3"');
      if (typeof input.sha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(input.sha256)) errors.push('sha256: required for downloads (64 hex chars)');
      if (input.stripTopLevel !== undefined && typeof input.stripTopLevel !== 'boolean') errors.push('stripTopLevel: must be boolean');
      let saveAs: string | undefined;
      if (input.saveAs !== undefined) {
        try {
          saveAs = assertRelativeSafe(input.saveAs, 'saveAs');
        } catch (e) {
          errors.push((e as Error).message);
        }
      }
      if (!launch) errors.push('launch: required for download packages');
      manifest = {
        ...base,
        type: 'download',
        url: url as string,
        version: input.version as string,
        sha256: String(input.sha256).toLowerCase(),
        ...(typeof input.stripTopLevel === 'boolean' ? { stripTopLevel: input.stripTopLevel } : {}),
        ...(saveAs ? { saveAs } : {}),
      };
      break;
    }
    case 'download-list': {
      if (!isHttpUrl(input.list, true) && !(typeof input.list === 'string' && isLocalhostUrl(input.list))) errors.push('list: must be an https URL');
      const pattern = isObj(input.asset) ? input.asset.pattern : undefined;
      if (typeof pattern !== 'string' || !/^[A-Za-z0-9._-]+\*[A-Za-z0-9._-]+$/.test(pattern)) errors.push('asset.pattern: must be a file name with one * where the version is');
      if (input.stripTopLevel !== undefined && typeof input.stripTopLevel !== 'boolean') errors.push('stripTopLevel: must be boolean');
      if (!launch) errors.push('launch: required for download-list packages');
      manifest = {
        ...base,
        type: 'download-list',
        list: input.list as string,
        asset: { pattern: pattern as string },
        ...(typeof input.stripTopLevel === 'boolean' ? { stripTopLevel: input.stripTopLevel } : {}),
      };
      break;
    }
    case 'local-app': {
      const src = input.source;
      let source: LocalAppManifest['source'] | undefined;
      const mode = input.mode ?? 'reference';
      if (mode !== 'reference' && mode !== 'copy') errors.push('mode: must be reference | copy');
      if (!isObj(src)) errors.push('source: must be {path} or {url}');
      else if (typeof src.url === 'string') {
        if (!isHttpUrl(src.url)) errors.push('source.url: must be http(s)');
        else source = { url: src.url };
      } else if (typeof src.path === 'string') {
        // Portable by default: relative to VIBEKEY_ROOT. Leading `../` is tolerated for sibling project
        // folders; a `reference` to one is flagged non-portable in Portable Health (a `copy` is not).
        try {
          if (/^(\.\.[\\/])+/.test(src.path)) {
            const rest = src.path.replace(/^(\.\.[\\/])+/, '');
            const lead = src.path.slice(0, src.path.length - rest.length);
            source = { path: lead.replace(/\\/g, '/') + assertRelativeSafe(rest, 'source.path') };
          } else source = { path: assertRelativeSafe(src.path, 'source.path') };
        } catch (e) {
          errors.push((e as Error).message);
        }
      } else errors.push('source: must be {path} or {url}');
      if (!launch && !(source && 'url' in source)) errors.push('launch: required for local folder apps');
      if (source) manifest = { ...base, type: 'local-app', source, mode: mode as 'reference' | 'copy' };
      break;
    }
    default:
      errors.push('type: must be github-release | github-repo | github-installer | download | download-list | local-app');
  }

  if (errors.length > 0 || !manifest) return { ok: false, errors };
  return { ok: true, errors: [], manifest };
}

export function assertManifest(input: unknown): PackageManifest {
  const r = validateManifest(input);
  if (!r.ok || !r.manifest) throw new Error(`Invalid manifest${isObj(input) && input.id ? ` "${String(input.id)}"` : ''}: ${r.errors.join('; ')}`);
  return r.manifest;
}

/** True when a local-app reference leaves the portable root (shown as a health warning). */
export function isExternalReference(m: PackageManifest): boolean {
  return m.type === 'local-app' && m.mode !== 'copy' && 'path' in m.source && m.source.path.startsWith('../');
}
