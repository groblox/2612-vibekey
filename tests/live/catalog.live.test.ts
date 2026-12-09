// Live, READ-ONLY verification of the starter catalog against the real GitHub API.
// Run with:  npm run test:live      (uses GITHUB_TOKEN / `gh auth token` if available to avoid rate limits)
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { runCli } from '../../src/cli.js';
import { Engine } from '../../src/core/engine.js';
import { matchAsset } from '../../src/core/glob.js';
import { GithubClient } from '../../src/core/github.js';
import { assertManifest } from '../../src/core/manifest.js';
import { programDir } from '../../src/core/paths.js';
import { cleanupTmp, tmpDir } from '../helpers/env.js';

afterAll(cleanupTmp);

const entries = (JSON.parse(fs.readFileSync(path.join(programDir(), 'Catalog', 'starter.json'), 'utf8')) as { entries: unknown[] }).entries.map(assertManifest);
const gh = new GithubClient({});

describe('starter catalog vs. live GitHub API', () => {
  it('has 12 entries', () => {
    expect(entries).toHaveLength(12);
  });

  for (const m of entries) {
    if (m.type === 'local-app') continue;
    it(`${m.id} (${m.repo}) is a real, active repo whose release/asset resolves`, async () => {
      const repo = await gh.getRepo(m.repo);
      expect(repo.full_name.toLowerCase()).toBe(m.repo.toLowerCase());
      expect(repo.archived, 'repo is archived').toBe(false);
      expect(repo.pushed_at && Date.now() - Date.parse(repo.pushed_at) < 400 * 24 * 3600 * 1000, 'repo active in the last ~13 months').toBe(true);
      const spdx = repo.license?.spdx_id;
      if (spdx && spdx !== 'NOASSERTION' && m.license) expect(spdx.split('-').slice(0, 2).join('-'), 'license family').toBe(m.license.split('-').slice(0, 2).join('-'));

      const release = await gh.getLatestRelease(m.repo);
      expect(release, 'has a published release').not.toBeNull();
      if (m.type === 'github-release') {
        const r = matchAsset(release!.assets, m.asset.pattern, m.asset.exclude);
        expect(r.error).toBeUndefined();
        expect(r.matches).toHaveLength(1);
        expect(r.asset!.size).toBeGreaterThan(100_000);
        expect(r.asset!.name).toMatch(/\.(zip|exe)$/i);
        expect(r.asset!.browser_download_url).toMatch(/^https:\/\/github\.com\//);
      }
    });
  }

  it('`vibekey check-updates --catalog` resolves every starter entry (exit code 0)', async () => {
    const root = tmpDir();
    const out: string[] = [];
    const code = await runCli(['--root', root, 'check-updates', '--catalog', '--json'], { out: (l) => out.push(l), err: () => undefined });
    const { results } = JSON.parse(out.join('\n')) as { results: { id: string; resolved: boolean; latest?: string; assetName?: string; error?: string }[] };
    expect(results.filter((r) => !r.resolved)).toEqual([]);
    expect(results).toHaveLength(12);
    expect(code).toBe(0);
    // read-only: nothing was installed
    expect(new Engine({ root }).listApps().filter((a) => a.installed)).toEqual([]);
    console.log(results.map((r) => `${r.id.padEnd(15)} ${String(r.latest).padEnd(12)} ${r.assetName ?? '(repo archive)'}`).join('\n'));
  });
});
