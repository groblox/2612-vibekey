import fs from 'node:fs';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { GithubClient, GithubError, parseRepoInput } from '../src/core/github.js';
import { cleanupTmp, tmpDir } from './helpers/env.js';
import { MockGithub } from './helpers/mockgithub.js';

const mock = new MockGithub();
beforeAll(async () => {
  await mock.start();
});
afterAll(() => mock.stop());
afterEach(() => {
  cleanupTmp();
  mock.log.length = 0;
  mock.rateLimited = false;
  mock.repos.clear();
});

const mk = (o: ConstructorParameters<typeof GithubClient>[0] = {}) => new GithubClient({ apiBase: mock.base, token: null, noGhFallback: true, ...o });

describe('GithubClient', () => {
  it('revalidates with ETags: the second call is a free 304 served from cache', async () => {
    mock.add({ full_name: 'acme/tool', releases: [{ tag: 'v1', assets: [] }] });
    const gh = mk();
    const first = await gh.getLatestRelease('acme/tool');
    const second = await gh.getLatestRelease('acme/tool');
    expect(first?.tag_name).toBe('v1');
    expect(second).toEqual(first);
    expect(gh.stats).toEqual({ requests: 2, notModified: 1 });
    expect(mock.log[1]?.ifNoneMatch).toBeTruthy();
  });

  it('persists the ETag cache across processes (portable Data/.vibekey/cache)', async () => {
    mock.add({ full_name: 'acme/tool', releases: [{ tag: 'v1', assets: [] }] });
    const cacheFile = path.join(tmpDir(), 'cache', 'etags.json');
    await mk({ cacheFile }).getLatestRelease('acme/tool');
    expect(fs.existsSync(cacheFile)).toBe(true);
    const fresh = mk({ cacheFile });
    await fresh.getLatestRelease('acme/tool');
    expect(fresh.stats.notModified).toBe(1);
  });

  it('refetches when the release changes', async () => {
    const repo = mock.add({ full_name: 'acme/tool', releases: [{ tag: 'v1', assets: [] }] });
    const gh = mk();
    await gh.getLatestRelease('acme/tool');
    repo.releases = [{ tag: 'v2', assets: [] }];
    expect((await gh.getLatestRelease('acme/tool'))?.tag_name).toBe('v2');
    expect(gh.stats.notModified).toBe(0);
  });

  it('sends an explicit token only to the API origin, never to download hosts', async () => {
    mock.add({ full_name: 'acme/tool', releases: [{ tag: 'v1', assets: [{ name: 'a.zip', data: Buffer.from('x') }] }] });
    const gh = mk({ token: 'sekrit' });
    const rel = await gh.getLatestRelease('acme/tool');
    expect(mock.log[0]?.auth).toBe('Bearer sekrit');
    // A different origin (localhost vs 127.0.0.1) must not receive the token.
    const other = rel!.assets[0]!.browser_download_url.replace('127.0.0.1', 'localhost');
    await gh.download(other, path.join(tmpDir(), 'out.zip'));
    expect(mock.log.at(-1)?.auth).toBeUndefined();
  });

  it('reads GITHUB_TOKEN from the environment', async () => {
    mock.add({ full_name: 'acme/tool' });
    const gh = new GithubClient({ apiBase: mock.base, noGhFallback: true, env: { GITHUB_TOKEN: 'envtok' } });
    await gh.getRepo('acme/tool');
    expect(mock.log[0]?.auth).toBe('Bearer envtok');
    expect(gh.rate.authenticated).toBe(true);
  });

  it('works unauthenticated by default and records rate-limit headers', async () => {
    mock.add({ full_name: 'acme/tool' });
    const gh = mk();
    await gh.getRepo('acme/tool');
    expect(mock.log[0]?.auth).toBeUndefined();
    expect(gh.rate).toMatchObject({ limit: 60, remaining: 59, authenticated: false });
  });

  it('turns rate limiting into an actionable error', async () => {
    mock.add({ full_name: 'acme/tool' });
    mock.rateLimited = true;
    await expect(mk().getRepo('acme/tool')).rejects.toSatisfy((e: unknown) => e instanceof GithubError && e.rateLimited && /GITHUB_TOKEN/.test(e.message));
  });

  it('returns null for repos without releases, and throws for missing repos', async () => {
    mock.add({ full_name: 'acme/none', releases: [] });
    const gh = mk();
    expect(await gh.getLatestRelease('acme/none')).toBeNull();
    await expect(gh.getRepo('acme/missing')).rejects.toMatchObject({ status: 404 });
  });

  it('can list prereleases when asked', async () => {
    mock.add({ full_name: 'acme/tool', releases: [{ tag: 'v2-rc1', prerelease: true, assets: [] }, { tag: 'v1', assets: [] }] });
    expect((await mk().getLatestRelease('acme/tool', true))?.tag_name).toBe('v2-rc1');
    expect((await mk().getLatestRelease('acme/tool', false))?.tag_name).toBe('v1');
  });

  it('downloads with progress and a SHA-256', async () => {
    const data = Buffer.alloc(100_000, 7);
    mock.add({ full_name: 'acme/tool', releases: [{ tag: 'v1', assets: [{ name: 'big.bin', data }] }] });
    const gh = mk();
    const rel = await gh.getLatestRelease('acme/tool');
    const dest = path.join(tmpDir(), 'big.bin');
    let last = 0;
    const r = await gh.download(rel!.assets[0]!.browser_download_url, dest, { onProgress: (n) => (last = n) });
    expect(r.size).toBe(100_000);
    expect(last).toBe(100_000);
    expect(r.sha256).toBe(rel!.assets[0]!.digest!.slice(7));
    expect(fs.readFileSync(dest).equals(data)).toBe(true);
  });
});

describe('parseRepoInput', () => {
  it.each([
    ['owner/repo', 'owner/repo'],
    ['https://github.com/owner/repo', 'owner/repo'],
    ['https://github.com/owner/repo.git', 'owner/repo'],
    ['https://www.github.com/owner/repo/tree/main/src', 'owner/repo'],
    ['  owner/my.repo_1/ ', 'owner/my.repo_1'],
  ])('parses %s', (input, repo) => {
    expect(parseRepoInput(input)?.repo).toBe(repo);
  });
  it.each(['', 'justaword', 'https://gitlab.com/a/b', '../etc/passwd', 'a b/c'])('rejects %j', (input) => {
    expect(parseRepoInput(input)).toBeNull();
  });
});
