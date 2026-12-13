import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Engine, type EngineOptions } from '../../src/core/engine.js';
import { GithubClient } from '../../src/core/github.js';
import type { PackageManifest } from '../../src/core/manifest.js';
import { appsDirName } from '../../src/core/paths.js';
import type { MockGithub } from './mockgithub.js';

/** Where installs land on the machine running the tests. */
export const APPS = appsDirName();

const made: string[] = [];

export function tmpDir(prefix = 'vibekey-test-'): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  made.push(d);
  return d;
}

export function cleanupTmp(): void {
  for (const d of made.splice(0)) fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}

/** Create a portable root whose only enabled catalog is `entries` (the bundled starter is disabled). */
export function makeRoot(entries: unknown[] = [], extraConfig: Record<string, unknown> = {}): string {
  const root = tmpDir();
  fs.mkdirSync(path.join(root, 'Catalog'), { recursive: true });
  fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({ version: 1, catalogs: { starter: false, mine: false, 'examples-ben-vibe': false, test: true }, ...extraConfig }));
  fs.writeFileSync(path.join(root, 'Catalog', 'test.json'), JSON.stringify({ name: 'test', entries }));
  return root;
}

export function makeEngine(root: string, mock?: MockGithub, opts: Partial<EngineOptions> = {}): Engine {
  const github = new GithubClient({
    apiBase: mock?.base ?? 'http://127.0.0.1:9',
    token: null,
    noGhFallback: true,
    cacheFile: path.join(root, 'Data', '.vibekey', 'cache', 'etags.json'),
  });
  return new Engine({ root, github, renameRetryMs: 25, modelPlaces: [], ...opts });
}

export const releaseManifest = (over: Record<string, unknown> = {}): PackageManifest =>
  ({
    id: 'tool',
    name: 'Tool',
    description: 'A test tool',
    category: 'AI & Dev',
    type: 'github-release',
    repo: 'acme/tool',
    asset: { pattern: 'tool-*-win-x64.zip' },
    launch: { kind: 'exe', path: 'tool.exe' },
    ...over,
  }) as PackageManifest;
