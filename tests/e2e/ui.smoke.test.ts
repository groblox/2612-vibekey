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

    const categories = () => page.locator('.card').evaluateAll((l) => l.map((c) => (c as HTMLElement).dataset.category));

    // ── sidebar: views + all categories, each populated by the starter catalog
    const views = await page.locator('#nav-views button').allInnerTexts();
    expect(views.map((v) => v.replace(/\s+\d+$/, ''))).toEqual(['Favorites', 'Installed', 'Discover', 'Power Kit', 'Updates', 'Convert files', 'Maps', 'Picture ID', 'Voice to text']);
    const catButtons = await page.locator('#nav-cats .twig').allInnerTexts();
    expect(catButtons.map((c) => c.replace(/\s+\d+$/, ''))).toEqual([...CATEGORIES]);
    for (const cat of CATEGORIES) {
      await page.locator(`#nav-cats button[data-cat="${cat}"]`).click();
      await pw(page.locator(`#nav-cats button[data-cat="${cat}"]`)).toHaveAttribute('aria-expanded', 'true');
      const cats = await categories();
      expect(cats.length, cat).toBeGreaterThan(0);
      expect(new Set(cats)).toEqual(new Set([cat]));
      expect(await page.locator('#nav-cats .branch button').count()).toBe(cats.length);
    }
    await page.locator(`#nav-cats button[data-cat="${CATEGORIES.at(-1)}"]`).click(); // again: close it
    await pw(page.locator('.card')).toHaveCount(STARTER);

    // ── catalog card content
    const rg = page.locator('.card[data-id="ripgrep"]');
    await pw(rg.locator('h3')).toHaveText('ripgrep');
    await pw(rg.getByRole('button', { name: 'Install ripgrep' })).toBeVisible();

    // ── its page: facts, links, and Back
    await rg.locator('h3 button').click();
    await pw(page.locator('#headline')).toHaveText('ripgrep');
    await pw(page.locator('#headline')).toBeFocused();
    await pw(page.locator('#eyebrow')).toContainText('AI & Dev');
    await pw(page.locator('#grid')).toBeHidden();
    const link = page.locator('#head-actions a[data-act="website"]');
    await pw(link).toHaveText('GitHub');
    expect(await link.getAttribute('href')).toBe('https://github.com/BurntSushi/ripgrep');
    await page.screenshot({ path: path.join(shots, 'app.png') });
    await page.reload();
    await pw(page.locator('#headline')).toHaveText('ripgrep');
    await page.goBack();
    await pw(page.locator('.card')).toHaveCount(STARTER);
    const elsewhere = HERE.find((m) => !('repo' in m) && m.homepage && !m.homepage.includes('github.com'));
    if (elsewhere) {
      await page.locator(`.card[data-id="${elsewhere.id}"] h3 button`).click();
      await pw(link).toHaveText('Website');
      await page.keyboard.press('Escape');
      await pw(page.locator('.card')).toHaveCount(STARTER);
    }

    // ── views
    for (const [view, expected] of [['favorites', 0], ['installed', 0], ['updates', 0], ['discover', STARTER]] as const) {
      await page.locator(`#nav-views button[data-view="${view}"]`).click();
      await pw(page.locator('.card')).toHaveCount(expected);
      if (expected === 0) await pw(page.locator('#empty')).toBeVisible();
    }

    // ── instant search with the "/" shortcut
    await page.keyboard.press('/');
    await pw(page.locator('#search')).toBeFocused();
    await page.keyboard.type('gitignore'); // only ripgrep's description says it; macOS also lists ripgrep-all
    expect(await page.locator('.card').count()).toBe(1);
    await page.locator('#search').fill('audio');
    const audio = await categories();
    expect(audio.length).toBeGreaterThanOrEqual(3);
    expect(new Set(audio)).toEqual(new Set(['Audio & Media']));
    await page.locator('#search').fill('zzzz-no-such-app');
    expect(await page.locator('.card').count()).toBe(0);
    await pw(page.locator('#empty')).toContainText('No apps match');
    await page.locator('#search').fill('');
    expect(await page.locator('.card').count()).toBe(STARTER);

    // ── pin → Favorites
    await page.locator('.card[data-id="fd"] .pin').focus();
    await page.keyboard.press('Enter');
    await pw(page.locator('.card[data-id="fd"] .pin')).toHaveAttribute('aria-pressed', 'true');
    await pw(page.locator('.card[data-id="fd"] .pin')).toBeFocused(); // redrawing keeps the keyboard's place
    await pw(page.locator('#nav-views button[data-view="favorites"] .count')).toHaveText('1');
    await page.locator('#nav-views button[data-view="favorites"]').click();
    await pw(page.locator('.card')).toHaveCount(1);
    await page.locator('#nav-views button[data-view="discover"]').click();

    // ── Portable Health
    await page.locator('#btn-health').click();
    await pw(page.locator('#dlg-health')).toBeVisible();
    await pw(page.locator('#health-body')).toContainText(root);
    await pw(page.locator('#health-body')).toContainText('Self-contained root');
    expect(await page.locator('#health-body .checks .dot.bad').count()).toBe(0);
    expect(await page.locator('#health-export').getAttribute('href')).toBe('/api/export');
    await page.screenshot({ path: path.join(shots, 'health.png') });
    await page.locator('#dlg-health [data-close]').last().click();
    await pw(page.locator('#dlg-health')).not.toBeVisible();

    // ── "+ Add from GitHub" modal: inspect → preview → save & install
    await page.getByRole('button', { name: 'Add from GitHub' }).click();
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
    // Let the install finish before the page hears back, so that its result has to be asked for.
    await page.route('**/api/add', async (route) => {
      const response = await route.fetch();
      await expect.poll(() => fs.existsSync(path.join(root, APPS, 'site', 'index.html'))).toBe(true);
      await new Promise((r) => setTimeout(r, 300));
      await route.fulfill({ response });
    });
    await page.locator('#add-install').click();
    await pw(page.locator('#dlg-add')).not.toBeVisible();
    const site = page.locator('.card[data-id="site"]');
    const actions = page.locator('#head-actions'); // saving opens the new app's page
    await pw(page.locator('#headline')).toHaveText('site');
    await pw(actions.getByRole('button', { name: 'Launch' })).toBeVisible({ timeout: 15_000 });
    await pw(page.locator('#log')).toContainText('Installed site');
    expect(fs.readFileSync(path.join(root, APPS, 'site', 'index.html'), 'utf8')).toBe('<h1>one</h1>');

    // ── Installed view + Launch + Open Folder
    await page.locator('#nav-views button[data-view="installed"]').click();
    await pw(page.locator('.card')).toHaveCount(1);
    await pw(site.locator('.versions')).toContainText('main@1111111');
    await site.getByRole('button', { name: 'Launch' }).click();
    await pw(page.locator('.toast', { hasText: 'Launched site' })).toBeVisible();
    expect(launched.some((l) => l.args.join(' ').includes(`${srv.url}/app/site/index.html`))).toBe(true);
    await site.locator('h3 button').click();
    await actions.getByRole('button', { name: 'Open folder' }).click();
    await expect.poll(() => launched.some((l) => l.args.includes(path.join(root, APPS, 'site')))).toBe(true);
    // the static app is really served by VibeKey
    expect(await (await page.request.get(`${srv.url}/app/site/`)).text()).toBe('<h1>one</h1>');

    // ── update detection + one-click update
    const repo = mock.repos.get('me/site')!;
    repo.commits!.main = '2'.repeat(40);
    repo.zipballs!['2'.repeat(40)] = makeZip([{ name: 'me-site/' }, { name: 'me-site/index.html', data: '<h1>two</h1>' }]);
    await page.locator('#btn-check').click();
    const updates = page.locator('#nav-views button[data-view="updates"] .count');
    await pw(updates).toHaveText('1', { timeout: 15_000 });
    await pw(page.locator('#headline')).toHaveText('1 update ready to install.');
    await pw(page.locator('#check-word')).toHaveText('1 ready');
    await pw(site.locator('.badge')).toHaveText('Update available');
    await page.getByRole('button', { name: 'Install the update' }).click();
    await pw(updates).toHaveText('0', { timeout: 15_000 });
    await pw(page.locator('#headline')).toHaveText('Everything is up to date.');
    expect(fs.readFileSync(path.join(root, APPS, 'site', 'index.html'), 'utf8')).toBe('<h1>two</h1>');
    await page.locator('#nav-views button[data-view="installed"]').click();
    await pw(site.locator('.versions')).toContainText('main@2222222');
    await page.screenshot({ path: path.join(shots, 'installed.png') });
    await site.locator('h3 button').click();
    await actions.getByRole('button', { name: 'Roll back' }).click();
    await pw(page.locator('.meta')).toContainText('main@1111111');

    // ── an install started elsewhere, or before a reload, is followed here too
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    await page.route('**/api/jobs/held', async (route) => {
      await held;
      await route.fulfill({ json: { id: 'held', target: 'jq', status: 'done', results: [{ id: 'jq', message: 'Installed jq', warnings: [] }] } });
    });
    await page.route('**/api/state', async (route) => {
      const json = await (await route.fetch()).json();
      await route.fulfill({ json: { ...json, jobs: [{ id: 'held', kind: 'install', target: 'jq', status: 'running' }] } });
    }, { times: 1 });
    await page.reload();
    await pw(page.locator('#log')).toContainText('Working');
    await page.locator('#nav-views button[data-view="discover"]').click();
    await pw(page.locator('.card[data-id="jq"] .bar')).toBeVisible();
    release();
    await pw(page.locator('#log')).toContainText('Installed jq');
    await pw(page.locator('.card .bar')).toHaveCount(0);

    // ── the theme button, remembered
    const theme = () => page.evaluate(() => document.documentElement.dataset.theme);
    expect(await theme()).toBe('light');
    await page.locator('#btn-theme').click();
    expect(await theme()).toBe('dark');
    await page.reload();
    expect(await theme()).toBe('dark');
    await page.locator('#btn-theme').click();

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
    await pw(page.locator('.bar')).toHaveCount(0);
    await page.locator('[data-view="discover"]').click();
    await pw(page.locator('#kit-install')).toHaveCount(0);
    await pw(page.locator('.card .offline-note')).toHaveCount(0);
    await page.close();
  });

  it('offers to set up voice to text, then turns a dropped-in file into text', async () => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(srv.url);
    await page.locator('#btn-voice').click();
    await pw(page.locator('#voice-check')).toContainText('None that VibeKey can use was found');
    await pw(page.locator('#voice-setup')).toContainText('Download and set up');
    expect(await page.locator('#nav-views [aria-current]').innerText()).toBe('Voice to text');
    await page.screenshot({ path: path.join(shots, 'voice-setup.png') });

    // As if it were installed: the model is hundreds of megabytes.
    await page.route('**/api/state', async (route) => {
      const json = await (await route.fetch()).json();
      json.apps.find((a: { id: string }) => a.id === 'voice-to-text').installed = { version: '1', method: 'download', installedAt: new Date().toISOString(), warnings: [], path: 'Apps/voice-to-text' };
      await route.fulfill({ json });
    });
    await page.route('**/api/voice', (route) => route.fulfill({ json: { id: 'voice-to-text', ready: true, model: 'm', downloadBytes: 0, foundHere: false, others: [] } }));
    let sent: Buffer | null = null;
    await page.route('**/api/transcribe', (route) => {
      sent = route.request().postDataBuffer();
      return route.fulfill({ status: 202, json: { id: 'talk', status: 'running' } });
    });
    const segments = [{ start: 0.5, end: 2, text: 'Hello there.' }, { start: 2.2, end: 3, text: 'Same thought.' }, { start: 9, end: 3661.5, text: 'A new one.' }];
    await page.route('**/api/jobs/talk', (route) => route.fulfill({ json: { id: 'talk', status: 'done', transcript: { segments } } }));
    await page.reload();

    // A stereo 44.1 kHz WAV, which the page turns into the 16 kHz mono the speech program wants.
    const pcm = Buffer.alloc(44 + 44100 * 4);
    pcm.write('RIFF', 0);
    pcm.writeUInt32LE(pcm.length - 8, 4);
    pcm.write('WAVEfmt ', 8);
    for (const [at, v] of [[16, 16], [24, 44100], [28, 176400], [40, 44100 * 4]] as const) pcm.writeUInt32LE(v, at);
    for (const [at, v] of [[20, 1], [22, 2], [32, 4], [34, 16]] as const) pcm.writeUInt16LE(v, at);
    pcm.write('data', 36);
    await page.locator('#voice-input').setInputFiles({ name: 'talk.wav', mimeType: 'audio/wav', buffer: pcm });
    await pw(page.locator('#transcript p')).toHaveText(['Hello there. Same thought.', 'A new one.']);
    expect(sent!.readUInt32LE(24)).toBe(16000);
    expect(sent!.length).toBe(44 + 32000);
    const [file] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Save subtitles' }).click()]);
    expect(file.suggestedFilename()).toBe('talk.srt');
    expect(fs.readFileSync((await file.path())!, 'utf8')).toContain('3\n00:00:09,000 --> 01:01:01,500\nA new one.');
    await page.screenshot({ path: path.join(shots, 'voice.png') });
    await page.locator('#nav-views button[data-view="discover"]').click();
    await page.locator('.card[data-id="voice-to-text"]').getByRole('button', { name: 'Launch' }).click();
    await pw(page.locator('#transcript p')).toHaveCount(2); // still there
    expect(errors).toEqual([]);
    await page.close();
  });

  it('lists broken installs and unreadable catalog entries in the health panel', async () => {
    const userCatalog = path.join(root, 'Catalog', 'user', 'bad.json');
    fs.mkdirSync(path.dirname(userCatalog), { recursive: true });
    fs.writeFileSync(userCatalog, '{ "id": "bad" }');
    fs.mkdirSync(path.join(root, APPS, 'leftover-folder'), { recursive: true });
    const page = await browser.newPage({ viewport: { width: 1280, height: 820 } });
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(srv.url);
    await pw(page.locator('#health-word')).toHaveText('Needs attention');
    await pw(page.locator('#health-sub')).toHaveText('1 broken app');
    await page.locator('#btn-health').click();
    await pw(page.locator('#health-body')).toContainText('Broken apps (1)');
    await pw(page.locator('#health-broken li')).toContainText('leftover-folder');
    await pw(page.locator('#health-broken li')).toContainText('.vibekey.json is missing');
    await pw(page.locator('#health-catalogs li')).toContainText('bad.json');
    await page.screenshot({ path: path.join(shots, 'health-broken.png') });
    await page.setViewportSize({ width: 320, height: 800 }); // long paths and reasons must wrap
    const overflow = await page.locator('#dlg-health').evaluate((d) => d.scrollWidth - d.clientWidth);
    expect(overflow).toBeLessThanOrEqual(0);
    expect(errors).toEqual([]);
    await page.close();
    fs.rmSync(path.join(root, APPS, 'leftover-folder'), { recursive: true });
    fs.rmSync(userCatalog);
  });

  for (const width of [320, 390, 800, 1000]) {
    it(`fits a window ${width}px wide (no horizontal overflow)`, async () => {
      const page = await browser.newPage({ viewport: { width, height: 800 } });
      const errors: string[] = [];
      page.on('pageerror', (e) => errors.push(e.message));
      await page.goto(srv.url);
      await expect.poll(() => page.locator('.card').count()).toBeGreaterThan(0);
      const overflow = () => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      expect(await overflow()).toBeLessThanOrEqual(0);
      await page.screenshot({ path: path.join(shots, `width-${width}.png`) });
      await page.locator('.card h3 button').first().click();
      await pw(page.locator('.meta')).toBeVisible();
      expect(await overflow()).toBeLessThanOrEqual(0);
      expect(errors).toEqual([]);
      await page.close();
    });
  }
});
