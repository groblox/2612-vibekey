import fs from 'node:fs';
import path from 'node:path';
import { chromium, expect as pw, type Browser, type Page } from '@playwright/test';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CATEGORIES } from '../../src/core/manifest.js';
import type { Spawner } from '../../src/core/proc.js';
import { startServer, type RunningServer } from '../../src/server/server.js';
import { APPS, cleanupTmp, makeEngine, tmpDir } from '../helpers/env.js';
import { MockGithub } from '../helpers/mockgithub.js';
import { makeZip } from '../helpers/zip.js';
import { assertManifest, forPlatform } from '../../src/core/manifest.js';
import { programDir } from '../../src/core/paths.js';

const mock = new MockGithub();
let srv: RunningServer;
let browser: Browser;
let root: string;
const launched: { file: string; args: string[] }[] = [];
const shots = path.resolve('test-results');
/** The shipped entries (starter and my tools) that have a build for the machine running the test. */
const HERE = ['starter.json', 'mine.json']
  .flatMap((f) => (JSON.parse(fs.readFileSync(path.join(programDir(), 'Catalog', f), 'utf8')) as { entries: unknown[] }).entries)
  .map(assertManifest)
  .filter((m) => forPlatform(m));
const STARTER = HERE.length;
const KIT = HERE.filter((m) => m.tags?.includes('power-kit'));

async function launchBrowser(): Promise<Browser> {
  try {
    return await chromium.launch({ headless: true });
  } catch {
    return await chromium.launch({ headless: true, channel: 'msedge' }); // Windows always ships Edge (Chromium)
  }
}

beforeAll(async () => {
  await mock.start();
  mock.add({
    full_name: 'me/site',
    description: 'A tiny static site',
    license: 'MIT',
    files: { 'index.html': '<html>' },
    commits: { main: '1'.repeat(40) },
    zipballs: { ['1'.repeat(40)]: makeZip([{ name: 'me-site/' }, { name: 'me-site/index.html', data: '<h1>one</h1>' }]) },
  });
  root = tmpDir(); // fresh portable root: seeded with the real starter catalog
  const spawner: Spawner = (file, args) => (launched.push({ file, args }), undefined);
  srv = await startServer({ engine: makeEngine(root, mock), port: 0, launchCtx: { spawner } });
  browser = await launchBrowser();
  fs.mkdirSync(shots, { recursive: true });
});

afterAll(async () => {
  await browser?.close();
  await srv?.close();
  await mock.stop();
  cleanupTmp();
});

describe('Launcher UI smoke test (headless Chromium)', () => {
  it('renders, filters, searches, adds from GitHub, installs, launches, updates — with zero console/page errors', async () => {
    const page: Page = await browser.newPage({ viewport: { width: 1280, height: 820 } });
    const problems: string[] = [];
    page.on('console', (m) => {
      if (m.type() === 'error' || m.type() === 'warning') problems.push(`console.${m.type()}: ${m.text()}`);
    });
    page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
    page.on('requestfailed', (r) => problems.push(`requestfailed: ${r.url()} ${r.failure()?.errorText}`));
    page.on('response', (r) => {
      if (r.status() >= 400) problems.push(`http ${r.status()}: ${r.url()}`);
    });

    await page.goto(srv.url);
    await expect.poll(() => page.locator('.card').count()).toBe(STARTER);
    expect(await page.title()).toBe('VibeKey');

    // ── sidebar: views + all categories, each populated by the starter catalog
    const views = await page.locator('#nav-views button').allInnerTexts();
    expect(views.map((v) => v.replace(/\s+\d+$/, ''))).toEqual(['Favorites', 'Installed', 'Discover Catalog', 'Power Kit', 'Updates (0)']);
    const catButtons = await page.locator('#nav-cats button').allInnerTexts();
    expect(catButtons.map((c) => c.replace(/\s+\d+$/, ''))).toEqual(['All apps', ...CATEGORIES]);
    for (const cat of CATEGORIES) {
      await page.locator(`#nav-cats button[data-cat="${cat}"]`).click();
      const cats = await page.locator('.card .cat').allInnerTexts();
      expect(cats.length, cat).toBeGreaterThan(0);
      expect(new Set(cats)).toEqual(new Set([cat]));
    }
    await page.locator('#nav-cats button[data-cat="all"]').click();
    expect(await page.locator('.card').count()).toBe(STARTER);

    // ── catalog card content
    const rg = page.locator('.card[data-id="ripgrep"]');
    await pw(rg.locator('h3')).toHaveText('ripgrep');
    await pw(rg.locator('.cat')).toHaveText('AI & Dev');
    await pw(rg.getByRole('button', { name: 'Install' })).toBeVisible();
    expect(await rg.locator('a[data-act="github"]').getAttribute('href')).toBe('https://github.com/BurntSushi/ripgrep');

    // ── views
    for (const [view, expected] of [['favorites', 0], ['installed', 0], ['updates', 0], ['discover', STARTER]] as const) {
      await page.locator(`#nav-views button[data-view="${view}"]`).click();
      expect(await page.locator('.card').count(), view).toBe(expected);
      if (expected === 0) await pw(page.locator('#empty')).toBeVisible();
    }

    // ── instant search with the "/" shortcut
    await page.locator('body').click({ position: { x: 700, y: 400 } });
    await page.keyboard.press('/');
    await pw(page.locator('#search')).toBeFocused();
    await page.keyboard.type('gitignore'); // only ripgrep's description says it; macOS also lists ripgrep-all
    expect(await page.locator('.card').count()).toBe(1);
    await page.locator('#search').fill('audio');
    const audio = await page.locator('.card .cat').allInnerTexts();
    expect(audio.length).toBeGreaterThanOrEqual(3);
    expect(new Set(audio)).toEqual(new Set(['Audio & Media']));
    await page.locator('#search').fill('zzzz-no-such-app');
    expect(await page.locator('.card').count()).toBe(0);
    await pw(page.locator('#empty')).toContainText('No apps match');
    await page.locator('#search').fill('');
    expect(await page.locator('.card').count()).toBe(STARTER);

    // ── pin → Favorites
    await page.locator('.card[data-id="fd"] .pin').click();
    await pw(page.locator('#nav-views button[data-view="favorites"] .count')).toHaveText('1');
    await page.locator('#nav-views button[data-view="favorites"]').click();
    await pw(page.locator('.card')).toHaveCount(1);
    await page.locator('#nav-views button[data-view="discover"]').click();

    // ── Portable Health
    await page.locator('#btn-health').click();
    await pw(page.locator('#dlg-health')).toBeVisible();
    await pw(page.locator('#health-body')).toContainText(root);
    await pw(page.locator('#health-body')).toContainText('Self-contained root');
    expect(await page.locator('#health-body .checks .mark.bad').count()).toBe(0);
    expect(await page.locator('#health-export').getAttribute('href')).toBe('/api/export');
    await page.screenshot({ path: path.join(shots, 'health.png') });
    await page.locator('#dlg-health [data-close]').last().click();
    await pw(page.locator('#dlg-health')).not.toBeVisible();

    // ── "+ Add from GitHub" modal: inspect → preview → save & install
    await page.getByRole('button', { name: '+ Add from GitHub' }).click();
    await pw(page.locator('#dlg-add')).toBeVisible();
    await page.locator('#add-input').fill('https://github.com/me/site');
    await page.locator('#add-inspect').click();
    await pw(page.locator('#add-preview')).toBeVisible();
    await pw(page.locator('#add-summary')).toContainText('me/site');
    await pw(page.locator('#add-summary')).toContainText('static web app');
    const manifest = JSON.parse(await page.locator('#add-manifest').inputValue());
    expect(manifest).toMatchObject({ id: 'site', type: 'github-repo', launch: { kind: 'static', path: 'index.html' } });
    manifest.method = 'zipball'; // the manifest is editable; avoid cloning from github.com in a hermetic test
    await page.locator('#add-manifest').fill(JSON.stringify(manifest, null, 2));
    await page.screenshot({ path: path.join(shots, 'add-modal.png') });
    await page.locator('#add-install').click();
    await pw(page.locator('#dlg-add')).not.toBeVisible();
    const site = page.locator('.card[data-id="site"]');
    await pw(site.getByRole('button', { name: 'Launch' })).toBeVisible({ timeout: 15_000 });
    expect(fs.readFileSync(path.join(root, APPS, 'site', 'index.html'), 'utf8')).toBe('<h1>one</h1>');

    // ── Installed view + Launch + Open Folder
    await page.locator('#nav-views button[data-view="installed"]').click();
    await pw(page.locator('.card')).toHaveCount(1);
    await pw(site.locator('.versions')).toContainText('main@1111111');
    await site.getByRole('button', { name: 'Launch' }).click();
    await pw(page.locator('.toast', { hasText: 'Launched site' })).toBeVisible();
    expect(launched.some((l) => l.args.join(' ').includes(`${srv.url}/app/site/index.html`))).toBe(true);
    await site.getByRole('button', { name: 'Open Folder' }).click();
    await expect.poll(() => launched.some((l) => l.args.includes(path.join(root, APPS, 'site')))).toBe(true);
    // the static app is really served by VibeKey
    expect(await (await page.request.get(`${srv.url}/app/site/`)).text()).toBe('<h1>one</h1>');

    // ── update detection + one-click update
    const repo = mock.repos.get('me/site')!;
    repo.commits!.main = '2'.repeat(40);
    repo.zipballs!['2'.repeat(40)] = makeZip([{ name: 'me-site/' }, { name: 'me-site/index.html', data: '<h1>two</h1>' }]);
    await page.getByRole('button', { name: 'Check updates' }).click();
    await pw(page.locator('#nav-views button[data-view="updates"]')).toContainText('Updates (1)', { timeout: 15_000 });
    await pw(page.locator('#view-title')).toContainText('Updates (1)');
    await pw(site.locator('.badge')).toHaveText('Update available');
    await site.getByRole('button', { name: 'Update' }).click();
    await pw(page.locator('#nav-views button[data-view="updates"]')).toContainText('Updates (0)', { timeout: 15_000 });
    expect(fs.readFileSync(path.join(root, APPS, 'site', 'index.html'), 'utf8')).toBe('<h1>two</h1>');
    await page.locator('#nav-views button[data-view="installed"]').click();
    await pw(site.locator('.versions')).toContainText('main@2222222');
    await site.getByRole('button', { name: 'More' }).click();
    await pw(page.getByRole('menuitem', { name: 'Roll back to previous' })).toBeEnabled();
    await page.screenshot({ path: path.join(shots, 'installed.png') });
    await page.getByRole('menuitem', { name: 'Roll back to previous' }).click();
    await pw(site.locator('.versions')).toContainText('main@1111111');

    await page.locator('#nav-views button[data-view="discover"]').click();
    await page.screenshot({ path: path.join(shots, 'discover.png') });

    expect(problems).toEqual([]);
    await page.close();
  });

  it('gathers the outage tools in the Power Kit and confirms before installing them all', async () => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    const asked: string[] = [];
    page.on('dialog', (d) => (asked.push(d.message()), void d.dismiss()));
    await page.goto(srv.url);
    await page.locator('[data-view="kit"]').click();
    await expect.poll(() => page.locator('.card').count()).toBe(KIT.length);
    await pw(page.locator('#kit-summary')).toHaveText(`0 of ${KIT.length} installed`);
    await pw(page.locator('.card .offline-note')).toHaveCount(KIT.length);
    await page.screenshot({ path: path.join(shots, 'power-kit.png'), fullPage: true });
    await page.locator('#kit-install').click();
    expect(asked[0]).toContain(`Install ${KIT.length} tools?`);
    expect(asked[0]?.includes('several GB')).toBe(KIT.some((m) => m.type === 'github-installer'));
    await pw(page.locator('.progress')).toHaveCount(0);
    await page.locator('[data-view="discover"]').click();
    await pw(page.locator('#kit')).toBeHidden();
    await pw(page.locator('.card .offline-note')).toHaveCount(0);
    await page.close();
  });

  it('lists broken and unreadable installs in the health panel', async () => {
    fs.mkdirSync(path.join(root, APPS, 'leftover-folder'), { recursive: true });
    const page = await browser.newPage({ viewport: { width: 1280, height: 820 } });
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(srv.url);
    await pw(page.locator('#health-label')).toHaveText('Portable · needs attention');
    await page.locator('#btn-health').click();
    await pw(page.locator('#health-body')).toContainText('Broken apps (1)');
    await pw(page.locator('#health-broken li')).toContainText('leftover-folder');
    await pw(page.locator('#health-broken li')).toContainText('.vibekey.json is missing');
    await page.screenshot({ path: path.join(shots, 'health-broken.png') });
    await page.setViewportSize({ width: 320, height: 800 }); // long paths and reasons must wrap
    const overflow = await page.locator('#dlg-health').evaluate((d) => d.scrollWidth - d.clientWidth);
    expect(overflow).toBeLessThanOrEqual(0);
    expect(errors).toEqual([]);
    await page.close();
    fs.rmSync(path.join(root, APPS, 'leftover-folder'), { recursive: true });
  });

  for (const width of [320, 390]) {
    it(`is usable at phone width ${width}px (no horizontal overflow)`, async () => {
      const page = await browser.newPage({ viewport: { width, height: 800 } });
      const errors: string[] = [];
      page.on('pageerror', (e) => errors.push(e.message));
      await page.goto(srv.url);
      await expect.poll(() => page.locator('.card').count()).toBeGreaterThan(0);
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      expect(overflow).toBeLessThanOrEqual(0);
      await page.screenshot({ path: path.join(shots, `mobile-${width}.png`) });
      expect(errors).toEqual([]);
      await page.close();
    });
  }
});
