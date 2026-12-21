import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { loadCatalog, saveUserManifest, type CatalogSource } from './catalog.js';
import { loadConfig, saveConfig, type VibeKeyConfig } from './config.js';
import { ArchiveError, archiveToTar, extractDmg, extractMsi, extractTar, extractZip, gunzipFiles, looksLikeZip, type ExtractOptions } from './extract.js';
import { globToRegExp, hasGlob, matchAsset } from './glob.js';
import { driveFormat, driveSpace, formatAdvice, formatName, isDiskFull } from './drive.js';
import { GithubClient, type GhRelease } from './github.js';
import { installerEnv, installerHome, runInstaller } from './installer.js';
import { pinVenv, relocateVenv, type RegRunner } from './contain.js';
import { guardedMove, setupFingerprints } from './gitguard.js';
import {
  assertManifest,
  expandPlaceholders,
  isExternalReference,
  urlFileName,
  validateManifest,
  type DownloadListManifest,
  type DownloadManifest,
  type GithubInstallerManifest,
  type GithubReleaseManifest,
  type GithubRepoManifest,
  type LocalAppManifest,
  type ModelSpec,
  type PackageManifest,
} from './manifest.js';
import { copyFoundModel, listFiles, modelDir, modelPlaces, presentModel, sha256File, verifiedModel } from './models.js';
import { APPS_DIRS, childSizes, dirSize, discard, ensureRoot, isAppleDouble, isInside, resolveInside, rootPaths, type RootPaths } from './paths.js';
import { git, gitAvailable, prependPath, runCommand, runScript, type ScriptRunner } from './proc.js';
import {
  loadUpdateCache,
  readInstalled,
  readState,
  saveUpdateCache,
  STATE_FILE,
  writeInstalled,
  type InstalledInfo,
  type UpdateCache,
  type UpdateInfo,
} from './state.js';

export interface Progress {
  phase: 'resolve' | 'download' | 'verify' | 'extract' | 'setup' | 'swap' | 'done';
  message?: string;
  received?: number;
  total?: number;
  /** Name of the package being installed on the way, when it is not the one asked for. */
  part?: string;
}
export type ProgressFn = (p: Progress) => void;

export interface EngineOptions {
  root: string;
  github?: GithubClient;
  env?: NodeJS.ProcessEnv;
  /** Base for git clone URLs; override in tests with a local folder. */
  gitBase?: string;
  /** Pause between rename retries (ms); tests lower it. */
  renameRetryMs?: number;
  /** OS and CPU to install for; defaults to this machine. Overridden in tests. */
  platform?: NodeJS.Platform;
  arch?: string;
  /** How vendor install scripts run and how the registry is read; replaced in tests. */
  runScript?: ScriptRunner;
  reg?: RegRunner;
  /** Folders searched for models another app already downloaded; tests point it at a fixture. */
  modelPlaces?: string[];
  /** Touch nothing on construction (no folder skeleton, catalog seeding or staging cleanup). For inspection only. */
  readOnly?: boolean;
}

export interface HealthProblem {
  kind: 'state' | 'launch-target' | 'reference' | 'persist' | 'model';
  message: string;
}

export interface AppHealth {
  /** Folder name under Apps/. */
  id: string;
  name: string;
  ok: boolean;
  problems: HealthProblem[];
  /** Installing it again puts everything here right. */
  repairable?: true;
}

/** What one app, or one folder of `Data/`, takes up. */
export interface SpaceItem {
  id: string;
  name: string;
  program: number;
  data: number;
  /** The version kept for a rollback. */
  previous: number;
}

/** Apps that belong here but are not installed: those a second system on this drive has, or a profile lists. */
export interface WantedApps {
  missing: { id: string; name: string }[];
  /** Names of those with no build for this system, or in no catalog that is turned on. */
  unavailable: string[];
}

export interface AppView {
  manifest: PackageManifest;
  installed: InstalledInfo | null;
  update: UpdateInfo | null;
  pinned: boolean;
  hasRollback: boolean;
  inCatalog: boolean;
  appDir: string | null;
}

export interface OperationResult {
  id: string;
  action: 'install' | 'update' | 'repair' | 'rollback' | 'remove' | 'noop';
  version?: string;
  previousVersion?: string;
  warnings: string[];
  message: string;
  /** Set when one app of a batch failed; `message` says why. */
  failed?: true;
}

interface Resolved {
  version: string;
  release?: GhRelease;
  assetName?: string;
  assetUrl?: string;
  assetSize?: number;
  assetDigest?: string;
  tag?: string;
  branch?: string;
  commit?: string;
  archiveUrl?: string;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const rand = () => randomBytes(4).toString('hex');

export class Engine {
  readonly paths: RootPaths;
  config: VibeKeyConfig;
  readonly github: GithubClient;
  private catalogCache: ReturnType<typeof loadCatalog>;
  private updates: UpdateCache;
  private locks = new Map<string, Promise<unknown>>();
  private readonly gitBase: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly renameRetryMs: number;
  private readonly runScript: ScriptRunner;
  private readonly reg: RegRunner | undefined;
  readonly platform: NodeJS.Platform;
  /** Folders searched for models another app already downloaded. */
  readonly modelPlaces: string[];
  readonly arch: string;
  private readonly updatesFile: string;
  private sizes?: ReturnType<Engine['measure']>;

  constructor(opts: EngineOptions) {
    this.env = opts.env ?? process.env;
    this.platform = opts.platform ?? process.platform;
    this.arch = opts.arch ?? process.arch;
    this.paths = opts.readOnly ? rootPaths(opts.root, this.platform, this.arch) : ensureRoot(opts.root, this.platform, this.arch);
    // Installed versions differ per OS on a shared drive, so the update cache does too.
    this.updatesFile = path.join(this.paths.state, `updates${path.basename(this.paths.apps).slice('Apps'.length)}.json`);
    this.config = loadConfig(this.paths);
    this.github =
      opts.github ??
      new GithubClient({
        cacheFile: path.join(this.paths.cache, 'github-etags.json'),
        env: this.env,
        noGhFallback: !this.config.useGhToken,
      });
    this.gitBase = opts.gitBase ?? this.env.VIBEKEY_GIT_BASE ?? 'https://github.com/';
    this.renameRetryMs = opts.renameRetryMs ?? 250;
    this.runScript = opts.runScript ?? runScript;
    this.reg = opts.reg;
    this.modelPlaces = opts.modelPlaces ?? [path.join(this.paths.data, 'llama-cpp'), ...modelPlaces(this.env, this.platform)];
    this.catalogCache = this.readCatalog();
    this.updates = loadUpdateCache(this.updatesFile);
    if (!opts.readOnly) this.cleanStaging();
  }

  // ───────────────────────── catalog & state ─────────────────────────

  private readCatalog(): ReturnType<typeof loadCatalog> {
    return loadCatalog(this.paths, this.config, this.platform, this.arch);
  }

  reload(): void {
    this.config = loadConfig(this.paths);
    this.catalogCache = this.readCatalog();
    this.updates = loadUpdateCache(this.updatesFile);
  }

  get catalogSources(): CatalogSource[] {
    return this.catalogCache.sources;
  }
  get catalogErrors(): string[] {
    return this.catalogCache.errors;
  }
  get lastCheckedAt(): string | undefined {
    return this.updates.checkedAt;
  }

  appDir(id: string): string {
    return path.join(this.paths.apps, id);
  }

  private installedIds(): string[] {
    try {
      return fs
        .readdirSync(this.paths.apps, { withFileTypes: true })
        .filter((d) => d.isDirectory() && !d.name.startsWith('.'))
        .map((d) => d.name);
    } catch {
      return [];
    }
  }

  getInstalled(id: string): InstalledInfo | null {
    return readInstalled(this.appDir(id));
  }

  findManifest(id: string): PackageManifest | undefined {
    return this.catalogCache.entries.find((m) => m.id === id) ?? this.getInstalled(id)?.manifest;
  }

  requireManifest(id: string): PackageManifest {
    const m = this.findManifest(id);
    if (!m && this.catalogCache.unsupported.has(id)) throw new Error(`"${id}" has no build for ${this.platform === 'darwin' ? `macOS (${this.arch})` : 'this operating system'}.`);
    if (!m) throw new Error(`Unknown package "${id}". Run \`vibekey list\` to see available packages.`);
    return m;
  }

  listApps(): AppView[] {
    const views = new Map<string, AppView>();
    const mk = (m: PackageManifest, inCatalog: boolean): AppView => {
      const installed = this.getInstalled(m.id);
      return {
        manifest: m,
        installed,
        update: this.updates.results[m.id] ?? null,
        pinned: this.config.pinned.includes(m.id),
        hasRollback: this.hasRollback(m.id),
        inCatalog,
        appDir: installed ? this.resolveAppRoot(installed) : null,
      };
    };
    for (const m of this.catalogCache.entries) views.set(m.id, mk(m, true));
    for (const id of this.installedIds()) {
      if (views.has(id)) continue;
      const info = this.getInstalled(id);
      if (info) views.set(id, mk(info.manifest, false));
    }
    return [...views.values()].sort((a, b) => a.manifest.name.localeCompare(b.manifest.name));
  }

  /** Directory the app actually runs from (the wrapped folder for reference-mode local apps). */
  resolveAppRoot(info: InstalledInfo): string {
    if (info.method === 'reference' && info.reference) return path.resolve(this.paths.root, info.reference);
    if (info.method === 'installer') return installerHome(this.paths, info.id);
    return this.appDir(info.id);
  }

  /** Environment an installed app is started with. */
  appEnv(id: string): NodeJS.ProcessEnv {
    const info = this.getInstalled(id);
    const m = info?.manifest;
    if (m?.type === 'github-installer') return installerEnv(this.paths, m, this.baseEnv(id), this.platform);
    return m ? this.withManifestEnv(m, this.withNeeds(id, this.baseEnv(id)), this.placeholders(id, this.resolveAppRoot(info!))) : this.baseEnv(id);
  }

  /** The packages this one runs on. The catalog may know of more than the copy recorded at install. */
  private needsOf(id: string): string[] {
    return this.findManifest(id)?.needs ?? [];
  }

  /** Put the programs a package runs on first on PATH, along with the settings they run with themselves. */
  private withNeeds(id: string, env: NodeJS.ProcessEnv, seen = new Set([id])): NodeJS.ProcessEnv {
    for (const need of this.needsOf(id)) {
      const info = this.getInstalled(need);
      if (!info || seen.has(need)) continue;
      seen.add(need);
      env = this.withNeeds(need, env, seen);
      const root = this.resolveAppRoot(info);
      const program = info.manifest.launch?.kind === 'exe' && findByGlob(root, info.manifest.launch.path);
      if (program) env = prependPath(env, path.dirname(program));
      env = this.withManifestEnv(info.manifest, env, this.placeholders(need, root));
    }
    return env;
  }

  /** Install what a package runs on, if it is not here yet. Returns the names of what was added. */
  private async ensureNeeds(id: string, onProgress: ProgressFn = () => undefined, seen = new Set([id])): Promise<string[]> {
    const added: string[] = [];
    for (const need of this.needsOf(id)) {
      if (seen.has(need)) continue;
      seen.add(need);
      const m = this.findManifest(need);
      if (!m) throw new Error(`${this.requireManifest(id).name} needs "${need}", which is in none of the catalogs that are turned on.`);
      const progress: ProgressFn = (p) => p.phase !== 'done' && onProgress({ ...p, part: m.name });
      added.push(...(await this.ensureNeeds(need, onProgress, seen)));
      await this.withLock(need, async () => {
        if (this.getInstalled(need)) return;
        await this.doInstall(m, progress, 'install').catch((e: Error) => {
          throw new Error(`${this.requireManifest(id).name} needs ${m.name}, which could not be installed: ${e.message}`);
        });
        added.push(m.name);
      });
    }
    return added;
  }

  private async withNeedsFirst(id: string, onProgress: ProgressFn | undefined, run: () => Promise<OperationResult>): Promise<OperationResult> {
    const added = await this.ensureNeeds(id, onProgress);
    const r = await this.withLock(id, run);
    return added.length ? { ...r, message: `${r.message}${r.message.endsWith('.') ? '' : '.'} Also installed: ${added.join(', ')}.` } : r;
  }

  /** Holds only what an install fetches again, for this system alone: a drive's Data folder is shared by all of them. */
  private cacheDir(id: string): string {
    return path.join(this.paths.data, id, `.cache${path.basename(this.paths.apps).slice('Apps'.length)}`);
  }

  /** What `{app}`, `{data}`, `{cache}`, `{root}` and `{home}` stand for in this package's env values and arguments. */
  placeholders(id: string, appRoot: string = this.appDir(id)): Record<string, string> {
    const info = this.getInstalled(id);
    return {
      app: appRoot,
      data: path.join(this.paths.data, id),
      cache: this.cacheDir(id),
      root: this.paths.root,
      ...(info?.method === 'installer' ? { home: installerHome(this.paths, id) } : {}),
    };
  }

  private withManifestEnv(m: PackageManifest, env: NodeJS.ProcessEnv, vars: Record<string, string>): NodeJS.ProcessEnv {
    for (const [key, value] of Object.entries(m.env ?? {})) env[key] = expandPlaceholders(value, vars);
    return env;
  }

  /** Fix up anything that recorded where the portable folder used to be. */
  prepareLaunch(id: string): void {
    const m = this.getInstalled(id)?.manifest;
    if (m?.type === 'github-installer') this.relocate(m);
    else if (m?.type === 'github-repo') this.relocateRepoVenv(m);
  }

  private relocate(m: GithubInstallerManifest): void {
    if (!m.venv) return;
    const home = installerHome(this.paths, m.id);
    const marker = path.relative(this.paths.root, home).split(path.sep).join('/');
    relocateVenv(resolveInside(home, m.venv, 'venv'), home, marker, this.platform);
  }

  private uvVenv(m: GithubRepoManifest, appRoot: string = this.appDir(m.id)): string | null {
    const raw = m.env?.UV_PROJECT_ENVIRONMENT;
    if (!raw) return null;
    const venv = expandPlaceholders(raw, this.placeholders(m.id, appRoot));
    return isInside(this.paths.root, venv) ? venv : null;
  }

  private relocateRepoVenv(m: GithubRepoManifest, appRoot?: string): void {
    const venv = this.uvVenv(m, appRoot);
    if (!venv) return;
    const marker = path.relative(this.paths.root, this.paths.data).split(path.sep).join('/');
    relocateVenv(venv, this.paths.data, marker, this.platform);
  }

  hasRollback(id: string): boolean {
    const info = this.getInstalled(id);
    if (info?.method === 'git') return !!info.previousCommit;
    // The script updates its home in place; an older copy of the script alone restores nothing.
    if (info?.method === 'installer') return false;
    return fs.existsSync(path.join(this.paths.rollback, id, '.vibekey.json'));
  }

  setPinned(id: string, pinned: boolean): void {
    this.requireManifest(id);
    this.config = loadConfig(this.paths); // another window or the command line may have changed it
    const set = new Set(this.config.pinned);
    if (pinned) set.add(id);
    else set.delete(id);
    this.config = { ...this.config, pinned: [...set] };
    saveConfig(this.paths, this.config);
  }

  setCatalogEnabled(name: string, enabled: boolean): void {
    if (!this.catalogCache.sources.some((s) => s.name === name && !s.user)) throw new Error(`Unknown catalog "${name}"`);
    const current = loadConfig(this.paths);
    this.config = { ...current, catalogs: { ...current.catalogs, [name]: enabled } };
    saveConfig(this.paths, this.config);
    this.catalogCache = this.readCatalog();
  }

  /** Save a (validated) manifest into Catalog/user so it shows up in the catalog. */
  addManifest(input: unknown): PackageManifest {
    const m = assertManifest(input);
    saveUserManifest(this.paths, m);
    this.catalogCache = this.readCatalog();
    return m;
  }

  // ───────────────────────── locking & fs helpers ─────────────────────────

  private async withLock<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(id) ?? Promise.resolve();
    const run = prev.catch(() => undefined).then(fn);
    const tail = run.catch(() => undefined).then(() => (this.sizes = undefined));
    this.locks.set(id, tail);
    try {
      return await run;
    } finally {
      if (this.locks.get(id) === tail) this.locks.delete(id);
    }
  }

  /** Remove abandoned scratch space. Only stale entries: a concurrent CLI/UI process may be mid-install. */
  private cleanStaging(): void {
    try {
      for (const name of fs.readdirSync(this.paths.staging)) {
        const p = path.join(this.paths.staging, name);
        if (Date.now() - fs.statSync(p).mtimeMs > 60 * 60_000) this.rmrf(p);
      }
    } catch {
      /* no staging dir yet, or best effort */
    }
  }

  private async renameRetry(from: string, to: string): Promise<void> {
    let last: unknown;
    for (let i = 0; i < 6; i++) {
      try {
        fs.renameSync(from, to);
        return;
      } catch (e) {
        last = e;
        const code = (e as NodeJS.ErrnoException).code;
        if (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES') break;
        await sleep(this.renameRetryMs);
      }
    }
    throw new Error(`Could not move ${path.basename(from)} → ${path.basename(to)} (is the app still running?): ${(last as Error).message}`);
  }

  private rmrf(p: string): void {
    fs.rmSync(p, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }

  /**
   * Atomically put `stage` in place as Apps/<id>, keeping the previous version in Apps/.rollback/<id>.
   * If anything fails mid-swap, the previous version is restored. A `broken` one is not worth going back to:
   * it is thrown away, and an older version that is already kept stays.
   */
  private async swapIn(id: string, stage: string, broken = false): Promise<void> {
    const appDir = this.appDir(id);
    if (broken && fs.existsSync(appDir)) {
      const trash = path.join(this.paths.staging, `${id}-broken-${rand()}`);
      await this.renameRetry(appDir, trash);
      try {
        await this.renameRetry(stage, appDir);
      } catch (e) {
        await this.renameRetry(trash, appDir);
        throw e;
      }
      await discard(trash);
      return;
    }
    const rb = path.join(this.paths.rollback, id);
    fs.mkdirSync(this.paths.rollback, { recursive: true });
    if (!fs.existsSync(appDir)) {
      await this.renameRetry(stage, appDir);
      return;
    }
    const aside = path.join(this.paths.staging, `${id}-old-${rand()}`);
    const hadRollback = fs.existsSync(rb);
    if (hadRollback) await this.renameRetry(rb, aside);
    try {
      await this.renameRetry(appDir, rb);
    } catch (e) {
      if (hadRollback) await this.renameRetry(aside, rb).catch(() => undefined);
      throw e;
    }
    try {
      await this.renameRetry(stage, appDir);
    } catch (e) {
      await this.renameRetry(rb, appDir); // restore the working version
      if (hadRollback) await this.renameRetry(aside, rb).catch(() => undefined);
      throw e;
    }
    try {
      if (hadRollback) this.rmrf(aside);
    } catch {
      /* the new version is in place; the oldest copy is left for staging cleanup */
    }
  }

  private copyPersisted(from: string, to: string, persist: string[] | undefined): void {
    for (const rel of persist ?? []) {
      const src = resolveInside(from, rel, 'persist');
      if (!fs.existsSync(src)) continue;
      const dst = resolveInside(to, rel, 'persist');
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.cpSync(src, dst, { recursive: true, force: true });
    }
  }

  /** Where `persist` files wait between an uninstall and the next install. */
  private keptDir(id: string): string {
    return path.join(this.paths.data, id, '.persist');
  }

  /**
   * Exchange `persist` files between the version being left and the one being restored, so the newest
   * settings stay in use and the older copy survives in the rollback folder. Returns what could not be moved.
   */
  private exchangePersisted(left: string, restored: string, persist: string[]): string[] {
    const stuck: string[] = [];
    for (const rel of persist) {
      const newest = resolveInside(left, rel, 'persist');
      const older = resolveInside(restored, rel, 'persist');
      if (!fs.existsSync(newest)) continue;
      const aside = `${newest}.${rand()}`;
      try {
        fs.mkdirSync(path.dirname(older), { recursive: true });
        fs.renameSync(newest, aside);
        try {
          if (fs.existsSync(older)) fs.renameSync(older, newest);
          fs.renameSync(aside, older);
        } catch (e) {
          if (fs.existsSync(newest) && !fs.existsSync(older)) fs.renameSync(newest, older);
          fs.renameSync(aside, newest);
          throw e;
        }
      } catch {
        stuck.push(rel);
      }
    }
    return stuck;
  }

  baseEnv(id: string): NodeJS.ProcessEnv {
    return {
      ...process.env,
      VIBEKEY_ROOT: this.paths.root,
      VIBEKEY_APP_DIR: this.appDir(id),
      VIBEKEY_DATA_DIR: path.join(this.paths.data, id),
    };
  }

  // ───────────────────────── update resolution ─────────────────────────

  private async resolve(m: PackageManifest): Promise<Resolved> {
    switch (m.type) {
      case 'github-release': {
        const rel = await this.github.getLatestRelease(m.repo, m.prerelease === true);
        if (!rel) throw new Error(`${m.repo} has no published releases`);
        const build = m.asset.buildTagAsset ? await this.github.followBuildTag(m.repo, rel, m.asset.buildTagAsset) : rel;
        const match = matchAsset(build.assets, m.asset.pattern, m.asset.exclude);
        if (!match.asset) throw new Error(match.error ?? 'asset not found');
        return {
          version: rel.tag_name,
          tag: rel.tag_name,
          release: rel,
          assetName: match.asset.name,
          assetUrl: match.asset.browser_download_url,
          assetSize: match.asset.size,
          ...(match.asset.digest ? { assetDigest: match.asset.digest } : {}),
        };
      }
      case 'github-repo': {
        if (m.track !== 'branch') {
          const rel = await this.github.getLatestRelease(m.repo);
          if (rel) {
            return {
              version: rel.tag_name,
              tag: rel.tag_name,
              release: rel,
              archiveUrl: `${this.github.apiBase}/repos/${m.repo}/zipball/${encodeURIComponent(rel.tag_name)}`,
            };
          }
          if (m.track === 'release') throw new Error(`${m.repo} has no published releases (track: release)`);
        }
        const branch = m.ref ?? (await this.github.getRepo(m.repo)).default_branch;
        const commit = await this.github.getCommitSha(m.repo, branch);
        return { version: `${branch}@${commit.slice(0, 7)}`, branch, commit, archiveUrl: `${this.github.apiBase}/repos/${m.repo}/zipball/${commit}` };
      }
      case 'github-installer': {
        const rel = await this.github.getLatestRelease(m.repo);
        if (!rel) throw new Error(`${m.repo} has no published releases`);
        const file = m.script.split('/').map(encodeURIComponent).join('/');
        return {
          version: rel.tag_name,
          tag: rel.tag_name,
          release: rel,
          assetUrl: `${this.github.apiBase}/repos/${m.repo}/contents/${file}?ref=${encodeURIComponent(rel.tag_name)}`,
        };
      }
      case 'download-list': {
        const f = await this.github.newestListed(m.list, m.asset.pattern);
        return { version: f.version, assetName: f.name, assetUrl: f.url, assetDigest: `sha256:${f.sha256}` };
      }
      case 'download':
        return { version: m.version, assetName: urlFileName(m.url), assetUrl: m.url };
      case 'local-app':
        return { version: 'local' };
    }
  }

  async checkOne(manifest: PackageManifest): Promise<UpdateInfo> {
    // A pinned download only changes when the catalog does; the copy recorded at install never would.
    const m = manifest.type === 'download' ? (this.findManifest(manifest.id) ?? manifest) : manifest;
    const installed = this.getInstalled(m.id);
    const base = { id: m.id, checkedAt: new Date().toISOString(), ...(installed ? { installed: installed.version } : {}) };
    if (m.type === 'local-app') {
      return { ...base, available: false, resolved: true, latest: installed?.version ?? 'local', note: 'local app — nothing to fetch' };
    }
    try {
      const r = await this.resolve(m);
      let available = false;
      if (installed) {
        // Branch-tracked repos compare by full commit; everything else by version label.
        available = r.commit && installed.source?.commit ? installed.source.commit !== r.commit : installed.version !== r.version;
      }
      return { ...base, latest: r.version, available, resolved: true, ...(r.assetName ? { assetName: r.assetName } : {}) };
    } catch (e) {
      return { ...base, available: false, resolved: false, error: (e as Error).message };
    }
  }

  /** Read-only: check installed apps (default) or every catalog entry. Results are cached for UI badges. */
  async checkUpdates(opts: { ids?: string[]; catalog?: boolean } = {}): Promise<UpdateInfo[]> {
    let targets: PackageManifest[];
    if (opts.ids?.length) targets = opts.ids.map((id) => this.requireManifest(id));
    else if (opts.catalog) targets = this.catalogCache.entries;
    else targets = this.installedIds().map((id) => this.getInstalled(id)?.manifest).filter((m): m is PackageManifest => !!m);
    const results: UpdateInfo[] = new Array(targets.length);
    let next = 0;
    const worker = async () => {
      for (let i = next++; i < targets.length; i = next++) results[i] = await this.checkOne(targets[i]!);
    };
    await Promise.all(Array.from({ length: Math.min(4, targets.length) }, worker));
    for (const r of results) this.updates.results[r.id] = r;
    this.updates.checkedAt = new Date().toISOString();
    saveUpdateCache(this.updatesFile, this.updates);
    return results;
  }

  private clearUpdateResult(id: string): void {
    if (this.updates.results[id]) {
      delete this.updates.results[id];
      saveUpdateCache(this.updatesFile, this.updates);
    }
  }

  // ───────────────────────── install / update ─────────────────────────

  install(id: string, onProgress?: ProgressFn): Promise<OperationResult> {
    return this.withNeedsFirst(id, onProgress, async () => {
      const m = this.requireManifest(id);
      if (this.getInstalled(id)) return this.doUpdate(m, onProgress, true);
      return this.doInstall(m, onProgress, 'install');
    });
  }

  /** Put back an app whose files are damaged or gone. Its data, its settings and an older version kept for a rollback stay. */
  repair(id: string, onProgress?: ProgressFn): Promise<OperationResult> {
    return this.withNeedsFirst(id, onProgress, async () => {
      const m = this.requireManifest(id);
      const dir = this.appDir(id);
      if (!fs.existsSync(dir)) throw new Error(`"${id}" is not installed. Use \`vibekey install ${id}\`.`);
      if (m.id !== id) throw new Error(`The folder "${id}" holds ${m.name} under another name. Rename it to "${m.id}", or delete it.`);
      const installed = this.getInstalled(id);
      if (m.type === 'local-app' && !installsFiles(m)) throw new Error(`${m.name} is a link to ${'url' in m.source ? 'a web page' : `the folder "${m.source.path}"`}, so VibeKey has nothing to repair.`);
      if (hasRunningProgram(dir)) throw new Error(`${m.name} is still in use. Close it and any terminal window it opened, then try again. Nothing was changed.`);
      if (m.type === 'github-repo' && installed?.method === 'git') return this.repairCheckout(m, installed, onProgress);
      return this.doInstall(m, onProgress, 'repair');
    });
  }

  /** Bring back tracked files that are missing and run setup again. Files that are there, edited or not, are not touched. */
  private async repairCheckout(m: GithubRepoManifest, installed: InstalledInfo, progress: ProgressFn = () => undefined): Promise<OperationResult> {
    const dir = this.appDir(m.id);
    progress({ phase: 'extract' });
    // Without --force it leaves every file alone that is there, and calls that a failure. What counts is what is still gone.
    const failure = await git(['checkout-index', '--all'], dir).catch((e: Error) => e);
    if (await git(['ls-files', '--deleted'], dir)) throw failure;
    await this.runSetup(m, dir, progress);
    writeInstalled(dir, { ...installed, updatedAt: new Date().toISOString(), setupChanges: m.setup?.length ? await setupFingerprints(dir, this.persistPaths(m, installed.manifest)) : {} });
    progress({ phase: 'done' });
    return { id: m.id, action: 'repair', version: installed.version, warnings: [], message: `Repaired ${m.name} (${installed.version})` };
  }

  async update(id: string, onProgress?: ProgressFn): Promise<OperationResult> {
    const m = this.requireManifest(id);
    if (!this.getInstalled(id)) throw new Error(`"${id}" is not installed. Use \`vibekey install ${id}\`.`);
    return this.withNeedsFirst(id, onProgress, async () => {
      return this.doUpdate(m, onProgress, false);
    });
  }

  async updateAll(onProgress?: (id: string, p: Progress) => void): Promise<OperationResult[]> {
    const checks = await this.checkUpdates();
    const out: OperationResult[] = [];
    for (const c of checks) {
      if (!c.available) continue;
      try {
        out.push(await this.update(c.id, (p) => onProgress?.(c.id, p)));
      } catch (e) {
        out.push({ id: c.id, action: 'update', warnings: [], failed: true, message: `${c.id}: ${(e as Error).message}` });
      }
    }
    return out;
  }

  private async doUpdate(m: PackageManifest, onProgress: ProgressFn | undefined, fromInstall: boolean): Promise<OperationResult> {
    const installed = this.getInstalled(m.id)!;
    if (m.type === 'github-repo' && installed.method === 'git') return this.gitPullUpdate(m, installed, onProgress);
    if (m.type === 'local-app' && installed.method === 'reference') {
      return { id: m.id, action: 'noop', version: installed.version, warnings: [], message: 'Referenced local apps always run the live folder; nothing to update.' };
    }
    if (m.type !== 'local-app') {
      const r = await this.checkOne(m);
      if (!r.resolved) throw new Error(r.error ?? 'could not resolve latest version');
      if (!r.available) {
        if (this.appHealth(m.id).repairable) return this.doInstall(m, onProgress, 'repair');
        const msg = fromInstall ? `${m.name} is already installed and up to date (${installed.version}).` : `${m.name} is up to date (${installed.version}).`;
        return { id: m.id, action: 'noop', version: installed.version, warnings: [], message: msg };
      }
    }
    return this.doInstall(m, onProgress, 'update');
  }

  private async doInstall(m: PackageManifest, onProgress: ProgressFn | undefined, action: 'install' | 'update' | 'repair'): Promise<OperationResult> {
    const progress = onProgress ?? (() => undefined);
    const previous = this.getInstalled(m.id);
    const stage = path.join(this.paths.staging, `${m.id}-${rand()}`);
    const dl = `${stage}.download`;
    fs.mkdirSync(stage, { recursive: true });
    try {
      const warnings: string[] = [];
      let info: InstalledInfo;
      switch (m.type) {
        case 'github-release':
        case 'download':
        case 'download-list':
          info = await this.buildRelease(m, stage, dl, progress, warnings);
          break;
        case 'github-repo':
          info = await this.buildRepo(m, stage, dl, progress, warnings);
          break;
        case 'github-installer':
          info = await this.buildInstaller(m, stage, progress, warnings);
          break;
        case 'local-app':
          info = await this.buildLocal(m, stage, progress);
          break;
      }
      if (!previous) this.copyPersisted(this.keptDir(m.id), stage, m.persist);
      this.copyPersisted(this.appDir(m.id), stage, m.persist); // also when VibeKey's own note in there cannot be read
      this.checkLaunchTarget(m, stage, warnings);
      // A damaged copy goes, but not what the person or the program put in it. One with a repository in it may hold edits: keep it whole.
      const damaged = (previous ? action === 'repair' && previous.version === info.version : true) && !fs.existsSync(path.join(this.appDir(m.id), '.git'));
      if (damaged) carryOver(this.appDir(m.id), stage, !previous);
      await this.ensureModels(m, progress);
      info = {
        ...info,
        warnings,
        ...(previous ? { installedAt: previous.installedAt, updatedAt: new Date().toISOString(), previousVersion: damaged ? previous.previousVersion : previous.version } : {}),
      };
      writeInstalled(stage, info);
      progress({ phase: 'swap', message: 'Swapping into place' });
      await this.swapIn(m.id, stage, damaged);
      fs.mkdirSync(path.join(this.paths.data, m.id), { recursive: true });
      this.rmrf(this.keptDir(m.id)); // now back in the app folder
      this.clearUpdateResult(m.id);
      progress({ phase: 'done' });
      return {
        id: m.id,
        action,
        version: info.version,
        ...(previous ? { previousVersion: previous.version } : {}),
        warnings,
        message:
          action === 'repair'
            ? `Repaired ${m.name} (${previous && previous.version !== info.version ? `${previous.version} → ` : ''}${info.version})`
            : previous
              ? `Updated ${m.name}: ${previous.version} → ${info.version}`
              : `Installed ${m.name} ${info.version}`,
      };
    } catch (e) {
      if (!isDiskFull(e)) throw e;
      throw new Error(`The drive is full, so ${m.name} was not ${previous ? 'changed' : 'installed'}. Free some space and try again. The "Portable folder" panel shows what takes the most.`);
    } finally {
      this.rmrf(stage);
      this.rmrf(dl);
    }
  }

  /**
   * Stop a download the drive has no room for before it starts: the file and what comes out of it are there side by side.
   * Twice the download is a floor, not an estimate: exact for a bare program, low for a compressed archive (often three or
   * four times in all). Such an install stops part way with the "drive is full" message and changes nothing. A higher
   * figure would turn away installs that fit.
   */
  private roomFor(name: string): (size?: number) => Promise<void> {
    return async (size) => {
      const space = size ? await driveSpace(this.paths.root) : null;
      if (!space || space.free >= size! * 2) return;
      const mb = (n: number): string => `${Math.ceil(n / 1e6)} MB`;
      throw new Error(`${name} needs at least ${mb(size! * 2)} of free space while it installs, and this drive has ${mb(space.free)}. Nothing was downloaded.`);
    };
  }

  /** Put every model the package needs in Data/<id>/models/: keep it, copy it from elsewhere on this computer, or download it. */
  private async ensureModels(m: PackageManifest, progress: ProgressFn): Promise<void> {
    for (const spec of m.models ?? []) {
      const dir = modelDir(this.paths, m.id, spec);
      progress({ phase: 'setup', message: `Looking for ${spec.name} on this computer` });
      if (await verifiedModel(dir, spec)) continue;
      const stage = path.join(this.paths.staging, `${m.id}-model-${rand()}`);
      fs.mkdirSync(stage, { recursive: true });
      try {
        const ready = path.join(stage, 'ready');
        if (!(await copyFoundModel(spec, await listFiles(this.modelPlaces), ready))) await this.downloadModel(spec, stage, ready, progress);
        fs.mkdirSync(path.dirname(dir), { recursive: true });
        this.rmrf(dir);
        await this.renameRetry(ready, dir);
      } finally {
        this.rmrf(stage);
      }
    }
  }

  private async downloadModel(spec: ModelSpec, stage: string, ready: string, progress: ProgressFn): Promise<void> {
    const file = urlFileName(spec.url);
    const dl = path.join(stage, 'download');
    // For a moment the archive, its plain tar and the files exist side by side; of a plain file, two copies.
    const need = spec.size + (spec.files[file] ? 1 : 2) * Object.values(spec.files).reduce((n, f) => n + f.size, 0);
    const disk = await fs.promises.statfs(stage);
    const free = disk.bavail * disk.bsize;
    if (free < need) throw new Error(`${spec.name} needs about ${Math.ceil(need / 1e6)} MB of free space while it installs, and this drive has ${Math.floor(free / 1e6)} MB.`);
    progress({ phase: 'download', message: spec.name, received: 0, total: spec.size });
    const got = await this.github.download(spec.url, dl, { onProgress: (received) => progress({ phase: 'download', message: spec.name, received, total: spec.size }) });
    progress({ phase: 'verify', message: spec.name });
    if (got.sha256 !== spec.sha256) throw new Error(`SHA-256 mismatch for ${spec.name}: expected ${spec.sha256}, got ${got.sha256}`);
    progress({ phase: 'extract', message: spec.name });
    const unpacked = path.join(stage, 'unpacked');
    fs.mkdirSync(unpacked);
    fs.mkdirSync(ready);
    await this.unpack(file, dl, unpacked, {});
    for (const [name, want] of Object.entries(spec.files)) {
      const from = resolveInside(unpacked, name, 'model file');
      if (!fs.existsSync(from) || (await sha256File(from)) !== want.sha256) throw new Error(`${file} does not contain the expected ${name}`);
      fs.renameSync(from, path.join(ready, name));
    }
  }

  private checkLaunchTarget(m: PackageManifest, stage: string, warnings: string[]): void {
    const l = m.launch;
    if (!l || (l.kind !== 'exe' && l.kind !== 'static' && l.kind !== 'view')) return;
    if (m.type === 'local-app' && m.mode !== 'copy') return;
    if (m.type === 'github-installer') return; // its launch target is in the home, checked after the script ran
    if (!findByGlob(stage, l.path)) warnings.push(`Launch target "${l.path}" was not found in the package — check the manifest's launch.path.`);
  }

  private async buildRelease(m: GithubReleaseManifest | DownloadManifest | DownloadListManifest, stage: string, dl: string, progress: ProgressFn, warnings: string[]): Promise<InstalledInfo> {
    progress({ phase: 'resolve', message: m.type === 'github-release' ? `Resolving ${m.repo}` : `Fetching ${m.name}` });
    const r = await this.resolve(m);
    progress({ phase: 'download', message: r.assetName });
    const got = await this.github.download(r.assetUrl!, dl, {
      onStart: this.roomFor(m.name),
      onProgress: (received, total) => progress({ phase: 'download', received, total: total ?? r.assetSize }),
    });
    progress({ phase: 'verify' });
    if (r.assetSize && got.size !== r.assetSize) throw new Error(`Size mismatch for ${r.assetName}: expected ${r.assetSize} bytes, got ${got.size}`);
    const expected = ('sha256' in m ? m.sha256 : undefined) ?? (r.assetDigest?.startsWith('sha256:') ? r.assetDigest.slice(7) : undefined);
    if (expected) {
      if (expected.toLowerCase() !== got.sha256) throw new Error(`SHA-256 mismatch for ${r.assetName}: expected ${expected}, got ${got.sha256}`);
    } else warnings.push('No SHA-256 published for this asset; only size was verified.');
    progress({ phase: 'extract' });
    await this.unpack(r.assetName!, dl, stage, m.type === 'github-release' ? { ...m, saveAs: m.asset.saveAs } : m);
    for (const [name, text] of Object.entries(m.files ?? {})) {
      const file = resolveInside(stage, name, 'files');
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, text);
      if (text.startsWith('#!')) fs.chmodSync(file, 0o755);
    }
    return {
      id: m.id,
      type: m.type,
      version: r.version,
      installedAt: new Date().toISOString(),
      method: m.type === 'github-release' ? 'release' : 'download',
      manifest: m,
      source: { ...(m.type === 'github-release' ? { repo: m.repo } : {}), ...(r.tag ? { tag: r.tag } : {}), ...(r.assetName ? { assetName: r.assetName } : {}), sha256: got.sha256, size: got.size },
    };
  }

  /** Fetch the script at the release tag and run it against the package's home. */
  private async buildInstaller(m: GithubInstallerManifest, stage: string, progress: ProgressFn, warnings: string[]): Promise<InstalledInfo> {
    progress({ phase: 'resolve', message: `Resolving ${m.repo}` });
    const r = await this.resolve(m);
    const script = resolveInside(stage, path.posix.basename(m.script), 'script');
    progress({ phase: 'download', message: path.posix.basename(m.script) });
    const got = await this.github.download(r.assetUrl!, script, { accept: 'application/vnd.github.raw' });
    this.relocate(m); // an update reuses the venv, which may have moved since it was made
    progress({ phase: 'setup', message: 'Running the install script; this can download several GB' });
    warnings.push(
      ...(await runInstaller({
        paths: this.paths,
        manifest: m,
        script,
        base: this.baseEnv(m.id),
        platform: this.platform,
        run: this.runScript,
        ...(this.reg ? { reg: this.reg } : {}),
        onLine: (line) => progress({ phase: 'setup', message: line }),
      })),
    );
    if (m.launch?.kind === 'exe' && !findByGlob(installerHome(this.paths, m.id), m.launch.path)) {
      throw new Error(`The install script finished but "${m.launch.path}" is missing. Log: Data/${m.id}/install.log`);
    }
    if (m.venv) pinVenv(resolveInside(installerHome(this.paths, m.id), m.venv, 'venv'), this.platform);
    return {
      id: m.id,
      type: m.type,
      version: r.version,
      installedAt: new Date().toISOString(),
      method: 'installer',
      manifest: m,
      source: { repo: m.repo, ...(r.tag ? { tag: r.tag } : {}), sha256: got.sha256, size: got.size },
    };
  }

  /** Turn one downloaded release asset into the contents of `stage`. */
  private async unpack(assetName: string, dl: string, stage: string, m: { stripTopLevel?: boolean; gunzip?: boolean; saveAs?: string }): Promise<void> {
    const mac = this.platform === 'darwin';
    const opts: ExtractOptions = { stripTopLevel: m.stripTopLevel !== false, allowSymlinks: mac };
    try {
      if (/\.msi$/i.test(assetName) && this.platform === 'win32') {
        await extractMsi(dl, stage);
        return;
      }
      if (/\.(tar\.bz2|tar\.xz|7z)$/i.test(assetName)) {
        const tar = `${dl}.tar`;
        try {
          await archiveToTar(dl, tar);
          await extractTar(tar, stage, opts);
        } finally {
          this.rmrf(tar);
        }
      } else if (/\.dmg$/i.test(assetName)) {
        if (!mac) throw new Error(`"${assetName}" is a macOS disk image and can only be installed on a Mac.`);
        await extractDmg(dl, stage);
      } else if (/\.(tar|tar\.gz|tgz)$/i.test(assetName)) {
        await extractTar(dl, stage, opts);
      } else if (/\.zip$/i.test(assetName) || looksLikeZip(dl)) {
        await extractZip(dl, stage, opts);
      } else if (/\.(rar|gz|xz|bz2|msi|msix|appx|pkg)$/i.test(assetName)) {
        throw new Error(`Unsupported asset type "${assetName}" — VibeKey installs .zip, .7z, .tar.gz, .tar.bz2, .tar.xz and .dmg archives and single executables.`);
      } else {
        const target = resolveInside(stage, m.saveAs ?? assetName, 'saveAs');
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.copyFileSync(dl, target);
        if (mac) fs.chmodSync(target, 0o755);
        return;
      }
      // Some releases wrap a tarball inside a zip (mpv's macOS build).
      const [only, ...others] = fs.readdirSync(stage).filter((n) => !isAppleDouble(n) && n !== '.DS_Store');
      if (only && !others.length && /\.(tar\.gz|tgz)$/i.test(only)) {
        const inner = `${dl}.inner`;
        fs.renameSync(path.join(stage, only), inner);
        try {
          await extractTar(inner, stage, opts);
        } finally {
          this.rmrf(inner);
        }
      }
      if (m.gunzip) await gunzipFiles(stage);
    } catch (e) {
      if (e instanceof ArchiveError) throw new Error(`Refusing to install ${assetName}: ${e.message}`);
      throw e;
    }
  }

  private async buildRepo(m: GithubRepoManifest, stage: string, dl: string, progress: ProgressFn, warnings: string[]): Promise<InstalledInfo> {
    progress({ phase: 'resolve', message: `Resolving ${m.repo}` });
    const r = await this.resolve(m);
    const useGit = r.tag === undefined && m.method !== 'zipball' && (m.method === 'git' || (await gitAvailable()));
    let commit = r.commit;
    if (useGit) {
      progress({ phase: 'download', message: `git clone ${m.repo}` });
      await git(['clone', '--branch', r.branch!, `${this.gitBase}${m.repo}`, stage]);
      commit = await git(['rev-parse', 'HEAD'], stage);
    } else {
      progress({ phase: 'download', message: `${m.repo} archive` });
      await this.github.download(r.archiveUrl!, dl, { onStart: this.roomFor(m.name), onProgress: (received, total) => progress({ phase: 'download', received, total }) });
      progress({ phase: 'extract' });
      try {
        await extractZip(dl, stage, { stripTopLevel: true });
      } catch (e) {
        if (e instanceof ArchiveError) throw new Error(`Refusing to install ${m.repo}: ${e.message}`);
        throw e;
      }
    }
    await this.runSetup(m, stage, progress);
    const setupChanges = useGit && m.setup?.length ? await setupFingerprints(stage, this.persistPaths(m)) : {};
    if (m.setup?.length) warnings.push(`Ran setup: ${m.setup.map((s) => [s.command, ...(s.args ?? [])].join(' ')).join(' && ')}`);
    return {
      id: m.id,
      type: m.type,
      version: r.version,
      installedAt: new Date().toISOString(),
      method: useGit ? 'git' : 'zipball',
      manifest: m,
      source: { repo: m.repo, ...(r.tag ? { tag: r.tag } : {}), ...(r.branch ? { branch: r.branch } : {}), ...(commit ? { commit } : {}) },
      ...(Object.keys(setupChanges).length ? { setupChanges } : {}),
    };
  }

  private async runSetup(m: GithubRepoManifest, cwd: string, progress: ProgressFn): Promise<void> {
    if (m.setup?.length) this.relocateRepoVenv(m, cwd);
    for (const step of m.setup ?? []) {
      progress({ phase: 'setup', message: [step.command, ...(step.args ?? [])].join(' ') });
      await runCommand(step.command, step.args ?? [], { cwd, env: this.withManifestEnv(m, this.withNeeds(m.id, this.baseEnv(m.id)), this.placeholders(m.id, cwd)) });
    }
    const venv = m.setup?.length ? this.uvVenv(m, cwd) : null;
    if (venv) pinVenv(venv, this.platform);
  }

  private async gitPullUpdate(m: GithubRepoManifest, installed: InstalledInfo, progress: ProgressFn = () => undefined): Promise<OperationResult> {
    const dir = this.appDir(m.id);
    const branch = installed.source?.branch ?? m.ref;
    if (!branch) throw new Error('git install has no recorded branch');
    progress({ phase: 'resolve', message: `Checking ${m.repo}@${branch}` });
    const r = await this.resolve({ ...m, track: 'branch', ref: branch });
    if (r.commit && r.commit === installed.source?.commit) {
      return { id: m.id, action: 'noop', version: installed.version, warnings: [], message: `${m.name} is up to date (${installed.version}).` };
    }
    const before = await git(['rev-parse', 'HEAD'], dir);
    try {
      progress({ phase: 'download', message: 'git fetch' });
      await git(['fetch', 'origin', branch], dir);
    } catch (e) {
      throw new Error(`Update failed; nothing was changed: ${(e as Error).message}`);
    }
    const target = await git(['rev-parse', 'FETCH_HEAD'], dir);
    const persist = this.persistPaths(m, installed.manifest);
    let setupChanges: Record<string, string> = {};
    await guardedMove(this.gitGuard(m.id, installed, target, persist), 'update', async () => {
      await git(['merge', '--ff-only', '--no-overwrite-ignore', target], dir);
      await this.runSetup(m, dir, progress);
      setupChanges = await setupFingerprints(dir, persist);
    });
    const after = await git(['rev-parse', 'HEAD'], dir);
    const info: InstalledInfo = {
      ...installed,
      version: `${branch}@${after.slice(0, 7)}`,
      updatedAt: new Date().toISOString(),
      previousVersion: installed.version,
      previousCommit: before,
      source: { ...installed.source, commit: after },
      setupChanges,
    };
    writeInstalled(dir, info);
    this.clearUpdateResult(m.id);
    progress({ phase: 'done' });
    return { id: m.id, action: 'update', version: info.version, previousVersion: installed.version, warnings: [], message: `Updated ${m.name}: ${installed.version} → ${info.version}` };
  }

  /** `persist` from every manifest that applies, plus VibeKey's own state file. */
  private persistPaths(...manifests: (PackageManifest | undefined)[]): string[] {
    return [...new Set([STATE_FILE, ...manifests.flatMap((m) => m?.persist ?? [])])];
  }

  private gitGuard(id: string, installed: InstalledInfo, target: string, persist: string[]) {
    return { dir: this.appDir(id), target, persist, setupChanges: installed.setupChanges ?? {}, backupParent: path.join(this.paths.data, id) };
  }

  private async buildLocal(m: LocalAppManifest, stage: string, progress: ProgressFn): Promise<InstalledInfo> {
    const base = { id: m.id, type: m.type, installedAt: new Date().toISOString(), manifest: m } as const;
    if ('url' in m.source) return { ...base, version: 'url', method: 'url' };
    const src = path.resolve(this.paths.root, m.source.path);
    if (!fs.existsSync(src) || !fs.statSync(src).isDirectory()) {
      throw new Error(`Local app folder not found: ${m.source.path} (relative to ${this.paths.root})`);
    }
    if (m.mode === 'copy') {
      if (isInside(src, this.paths.root)) throw new Error('Refusing to copy a folder that contains the VibeKey root');
      progress({ phase: 'extract', message: `Copying ${m.source.path}` });
      fs.cpSync(src, stage, {
        recursive: true,
        filter: (s) => path.basename(s) !== 'node_modules' && path.basename(s) !== '.vibekey.json',
      });
      return { ...base, version: 'local-copy', method: 'copy' };
    }
    return { ...base, version: 'local', method: 'reference', reference: m.source.path };
  }

  // ───────────────────────── rollback / remove ─────────────────────────

  rollback(id: string): Promise<OperationResult> {
    return this.withLock(id, async () => {
      const installed = this.getInstalled(id);
      if (!installed) throw new Error(`"${id}" is not installed.`);
      const m = installed.manifest;
      if (installed.method === 'git') {
        if (!installed.previousCommit) throw new Error(`No previous version to roll back to for "${id}".`);
        const dir = this.appDir(id);
        const current = await git(['rev-parse', 'HEAD'], dir);
        const target = installed.previousCommit;
        const persist = this.persistPaths(this.findManifest(id), m);
        await guardedMove(this.gitGuard(id, installed, target, persist), 'roll back', async () => {
          await git(['reset', '--keep', target], dir);
        });
        const branch = installed.source?.branch ?? 'HEAD';
        const info: InstalledInfo = {
          ...installed,
          version: `${branch}@${installed.previousCommit.slice(0, 7)}`,
          previousVersion: installed.version,
          previousCommit: current,
          updatedAt: new Date().toISOString(),
          source: { ...installed.source, commit: installed.previousCommit },
          setupChanges: {},
        };
        writeInstalled(dir, info);
        this.clearUpdateResult(id);
        return { id, action: 'rollback', version: info.version, previousVersion: installed.version, warnings: [], message: `Rolled ${m.name} back to ${info.version}` };
      }
      const rb = path.join(this.paths.rollback, id);
      if (!fs.existsSync(path.join(rb, '.vibekey.json'))) throw new Error(`No previous version to roll back to for "${id}".`);
      const appDir = this.appDir(id);
      const aside = path.join(this.paths.rollback, `${id}.cur-${rand()}`);
      fs.mkdirSync(this.paths.rollback, { recursive: true });
      await this.renameRetry(appDir, aside);
      try {
        await this.renameRetry(rb, appDir);
      } catch (e) {
        await this.renameRetry(aside, appDir);
        throw e;
      }
      const restored = this.getInstalled(id);
      const persist = [...new Set([...(m.persist ?? []), ...(restored?.manifest.persist ?? [])])];
      const stuck = this.exchangePersisted(aside, appDir, persist);
      await this.renameRetry(aside, rb); // the version we left becomes the new rollback point (reversible)
      this.clearUpdateResult(id);
      return {
        id,
        action: 'rollback',
        ...(restored ? { version: restored.version } : {}),
        previousVersion: installed.version,
        warnings: stuck.map((rel) => `"${rel}" could not be carried over; your newest copy is in ${path.basename(this.paths.apps)}/.rollback/${id}/.`),
        message: `Rolled ${m.name} back to ${restored?.version ?? 'previous version'}`,
      };
    });
  }

  remove(id: string, opts: { purgeData?: boolean } = {}): Promise<OperationResult> {
    return this.withLock(id, async () => {
      const installed = this.getInstalled(id);
      if (!installed) throw new Error(`"${id}" is not installed.`);
      const m = installed.manifest;
      const others = this.installedIds().filter((o) => o !== id);
      const users = others.filter((o) => this.needsOf(o).includes(id)).map((o) => this.requireManifest(o).name);
      if (users.length) throw new Error(`${m.name} is used by ${users.join(', ')}. Uninstall ${users.length === 1 ? 'that' : 'those'} first.`);
      const needs = this.needsOf(id);
      const inUse = new Error(`${m.name} is still in use. Close it and any terminal window it opened, then try again. Nothing was removed.`);
      if (hasRunningProgram(this.appDir(id))) throw inUse;
      // Move the folder away in one step. Deleting in place would strip the app file by file and then
      // fail on one that is locked.
      const trash = path.join(this.paths.staging, `${id}-removed-${rand()}`);
      fs.mkdirSync(this.paths.staging, { recursive: true });
      try {
        await this.renameRetry(this.appDir(id), trash);
      } catch {
        throw inUse;
      }
      if (m.persist?.length && !opts.purgeData) {
        try {
          this.rmrf(this.keptDir(id));
          this.copyPersisted(trash, this.keptDir(id), m.persist);
        } catch (e) {
          await this.renameRetry(trash, this.appDir(id));
          throw new Error(`Could not set your ${m.name} settings aside, so nothing was removed: ${(e as Error).message}`);
        }
      }
      // Like an installer's runtime: large, and fetched again by an install.
      if (m.models?.length) this.rmrf(path.join(this.paths.data, id, 'models'));
      this.rmrf(this.cacheDir(id));
      if (m.type === 'github-installer' && !opts.purgeData) {
        const home = installerHome(this.paths, id);
        for (const rel of [...(m.runtime ?? []), '_tmp']) this.rmrf(resolveInside(home, rel, 'runtime'));
      }
      for (const dir of [trash, path.join(this.paths.rollback, id)]) {
        try {
          this.rmrf(dir);
        } catch {
          /* out of the way already; left for staging cleanup or the next install */
        }
      }
      if (opts.purgeData) this.rmrf(path.join(this.paths.data, id));
      this.clearUpdateResult(id);
      const idle = needs.filter((n) => this.getInstalled(n) && !others.some((o) => this.needsOf(o).includes(n))).map((n) => this.requireManifest(n).name);
      return {
        id,
        action: 'remove',
        warnings: [],
        message: `Removed ${installed.manifest.name}${opts.purgeData ? ' and its data' : m.models?.length ? ' and its downloaded models' : ` (your data in Data/${id}/ was kept)`}${idle.length ? `. Still installed, though no other app here needs ${idle.length === 1 ? 'it' : 'them'}: ${idle.join(', ')}` : ''}`,
      };
    });
  }

  // ───────────────────────── health & export ─────────────────────────

  /** Every folder under Apps/ (bar the dot-prefixed scratch ones), including links and junctions to folders. */
  private healthFolders(): string[] {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(this.paths.apps, { withFileTypes: true });
    } catch {
      return [];
    }
    return entries
      .filter((d) => !d.name.startsWith('.') && (d.isDirectory() || (d.isSymbolicLink() && !isFile(this.appDir(d.name)))))
      .map((d) => d.name)
      .sort((a, b) => a.localeCompare(b));
  }

  /** Read-only per-app check: state file, reference folder, launch target and persist paths. */
  private appHealth(id: string): AppHealth {
    const problems: HealthProblem[] = [];
    let name = id;
    try {
      const state = readState(this.appDir(id));
      if (!state.ok) {
        problems.push({ kind: 'state', message: state.reason });
        // A manifest rejected for an escaping persist path should still say so in plain words.
        const raw = state.raw as { manifest?: { persist?: unknown } } | undefined;
        problems.push(...persistProblems(this.appDir(id), raw?.manifest?.persist));
      } else {
        const { info } = state;
        const m = info.manifest;
        name = m.name;
        const fold = (v: string) => (this.platform === 'win32' || this.platform === 'darwin' ? v.toLowerCase() : v);
        if (fold(m.id) !== fold(id)) problems.push({ kind: 'state', message: `${STATE_FILE} belongs to package "${m.id}", not to this folder` });
        // Judge the folder being listed, not wherever the recorded id points.
        let appRoot: string | null = info.method === 'reference' || info.method === 'installer' ? this.resolveAppRoot(info) : this.appDir(id);
        if (info.method === 'reference') {
          if (!info.reference) {
            problems.push({ kind: 'reference', message: 'no reference folder is recorded' });
            appRoot = null;
          } else if (!isDirectory(appRoot)) {
            problems.push({ kind: 'reference', message: `reference folder "${info.reference}" is missing` });
            appRoot = null;
          }
        }
        if (appRoot) {
          const l = m.launch;
          if (l && (l.kind === 'exe' || l.kind === 'static' || l.kind === 'view')) {
            const hit = findByGlob(appRoot, l.path);
            if (!hit || !(isFile(hit) || (isAppBundle(l.path) && isDirectory(hit)))) problems.push({ kind: 'launch-target', message: `launch target "${l.path}" is missing` });
            // What a drive pulled out too early leaves behind: the name is there, the contents never arrived.
            else if (isFile(hit) && fs.statSync(hit).size === 0) problems.push({ kind: 'launch-target', message: `launch target "${l.path}" is empty` });
          }
          problems.push(...persistProblems(appRoot, m.persist));
          for (const s of m.models ?? []) if (!presentModel(modelDir(this.paths, m.id, s), s)) problems.push({ kind: 'model', message: `${s.name} is missing or incomplete; install again to repair it` });
        }
      }
    } catch (e) {
      problems.push({ kind: 'state', message: `could not be checked: ${(e as Error).message}` });
    }
    const m = this.findManifest(id);
    const repairable = problems.length > 0 && problems.every((p) => REPAIRABLE.has(p.kind)) && m?.id === id && installsFiles(m);
    return { id, name: name === id && m?.id === id ? m.name : name, ok: problems.length === 0, problems, ...(repairable ? { repairable } : {}) };
  }

  private async measure() {
    const others = Object.entries(APPS_DIRS).filter(([dir]) => dir !== path.basename(this.paths.apps));
    const [programs, previous, data, catalog, ...elsewhere] = await Promise.all([
      childSizes(this.paths.apps),
      childSizes(this.paths.rollback),
      childSizes(this.paths.data),
      dirSize(this.paths.catalog),
      ...others.map(([dir]) => dirSize(path.join(this.paths.root, dir))),
    ]);
    programs.delete('.staging');
    programs.delete('.rollback');
    const sum = (m: Map<string, number>): number => [...m.values()].reduce((n, v) => n + v, 0);
    return { programs, previous, data, sums: { apps: sum(programs), data: sum(data), rollback: sum(previous), catalog }, others: others.map(([, system], i) => ({ system, bytes: elsewhere[i]! })).filter((o) => o.bytes > 0) };
  }

  /** Disk use, remembered until something is installed or removed: counting a large kit takes a while. */
  private diskUse(fresh: boolean): ReturnType<Engine['measure']> {
    if (fresh || !this.sizes) this.sizes = this.measure();
    return this.sizes;
  }

  /** What takes up the space, largest first. Data left by an app that was uninstalled counts too. */
  private spaceItems({ programs, previous, data }: Awaited<ReturnType<Engine['measure']>>): SpaceItem[] {
    const own: Record<string, string> = { converted: 'Converted files', maps: 'Maps of US states' };
    return [...new Set([...programs.keys(), ...previous.keys(), ...data.keys()])]
      .filter((id) => id && !id.startsWith('.'))
      .map((id) => ({ id, name: own[id] ?? this.findManifest(id)?.name ?? id, program: programs.get(id) ?? 0, data: data.get(id) ?? 0, previous: previous.get(id) ?? 0 }))
      .filter((i) => i.program + i.data + i.previous > 0)
      .sort((x, y) => y.program + y.data + y.previous - (x.program + x.data + x.previous));
  }

  /**
   * Delete the versions kept for a rollback, the one large thing here that nothing depends on. A copy stays when it
   * is all there is of an app, or when it holds newer settings than the version in use.
   */
  async clean(): Promise<{ freed: number; removed: string[]; kept: { id: string; reason: string }[] }> {
    const removed: string[] = [];
    const kept: { id: string; reason: string }[] = [];
    let freed = 0;
    let names: string[] = [];
    try {
      names = fs.readdirSync(this.paths.rollback, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
    } catch {
      /* nothing was ever updated */
    }
    for (const id of names) {
      await this.withLock(id, async () => {
        const old = path.join(this.paths.rollback, id);
        const installed = this.getInstalled(id);
        if (!installed) return void kept.push({ id, reason: 'there is no working version of this app beside it' });
        const persist = new Set([...(installed.manifest.persist ?? []), ...(readInstalled(old)?.manifest.persist ?? [])]);
        const newer = [...persist].find((rel) => newestIn(resolveInside(old, rel, 'persist')) > newestIn(resolveInside(this.appDir(id), rel, 'persist')));
        if (newer) return void kept.push({ id, reason: `it holds newer settings than the version in use (${newer})` });
        const size = await dirSize(old);
        const trash = path.join(this.paths.staging, `${id}-previous-${rand()}`);
        fs.mkdirSync(this.paths.staging, { recursive: true });
        try {
          await this.renameRetry(old, trash);
        } catch {
          return void kept.push({ id, reason: 'it is in use' });
        }
        await discard(trash);
        freed += size;
        removed.push(id);
      });
    }
    this.cleanStaging();
    return { freed, removed, kept };
  }

  /** Strictly read-only: no repairs, no writes, no network. */
  async health(opts: { fresh?: boolean; format?: boolean } = {}) {
    const [use, space, format] = await Promise.all([this.diskUse(opts.fresh === true), driveSpace(this.paths.root), opts.format ? driveFormat(this.paths.root) : null]);
    const { apps, data, rollback, catalog } = use.sums;
    const otherSystems = use.others.reduce((n, o) => n + o.bytes, 0);
    const advice = formatAdvice(format, this.paths.root, this.platform, this.env);
    const appResults = this.healthFolders().map((id) => this.appHealth(id));
    const installedViews = this.listApps().filter((a) => a.installed);
    const external = installedViews.filter((a) => isExternalReference(a.installed!.manifest)).map((a) => a.manifest.id);
    const escaping = installedViews.filter((a) => a.installed!.method !== 'reference' && a.appDir && !isInside(this.paths.root, a.appDir)).map((a) => a.manifest.id);
    const checks = [
      { id: 'root', ok: true, label: 'Self-contained root', detail: this.paths.root },
      {
        id: 'inside',
        ok: escaping.length === 0,
        label: 'Every install lives inside the root',
        detail: escaping.length ? `Outside: ${escaping.join(', ')}` : `${installedViews.length} installed app(s), all under ${path.basename(this.paths.apps)}/`,
      },
      {
        id: 'external',
        ok: external.length === 0,
        label: 'No external folder references',
        detail: external.length ? `References outside the root won't travel with it: ${external.join(', ')}` : 'Nothing points outside the root',
      },
      { id: 'registry', ok: true, label: 'No registry or system-folder writes by VibeKey', detail: `State lives in config.json, ${path.basename(this.paths.apps)}/, Data/ and Catalog/ only` },
      {
        id: 'token',
        ok: true,
        label: 'GitHub token never stored',
        detail: 'Read from GITHUB_TOKEN / gh at runtime and sent only to api.github.com; never written to disk',
      },
    ];
    return {
      root: this.paths.root,
      appsDir: path.basename(this.paths.apps),
      platform: this.platform,
      node: process.version,
      installedCount: installedViews.length,
      healthy: appResults.every((a) => a.ok),
      apps: appResults,
      bytes: { apps, data, rollback, otherSystems, total: apps + data + rollback + catalog + otherSystems },
      space: this.spaceItems(use),
      otherSystems: use.others,
      /** `format` only when asked for: finding it out starts a program of the system. */
      drive: space && { ...space, ...(format ? { format: formatName(format) } : {}), ...(advice ? { advice } : {}) },
      portable: checks.every((c) => c.ok),
      checks,
      rate: this.github.rate,
      catalogErrors: this.catalogCache.errors,
    };
  }

  // ───────────────────────── other systems & profiles ─────────────────────────

  private wanted(list: { id: string; name: string }[]): WantedApps {
    const missing: WantedApps['missing'] = [];
    const unavailable: string[] = [];
    for (const { id, name } of new Map(list.map((a) => [a.id, a])).values()) {
      if (this.getInstalled(id)) continue;
      const m = this.catalogCache.entries.find((e) => e.id === id);
      if (m) missing.push({ id, name: m.name });
      else unavailable.push(name);
    }
    const byName = (a: string, b: string): number => a.localeCompare(b);
    return { missing: missing.sort((a, b) => byName(a.name, b.name)), unavailable: unavailable.sort(byName) };
  }

  /** What this drive has installed for Windows or a Mac, whichever this is not, and what of that is not here. */
  elsewhere(): WantedApps & { systems: string[] } {
    const systems: string[] = [];
    const found: PackageManifest[] = [];
    for (const [dir, system] of Object.entries(APPS_DIRS)) {
      if (dir === path.basename(this.paths.apps)) continue;
      const base = path.join(this.paths.root, dir);
      let names: string[];
      try {
        names = fs.readdirSync(base, { withFileTypes: true }).filter((d) => d.isDirectory() && !d.name.startsWith('.')).map((d) => d.name);
      } catch {
        continue; // this drive has never been used there
      }
      const apps = names.map((n) => readInstalled(path.join(base, n))).filter((i) => i !== null);
      if (apps.length) systems.push(system);
      found.push(...apps.map((i) => i.manifest));
    }
    // Java and the like come along with the apps that need them, and not every system needs the same ones.
    const needed = new Set(found.flatMap((m) => m.needs ?? []));
    return { systems, ...this.wanted(found.filter((m) => !needed.has(m.id))) };
  }

  exportProfile() {
    const installed = this.listApps()
      .filter((a) => a.installed)
      .map((a) => ({ id: a.manifest.id, name: a.manifest.name, version: a.installed!.version, type: a.installed!.type }));
    const userManifests: unknown[] = [];
    try {
      for (const f of fs.readdirSync(this.paths.userCatalog).filter((n) => n.endsWith('.json') && !isAppleDouble(n))) {
        userManifests.push(JSON.parse(fs.readFileSync(path.join(this.paths.userCatalog, f), 'utf8')));
      }
    } catch {
      /* none */
    }
    return {
      format: 'vibekey-profile' as const,
      version: 1 as const,
      exportedAt: new Date().toISOString(),
      config: { pinned: this.config.pinned, catalogs: this.config.catalogs },
      installed,
      userManifests,
    };
  }

  async importProfile(profile: unknown, opts: { install?: boolean; onProgress?: (id: string, p: Progress) => void } = {}) {
    const p = profile as Partial<ReturnType<Engine['exportProfile']>> | null;
    if (!p || p.format !== 'vibekey-profile' || p.version !== 1) throw new Error('Not a VibeKey profile (format "vibekey-profile" v1)');
    const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
    const added: string[] = [];
    const kept: string[] = [];
    const rejected: string[] = [];
    for (const raw of list(p.userManifests)) {
      try {
        const m = assertManifest(raw);
        const mine = readJson(path.join(this.paths.userCatalog, `${m.id}.json`));
        // An entry of the same name may have been edited here; a profile must not undo that.
        if (mine !== undefined && !isDeepStrictEqual(validateManifest(mine).manifest, m)) kept.push(m.id);
        else added.push(this.addManifest(m).id);
      } catch (e) {
        rejected.push((e as Error).message);
      }
    }
    const pins = list(p.config?.pinned).filter((x): x is string => typeof x === 'string');
    const current = loadConfig(this.paths);
    const catalogs = Object.fromEntries(Object.entries(p.config?.catalogs ?? {}).filter(([, on]) => typeof on === 'boolean'));
    this.config = { ...current, pinned: [...new Set([...current.pinned, ...pins])], catalogs: { ...current.catalogs, ...catalogs } };
    saveConfig(this.paths, this.config);
    this.catalogCache = this.readCatalog();
    const listed = list(p.installed).flatMap((i) => {
      const { id, name } = (i ?? {}) as { id?: unknown; name?: unknown };
      return typeof id === 'string' ? [{ id, name: typeof name === 'string' ? name : id }] : [];
    });
    const wanted = this.wanted(listed);
    const missing = wanted.missing.map((a) => a.id);
    const installedNow: string[] = [];
    const failed: string[] = [];
    if (opts.install) {
      for (const id of missing) {
        try {
          await this.install(id, (pr) => opts.onProgress?.(id, pr));
          installedNow.push(id);
        } catch (e) {
          failed.push(`${id}: ${(e as Error).message}`);
        }
      }
    }
    return { manifestsAdded: added, manifestsKept: kept, rejected, missing, unavailable: wanted.unavailable, installed: installedNow, failed };
  }
}

/** Find a file under `dir` matching a (possibly `**`) glob relative path. Returns the absolute path. */
export function findByGlob(dir: string, pattern: string): string | null {
  if (!hasGlob(pattern)) {
    const p = resolveInside(dir, pattern, 'launch.path');
    return fs.existsSync(p) ? p : null;
  }
  const re = globToRegExp(pattern);
  const bundle = isAppBundle(pattern);
  const walk = (d: string, rel: string): string | null => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return null;
    }
    entries = entries.filter((e) => !isAppleDouble(e.name) && e.name !== '.DS_Store');
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      if ((bundle ? e.isDirectory() : e.isFile()) && re.test(rel ? `${rel}/${e.name}` : e.name)) return path.join(d, e.name);
    }
    for (const e of entries) {
      if (!e.isDirectory() || e.name === '.git' || e.name === 'node_modules' || (bundle && isAppBundle(e.name))) continue;
      const hit = walk(path.join(d, e.name), rel ? `${rel}/${e.name}` : e.name);
      if (hit) return hit;
    }
    return null;
  };
  return walk(dir, '');
}

/** A macOS application is a folder whose name ends in `.app`. */
export function isAppBundle(p: string): boolean {
  return /\.app$/i.test(p);
}

/** Problems that go away when the app is installed again; a folder that moved or a path that escapes does not. */
const REPAIRABLE = new Set<HealthProblem['kind']>(['state', 'launch-target', 'model']);

/** False for a link to a web page or to a folder of the person's own, of which VibeKey holds no copy. */
const installsFiles = (m: PackageManifest): boolean => m.type !== 'local-app' || m.mode === 'copy';

/** When the newest file at or under `p` was written; 0 when there is none. */
function newestIn(p: string): number {
  const st = fs.statSync(p, { throwIfNoEntry: false });
  if (!st) return 0;
  return st.isDirectory() ? Math.max(0, ...fs.readdirSync(p).map((n) => newestIn(path.join(p, n)))) : st.mtimeMs;
}

/**
 * Copy the files of a damaged app that its fresh copy does not have: settings and work kept beside the program. With
 * `unknown` nobody can say which version they are from, and a stray older program must not end up next to the new one.
 */
function carryOver(from: string, to: string, unknown: boolean): void {
  for (const e of fs.existsSync(from) ? fs.readdirSync(from, { withFileTypes: true }) : []) {
    const src = path.join(from, e.name);
    const dst = path.join(to, e.name);
    const there = fs.statSync(dst, { throwIfNoEntry: false });
    if (isAppleDouble(e.name)) continue;
    if (e.isDirectory()) {
      if (isAppBundle(e.name)) continue; // sealed by its maker; a file too many breaks the seal
      if (!there) fs.mkdirSync(dst);
      if (!there || there.isDirectory()) carryOver(src, dst, unknown);
    } else if (e.isFile() && !there && !(unknown && /\.(exe|dll|com|cmd|bat|msi|jar|node|pyd|so|dylib)$/i.test(e.name))) {
      fs.copyFileSync(src, dst);
    }
  }
}

/** The contents of a JSON file, or undefined when there is none; one that cannot be read counts as empty. */
function readJson(file: string): unknown {
  if (!fs.existsSync(file)) return undefined;
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function isFile(p: string): boolean {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function isDirectory(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/** Windows lets a folder move while a program in it runs, but not a running program be opened for writing. */
function hasRunningProgram(dir: string): boolean {
  if (process.platform !== 'win32') return false;
  return fs.readdirSync(dir, { withFileTypes: true }).some((e) => {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) return hasRunningProgram(full);
    if (!e.isFile() || !/\.exe$/i.test(e.name)) return false;
    try {
      fs.closeSync(fs.openSync(full, 'r+'));
      return false;
    } catch (err) {
      return (err as NodeJS.ErrnoException).code === 'EBUSY';
    }
  });
}

/** Persist entries that leave the app folder, either by their spelling or through a link/junction. */
function persistProblems(appRoot: string, persist: unknown): HealthProblem[] {
  if (!Array.isArray(persist)) return [];
  const problems: HealthProblem[] = [];
  for (const rel of persist) {
    if (typeof rel !== 'string') continue;
    let escapes: boolean;
    try {
      escapes = leavesViaLink(appRoot, resolveInside(appRoot, rel, 'persist'));
    } catch {
      escapes = true;
    }
    if (escapes) problems.push({ kind: 'persist', message: `persist path "${rel}" escapes the app folder` });
  }
  return problems;
}

/** Follow the deepest existing part of `target` and see whether it really lives under `base`. */
function leavesViaLink(base: string, target: string): boolean {
  for (let p = target; p !== path.resolve(base) && p !== path.dirname(p); p = path.dirname(p)) {
    if (!fs.existsSync(p)) continue;
    return !isInside(fs.realpathSync.native(base), fs.realpathSync.native(p));
  }
  return false;
}
