import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

export interface GhAsset {
  name: string;
  size: number;
  browser_download_url: string;
  digest?: string | null;
  content_type?: string;
}
export interface GhRelease {
  tag_name: string;
  name?: string | null;
  prerelease: boolean;
  draft?: boolean;
  html_url?: string;
  published_at?: string | null;
  zipball_url?: string;
  assets: GhAsset[];
}
export interface GhRepo {
  full_name: string;
  description: string | null;
  default_branch: string;
  license: { spdx_id: string | null; name?: string } | null;
  archived: boolean;
  html_url: string;
  language: string | null;
  topics?: string[];
  stargazers_count?: number;
  pushed_at?: string;
}
export interface GhContentEntry {
  name: string;
  path: string;
  type: 'file' | 'dir' | string;
}

export class GithubError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly rateLimited = false,
  ) {
    super(message);
    this.name = 'GithubError';
  }
}

export interface RateInfo {
  limit?: number;
  remaining?: number;
  resetAt?: string;
  authenticated: boolean;
}

export interface GithubOptions {
  apiBase?: string;
  /** Static token, or undefined to auto-resolve (GITHUB_TOKEN, GH_TOKEN, `gh auth token`). */
  token?: string | null;
  /** Disable the `gh auth token` fallback (tests, locked-down machines). */
  noGhFallback?: boolean;
  cacheFile?: string;
  /** Give up on a download after this long without a single byte (ms). */
  stallMs?: number;
  fetchImpl?: typeof fetch;
  env?: NodeJS.ProcessEnv;
}

interface CacheEntry {
  etag: string;
  body: unknown;
}

const MAX_CACHED_BYTES = 512 * 1024;

export class GithubClient {
  readonly apiBase: string;
  private readonly fetchImpl: typeof fetch;
  private readonly env: NodeJS.ProcessEnv;
  private cache = new Map<string, CacheEntry>();
  private tokenPromise?: Promise<string | undefined>;
  private inFlight = 0;
  private cacheDirty = false;
  stats = { requests: 0, notModified: 0 };
  rate: RateInfo = { authenticated: false };

  constructor(private readonly opts: GithubOptions = {}) {
    this.env = opts.env ?? process.env;
    this.apiBase = (opts.apiBase ?? this.env.VIBEKEY_GITHUB_API ?? 'https://api.github.com').replace(/\/+$/, '');
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.loadCache();
  }

  private loadCache(): void {
    if (!this.opts.cacheFile) return;
    try {
      const raw = JSON.parse(fs.readFileSync(this.opts.cacheFile, 'utf8')) as Record<string, CacheEntry>;
      for (const [k, v] of Object.entries(raw)) if (v && typeof v.etag === 'string') this.cache.set(k, v);
    } catch {
      /* no cache yet */
    }
  }

  private saveCache(): void {
    if (!this.opts.cacheFile) return;
    try {
      fs.mkdirSync(path.dirname(this.opts.cacheFile), { recursive: true });
      const tmp = `${this.opts.cacheFile}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(Object.fromEntries(this.cache)));
      fs.renameSync(tmp, this.opts.cacheFile);
    } catch {
      /* cache is best-effort */
    }
  }

  /** Token precedence: explicit option > GITHUB_TOKEN > GH_TOKEN > `gh auth token`. Never persisted. */
  private resolveToken(): Promise<string | undefined> {
    this.tokenPromise ??= (async () => {
      if (this.opts.token !== undefined) return this.opts.token ?? undefined;
      const fromEnv = this.env.GITHUB_TOKEN || this.env.GH_TOKEN;
      if (fromEnv) return fromEnv;
      if (this.opts.noGhFallback || this.env.VIBEKEY_NO_GH_TOKEN === '1') return undefined;
      return new Promise<string | undefined>((resolve) => {
        execFile('gh', ['auth', 'token'], { timeout: 5000, windowsHide: true }, (err, stdout) => {
          const t = err ? '' : stdout.trim();
          resolve(t || undefined);
        });
      });
    })();
    return this.tokenPromise;
  }

  private async headers(url: string, extra: Record<string, string> = {}): Promise<Record<string, string>> {
    const h: Record<string, string> = { 'user-agent': 'VibeKey-portable-launcher', ...extra };
    // Only ever send the token to the GitHub API origin itself.
    if (new URL(url).origin === new URL(this.apiBase).origin) {
      const token = await this.resolveToken();
      if (token) h.authorization = `Bearer ${token}`;
      this.rate.authenticated = !!token;
    }
    return h;
  }

  private noteRate(res: Response): void {
    const num = (n: string | null): number | undefined => (n !== null && n !== '' && !Number.isNaN(Number(n)) ? Number(n) : undefined);
    const limit = num(res.headers.get('x-ratelimit-limit'));
    const remaining = num(res.headers.get('x-ratelimit-remaining'));
    const reset = num(res.headers.get('x-ratelimit-reset'));
    if (limit !== undefined) this.rate.limit = limit;
    if (remaining !== undefined) this.rate.remaining = remaining;
    if (reset !== undefined) this.rate.resetAt = new Date(reset * 1000).toISOString();
  }

  private async errorFor(res: Response, url: string): Promise<GithubError> {
    if (new URL(url).origin !== new URL(this.apiBase).origin) return new GithubError(`Download failed (HTTP ${res.status}) for ${url}`, res.status);
    let detail = '';
    try {
      const j = (await res.json()) as { message?: string };
      detail = j.message ?? '';
    } catch {
      /* ignore */
    }
    const remaining = res.headers.get('x-ratelimit-remaining');
    const limited = res.status === 429 || (res.status === 403 && (remaining === '0' || /rate limit/i.test(detail)));
    if (limited) {
      const reset = res.headers.get('x-ratelimit-reset');
      const when = reset ? ` Resets at ${new Date(Number(reset) * 1000).toLocaleTimeString()}.` : '';
      return new GithubError(`GitHub API rate limit reached.${when} Set GITHUB_TOKEN (or run \`gh auth login\`) for 5,000 requests/hour.`, res.status, true);
    }
    return new GithubError(`GitHub ${res.status} for ${url.replace(this.apiBase, '')}${detail ? `: ${detail}` : ''}`, res.status);
  }

  /** GET JSON with ETag revalidation. 304 responses are served from cache (free against the rate limit). */
  async getJson<T>(apiPath: string): Promise<T> {
    this.inFlight++;
    try {
      return await this.fetchJson<T>(apiPath);
    } finally {
      // The whole cache is one file: write it once when a burst of requests is over, not after each.
      if (--this.inFlight === 0 && this.cacheDirty) {
        this.cacheDirty = false;
        this.saveCache();
      }
    }
  }

  private async fetchJson<T>(apiPath: string): Promise<T> {
    const url = apiPath.startsWith('http') ? apiPath : `${this.apiBase}${apiPath}`;
    const cached = this.cache.get(url);
    const headers = await this.headers(url, {
      accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28',
      ...(cached ? { 'if-none-match': cached.etag } : {}),
    });
    this.stats.requests++;
    const res = await this.fetchImpl(url, { headers, signal: AbortSignal.timeout(30_000) });
    this.noteRate(res);
    if (res.status === 304 && cached) {
      this.stats.notModified++;
      return cached.body as T;
    }
    if (!res.ok) throw await this.errorFor(res, url);
    const text = await res.text();
    const body = JSON.parse(text) as T;
    const etag = res.headers.get('etag');
    if (etag && text.length < MAX_CACHED_BYTES) {
      this.cache.set(url, { etag, body });
      this.cacheDirty = true;
    }
    return body;
  }

  getRepo(repo: string): Promise<GhRepo> {
    return this.getJson<GhRepo>(`/repos/${repo}`);
  }

  /** Latest stable release, or the newest release (incl. prereleases) when `prerelease` is set. null if none. */
  async getLatestRelease(repo: string, prerelease = false): Promise<GhRelease | null> {
    try {
      if (prerelease) {
        const list = await this.getJson<GhRelease[]>(`/repos/${repo}/releases?per_page=10`);
        return list.find((r) => !r.draft) ?? null;
      }
      return await this.getJson<GhRelease>(`/repos/${repo}/releases/latest`);
    } catch (e) {
      if (e instanceof GithubError && e.status === 404) return null;
      throw e;
    }
  }

  /** Some projects publish stable releases that only name, in a small text asset, the build holding the downloads. */
  async followBuildTag(repo: string, release: GhRelease, pointer: string): Promise<GhRelease> {
    const file = release.assets.find((a) => a.name === pointer);
    if (!file) throw new GithubError(`${repo} ${release.tag_name} has no ${pointer} naming its build`, 404);
    const url = file.browser_download_url;
    const res = await this.fetchImpl(url, { headers: await this.headers(url), redirect: 'follow', signal: AbortSignal.timeout(30_000) });
    if (!res.ok) throw await this.errorFor(res, url);
    const tag = (await res.text()).trim();
    if (!/^[A-Za-z0-9._-]{1,100}$/.test(tag)) throw new GithubError(`${repo} ${release.tag_name}: ${pointer} does not hold a release tag`, 422);
    return this.getJson<GhRelease>(`/repos/${repo}/releases/tags/${encodeURIComponent(tag)}`);
  }

  /** The newest file a `sha256sum` list names for `pattern`, whose one `*` is the version. */
  async newestListed(list: string, pattern: string): Promise<{ name: string; url: string; version: string; sha256: string }> {
    const res = await this.fetchImpl(list, { headers: await this.headers(list), redirect: 'follow', signal: AbortSignal.timeout(30_000) });
    if (!res.ok) throw await this.errorFor(res, list);
    const [before, after] = pattern.split('*').map((s) => s.replace(/[.]/g, '\\.'));
    const line = new RegExp(`^([a-f0-9]{64}) [ *](${before}([0-9][0-9.]*)${after})$`);
    const found = (await res.text())
      .split(/\r?\n/)
      .map((l) => line.exec(l))
      .filter((m) => m !== null)
      .map((m) => ({ name: m[2]!, url: new URL(m[2]!, list).href, version: m[3]!, sha256: m[1]! }));
    const newest = found.sort((a, b) => b.version.localeCompare(a.version, 'en', { numeric: true }))[0];
    if (!newest) throw new GithubError(`${list} names no file like ${pattern}`, 404);
    return newest;
  }

  async getCommitSha(repo: string, ref: string): Promise<string> {
    const c = await this.getJson<{ sha: string }>(`/repos/${repo}/commits/${encodeURIComponent(ref)}`);
    return c.sha;
  }

  async listContents(repo: string, dir = ''): Promise<GhContentEntry[]> {
    const r = await this.getJson<GhContentEntry[] | GhContentEntry>(`/repos/${repo}/contents/${dir}`);
    return Array.isArray(r) ? r : [r];
  }

  async getFileText(repo: string, filePath: string): Promise<string | null> {
    try {
      const r = await this.getJson<{ content?: string; encoding?: string }>(`/repos/${repo}/contents/${filePath}`);
      if (r.content && r.encoding === 'base64') return Buffer.from(r.content, 'base64').toString('utf8');
      return null;
    } catch (e) {
      if (e instanceof GithubError && e.status === 404) return null;
      throw e;
    }
  }

  /** Stream a URL to disk, hashing as we go. The auth token is only sent to the API origin. `onStart` learns the size first and may refuse it. */
  async download(
    url: string,
    dest: string,
    opts: { onStart?: (total?: number) => Promise<void>; onProgress?: (received: number, total?: number) => void; signal?: AbortSignal; accept?: string } = {},
  ): Promise<{ size: number; sha256: string }> {
    const headers = await this.headers(url, { accept: opts.accept ?? '*/*' });
    // No limit on the whole transfer: a large file on a slow line is fine as long as data keeps coming.
    const stallMs = this.opts.stallMs ?? 60_000;
    const stalled = new AbortController();
    const timer = setTimeout(() => stalled.abort(new Error(`The download stopped: nothing arrived for ${Math.round(stallMs / 1000)} seconds. Check the connection and try again.`)), stallMs);
    try {
      return await this.receive(url, dest, headers, opts, opts.signal ? AbortSignal.any([opts.signal, stalled.signal]) : stalled.signal, () => timer.refresh());
    } catch (e) {
      throw stalled.signal.aborted ? stalled.signal.reason : e;
    } finally {
      clearTimeout(timer);
    }
  }

  private async receive(
    url: string,
    dest: string,
    headers: Record<string, string>,
    opts: { onStart?: (total?: number) => Promise<void>; onProgress?: (received: number, total?: number) => void },
    signal: AbortSignal,
    onData: () => void,
  ): Promise<{ size: number; sha256: string }> {
    const res = await this.fetchImpl(url, { headers, redirect: 'follow', signal });
    if (!res.ok || !res.body) throw await this.errorFor(res, url);
    const total = Number(res.headers.get('content-length')) || undefined;
    try {
      await opts.onStart?.(total);
    } catch (e) {
      await res.body.cancel().catch(() => undefined);
      throw e;
    }
    const hash = createHash('sha256');
    let received = 0;
    const meter = new Transform({
      transform(chunk: Buffer, _enc, cb) {
        hash.update(chunk);
        received += chunk.length;
        onData();
        opts.onProgress?.(received, total);
        cb(null, chunk);
      },
    });
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    await pipeline(Readable.fromWeb(res.body as never), meter, fs.createWriteStream(dest), { signal });
    return { size: received, sha256: hash.digest('hex') };
  }
}

export function parseRepoInput(input: string): { repo: string } | null {
  const s = input.trim().replace(/\.git$/i, '').replace(/\/+$/, '');
  const m = /^(?:https?:\/\/(?:www\.)?github\.com\/)?([A-Za-z0-9][A-Za-z0-9-]{0,38})\/([A-Za-z0-9._-]{1,100})(?:\/.*)?$/.exec(s);
  if (!m) return null;
  return { repo: `${m[1]}/${m[2]}` };
}
