// Live, READ-ONLY verification of the starter catalog against the real GitHub API.
// Run with:  npm run test:live      (uses GITHUB_TOKEN / `gh auth token` if available to avoid rate limits)
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { runCli } from '../../src/cli.js';
import { Engine } from '../../src/core/engine.js';
import { matchAsset } from '../../src/core/glob.js';
import { GithubClient } from '../../src/core/github.js';
import { assertManifest, forPlatform, type PackageManifest } from '../../src/core/manifest.js';
import { programDir } from '../../src/core/paths.js';
import { cleanupTmp, tmpDir } from '../helpers/env.js';

afterAll(cleanupTmp);

const entries = (JSON.parse(fs.readFileSync(path.join(programDir(), 'Catalog', 'starter.json'), 'utf8')) as { entries: unknown[] }).entries.map(assertManifest);
const gh = new GithubClient({});

const TARGETS = [['win32', 'x64'], ['darwin', 'arm64'], ['darwin', 'x64']] as const;
const here = entries.filter((m) => forPlatform(m));

describe('starter catalog vs. live GitHub API', () => {
  it('has 36 entries', () => {
    expect(entries).toHaveLength(36);
  });

  const checkRepo = async (m: PackageManifest, license: boolean) => {
    if (m.type === 'local-app' || m.type === 'download' || m.type === 'download-list') return null;
    const repo = await gh.getRepo(m.repo);
    expect(repo.full_name.toLowerCase()).toBe(m.repo.toLowerCase());
    expect(repo.archived, 'repo is archived').toBe(false);
    expect(repo.pushed_at && Date.now() - Date.parse(repo.pushed_at) < 400 * 24 * 3600 * 1000, 'repo active in the last ~13 months').toBe(true);
    const spdx = repo.license?.spdx_id;
    if (license && spdx && spdx !== 'NOASSERTION' && m.license) expect(spdx.split('-').slice(0, 2).join('-'), 'license family').toBe(m.license.split(' ')[0]!.split('-').slice(0, 2).join('-'));
    const release = await gh.getLatestRelease(m.repo);
    expect(release, 'has a published release').not.toBeNull();
    return release!;
  };

  for (const base of entries) {
    for (const [platform, arch] of TARGETS) {
      const m = forPlatform(base, platform, arch);
      if (!m || m.type === 'local-app') continue;
      if (m.type === 'download') {
        it(`${m.id} on ${platform}-${arch}: the pinned download is still there`, async () => {
          const res = await fetch(m.url, { method: 'HEAD', redirect: 'follow' });
          expect(res.status, m.url).toBe(200);
          expect(Number(res.headers.get('content-length'))).toBeGreaterThan(100_000);
          for (const s of m.models ?? []) {
            const model = await fetch(s.url, { method: 'HEAD', redirect: 'follow' });
            expect(model.status, s.url).toBe(200);
            expect(Number(model.headers.get('content-length')), s.name).toBe(s.size);
          }
        });
        continue;
      }
      if (m.type === 'download-list') {
        it(`${m.id} on ${platform}-${arch}: the list names a build that is there`, async () => {
          const f = await gh.newestListed(m.list, m.asset.pattern);
          const res = await fetch(f.url, { method: 'HEAD' });
          expect(res.status, f.url).toBe(200);
          expect(Number(res.headers.get('content-length'))).toBeGreaterThan(100_000);
        });
        continue;
      }
      it(`${m.id} on ${platform}-${arch}: ${m.repo} is active and its release/asset resolves`, async () => {
        // A platform can come from another repo (FFmpeg); the listed license describes the program, not that repo.
        const release = await checkRepo(m, m.repo === (base as { repo?: string }).repo);
        if (m.type === 'github-installer') {
          const script = path.join(tmpDir(), path.posix.basename(m.script));
          const url = `${gh.apiBase}/repos/${m.repo}/contents/${m.script}?ref=${encodeURIComponent(release!.tag_name)}`;
          const got = await gh.download(url, script, { accept: 'application/vnd.github.raw' });
          expect(got.size, `${m.script} at ${release!.tag_name}`).toBeGreaterThan(10_000);
          return;
        }
        if (m.type !== 'github-release') return;
        const build = m.asset.buildTagAsset ? await gh.followBuildTag(m.repo, release!, m.asset.buildTagAsset) : release!;
        const r = matchAsset(build.assets, m.asset.pattern, m.asset.exclude);
        expect(r.error).toBeUndefined();
        expect(r.matches).toHaveLength(1);
        expect(r.asset!.size).toBeGreaterThan(100_000);
        expect(r.asset!.browser_download_url).toMatch(/^https:\/\/github\.com\//);
      });
    }
  }

  it('`vibekey check-updates --catalog` resolves every entry offered here (exit code 0)', async () => {
    const root = tmpDir();
    // Only the public catalog: one of the personal projects is a private repository.
    fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({ version: 1, catalogs: { mine: false } }));
    const out: string[] = [];
    const code = await runCli(['--root', root, 'check-updates', '--catalog', '--json'], { out: (l) => out.push(l), err: () => undefined });
    const { results } = JSON.parse(out.join('\n')) as { results: { id: string; resolved: boolean; latest?: string; assetName?: string; error?: string }[] };
    expect(results.filter((r) => !r.resolved)).toEqual([]);
    expect(results).toHaveLength(here.length);
    expect(code).toBe(0);
    // read-only: nothing was installed
    expect(new Engine({ root }).listApps().filter((a) => a.installed)).toEqual([]);
    console.log(results.map((r) => `${r.id.padEnd(15)} ${String(r.latest).padEnd(12)} ${r.assetName ?? '(repo archive)'}`).join('\n'));
  });
});
