import { createHash } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

export interface MockAsset {
  name: string;
  data: Buffer;
  /** Override the advertised digest (to simulate tampering). `false` = no digest at all. */
  digest?: string | false;
  /** Override the advertised size (to simulate truncation). */
  size?: number;
}
export interface MockRelease {
  tag: string;
  prerelease?: boolean;
  assets: MockAsset[];
}
export interface MockRepo {
  full_name: string;
  description?: string | null;
  default_branch?: string;
  license?: string | null;
  archived?: boolean;
  topics?: string[];
  releases?: MockRelease[];
  /** root files for /contents (name -> text) */
  files?: Record<string, string>;
  /** ref -> sha */
  commits?: Record<string, string>;
  /** ref|sha|tag -> zipball bytes */
  zipballs?: Record<string, Buffer>;
}

export class MockGithub {
  repos = new Map<string, MockRepo>();
  log: { method: string; url: string; auth?: string; ifNoneMatch?: string }[] = [];
  rateLimited = false;
  failDownloads = false;
  private server?: http.Server;
  base = '';

  add(repo: MockRepo): MockRepo {
    this.repos.set(repo.full_name.toLowerCase(), repo);
    return repo;
  }

  count(re: RegExp): number {
    return this.log.filter((l) => re.test(l.url)).length;
  }

  async start(): Promise<string> {
    this.server = http.createServer((req, res) => this.handle(req, res));
    await new Promise<void>((r) => this.server!.listen(0, '127.0.0.1', r));
    this.base = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    return this.base;
  }

  async stop(): Promise<void> {
    this.server?.closeAllConnections();
    await new Promise<void>((r) => (this.server ? this.server.close(() => r()) : r()));
  }

  private json(req: http.IncomingMessage, res: http.ServerResponse, body: unknown, status = 200): void {
    const text = JSON.stringify(body);
    const etag = `"${createHash('sha1').update(text).digest('hex')}"`;
    const headers: Record<string, string> = { 'content-type': 'application/json', etag, 'x-ratelimit-limit': '60', 'x-ratelimit-remaining': '59', 'x-ratelimit-reset': String(Math.floor(Date.now() / 1000) + 3600) };
    if (status === 200 && req.headers['if-none-match'] === etag) {
      res.writeHead(304, headers);
      res.end();
      return;
    }
    res.writeHead(status, headers);
    res.end(text);
  }

  private releaseJson(repo: MockRepo, r: MockRelease) {
    const [owner, name] = repo.full_name.split('/');
    return {
      tag_name: r.tag,
      prerelease: !!r.prerelease,
      draft: false,
      zipball_url: `${this.base}/repos/${repo.full_name}/zipball/${r.tag}`,
      assets: r.assets.map((a) => ({
        name: a.name,
        size: a.size ?? a.data.length,
        browser_download_url: `${this.base}/download/${owner}/${name}/${r.tag}/${a.name}`,
        ...(a.digest === false ? {} : { digest: a.digest ?? `sha256:${createHash('sha256').update(a.data).digest('hex')}` }),
      })),
    };
  }

  private handle(req: http.IncomingMessage, res: http.ServerResponse): void {
    const url = new URL(req.url ?? '/', this.base);
    this.log.push({ method: req.method ?? 'GET', url: url.pathname + url.search, auth: req.headers.authorization, ifNoneMatch: req.headers['if-none-match'] as string | undefined });
    const send404 = () => this.json(req, res, { message: 'Not Found' }, 404);
    if (this.rateLimited && !url.pathname.startsWith('/download/')) {
      res.writeHead(403, { 'content-type': 'application/json', 'x-ratelimit-remaining': '0', 'x-ratelimit-limit': '60', 'x-ratelimit-reset': String(Math.floor(Date.now() / 1000) + 600) });
      res.end(JSON.stringify({ message: 'API rate limit exceeded for 127.0.0.1.' }));
      return;
    }
    const dl = /^\/download\/([^/]+)\/([^/]+)\/([^/]+)\/(.+)$/.exec(url.pathname);
    if (dl) {
      if (this.failDownloads) {
        res.writeHead(500);
        res.end('boom');
        return;
      }
      const repo = this.repos.get(`${dl[1]}/${dl[2]}`.toLowerCase());
      const asset = repo?.releases?.find((r) => r.tag === decodeURIComponent(dl[3]!))?.assets.find((a) => a.name === decodeURIComponent(dl[4]!));
      if (!asset) return send404();
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': asset.data.length });
      res.end(asset.data);
      return;
    }
    const m = /^\/repos\/([^/]+\/[^/]+)(?:\/(.*))?$/.exec(url.pathname);
    if (!m) return send404();
    const repo = this.repos.get(m[1]!.toLowerCase());
    if (!repo) return send404();
    const rest = m[2] ?? '';
    if (rest === '') {
      return this.json(req, res, {
        full_name: repo.full_name,
        description: repo.description ?? null,
        default_branch: repo.default_branch ?? 'main',
        license: repo.license ? { spdx_id: repo.license } : null,
        archived: !!repo.archived,
        html_url: `https://github.com/${repo.full_name}`,
        language: null,
        topics: repo.topics ?? [],
        stargazers_count: 42,
      });
    }
    if (rest === 'releases/latest') {
      const stable = (repo.releases ?? []).filter((r) => !r.prerelease);
      const latest = stable[0];
      return latest ? this.json(req, res, this.releaseJson(repo, latest)) : send404();
    }
    const tagged = /^releases\/tags\/(.+)$/.exec(rest);
    if (tagged) {
      const r = (repo.releases ?? []).find((x) => x.tag === decodeURIComponent(tagged[1]!));
      return r ? this.json(req, res, this.releaseJson(repo, r)) : send404();
    }
    if (rest === 'releases') return this.json(req, res, (repo.releases ?? []).map((r) => this.releaseJson(repo, r)));
    const commit = /^commits\/(.+)$/.exec(rest);
    if (commit) {
      const sha = repo.commits?.[decodeURIComponent(commit[1]!)];
      return sha ? this.json(req, res, { sha }) : send404();
    }
    const zip = /^zipball\/(.+)$/.exec(rest);
    if (zip) {
      const data = repo.zipballs?.[decodeURIComponent(zip[1]!)];
      if (!data) return send404();
      res.writeHead(200, { 'content-type': 'application/zip', 'content-length': data.length });
      res.end(data);
      return;
    }
    const contents = /^contents\/?(.*)$/.exec(rest);
    if (contents) {
      const p = decodeURIComponent(contents[1]!);
      const files = repo.files ?? {};
      if (p === '') return this.json(req, res, Object.keys(files).map((n) => ({ name: n.replace(/\/$/, ''), path: n, type: n.endsWith('/') ? 'dir' : 'file' })));
      if (p in files && String(req.headers.accept).includes('raw')) {
        res.writeHead(200, { 'content-type': 'application/vnd.github.raw' });
        res.end(files[p]);
        return;
      }
      if (p in files) return this.json(req, res, { name: p, path: p, type: 'file', encoding: 'base64', content: Buffer.from(files[p]!).toString('base64') });
      return send404();
    }
    return send404();
  }
}
