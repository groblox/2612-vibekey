// The launcher on a drive that is used with two systems: bringing apps over, repairing them, making room.
import fs from 'node:fs';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { chromium, expect as pw, type Browser, type Page } from '@playwright/test';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startServer, type RunningServer } from '../../src/server/server.js';
import { APPS, cleanupTmp, makeEngine, makeRoot, releaseManifest } from '../helpers/env.js';
import { MockGithub } from '../helpers/mockgithub.js';
import { makeTar } from '../helpers/tar.js';
import { makeZip } from '../helpers/zip.js';

const mock = new MockGithub();
let srv: RunningServer;
let browser: Browser;
let root: string;
const shots = path.resolve('test-results');
const other = process.platform === 'darwin' ? ({ platform: 'win32', arch: 'x64' } as const) : ({ platform: 'darwin', arch: 'arm64' } as const);
const otherName = other.platform === 'win32' ? 'Windows' : 'Macs with an Apple processor';

const builds = { win32: {}, darwin: { asset: { pattern: 'mac.tar.gz' }, launch: { kind: 'exe', path: 'tool' } } };
const entry = (id: string, name: string, platforms: object = builds) => releaseManifest({ id, name, asset: { pattern: 'win.zip' }, platforms } as never);
const program = process.platform === 'darwin' ? 'tool' : 'tool.exe';

function publish(tag: string) {
  const repo = mock.repos.get('acme/tool') ?? mock.add({ full_name: 'acme/tool', releases: [] });
  repo.releases = [{ tag, assets: [{ name: 'win.zip', data: makeZip([{ name: 'tool.exe', data: `win ${tag}` }]) }, { name: 'mac.tar.gz', data: gzipSync(makeTar([{ name: 'tool', data: `mac ${tag}`, mode: 0o755 }])) }] }, ...(repo.releases ?? [])];
}

beforeAll(async () => {
  await mock.start();
  publish('v1');
  const there = other.platform === 'win32' ? { win32: {} } : { darwin: builds.darwin };
  root = makeRoot([entry('atlas', 'Atlas'), entry('books', 'Books'), entry('radio', 'Radio'), entry('foreign', 'Foreign tool', there)]);
  const elsewhere = makeEngine(root, mock, other);
  for (const id of ['atlas', 'books', 'foreign']) await elsewhere.install(id);
  srv = await startServer({ engine: makeEngine(root, mock), port: 0, launchCtx: { spawner: () => undefined } });
  browser = await chromium.launch({ headless: true }).catch(() => chromium.launch({ headless: true, channel: 'msedge' }));
  fs.mkdirSync(shots, { recursive: true });
});
afterAll(async () => {
  await browser?.close();
  await srv?.close();
  await mock.stop();
  cleanupTmp();
});

async function open(width = 1280): Promise<{ page: Page; problems: string[]; asked: string[] }> {
  const page = await browser.newPage({ viewport: { width, height: 860 } });
  const problems: string[] = [];
  const asked: string[] = [];
  page.on('console', (m) => ['error', 'warning'].includes(m.type()) && problems.push(m.text()));
  page.on('pageerror', (e) => problems.push(e.message));
  page.on('dialog', (d) => (asked.push(d.message()), void d.accept()));
  await page.goto(srv.url);
  return { page, problems, asked };
}

describe('a drive that is used with Windows and a Mac', () => {
  it('offers the apps of the other system, installs them here, and then stays quiet', async () => {
    const { page, problems, asked } = await open();
    // Nothing is installed for this system, yet this is where the drive's apps are.
    await pw(page.locator('#headline')).toHaveText('Nothing installed yet.');
    const wanted = page.locator('#wanted');
    await pw(wanted).toContainText('Also on this drive');
    await pw(wanted).toContainText(`Installed for ${otherName}, but not for this system: Atlas, Books.`);
    await pw(wanted).toContainText('No version for this system: Foreign tool.');
    await page.screenshot({ path: path.join(shots, 'elsewhere.png') });
    await wanted.getByRole('link', { name: 'Atlas' }).click();
    await pw(page.locator('#headline')).toHaveText('Atlas');
    await pw(wanted).toBeHidden();
    await page.goBack();
    await page.locator('#search').fill('radio');
    await pw(wanted).toBeHidden();
    await page.locator('#search').fill('');

    await page.locator('#wanted-install').click();
    await pw(page.locator('.card')).toHaveCount(2, { timeout: 15_000 });
    expect(asked).toEqual(['Install 2 apps for this system? They use the data that is already on this drive.']);
    await pw(wanted).toBeHidden();
    for (const id of ['atlas', 'books']) expect(fs.existsSync(path.join(root, APPS, id, program))).toBe(true);
    expect(problems).toEqual([]);
    await page.close();
  });

  it('shows a damaged app as damaged and repairs it, from its card and from the panel', async () => {
    const file = (id: string) => path.join(root, APPS, id, program);
    fs.writeFileSync(file('atlas'), '');
    fs.rmSync(file('books'));
    const { page, problems } = await open();
    await pw(page.locator('#health-sub')).toHaveText('2 broken apps');
    const atlas = page.locator('.card[data-id="atlas"]');
    await pw(atlas).toContainText('Damaged: launch target');
    await pw(atlas.getByRole('button', { name: 'Launch Atlas' })).toHaveCount(0);
    await atlas.getByRole('button', { name: 'Repair Atlas' }).press('Enter');
    await pw(atlas.getByRole('button', { name: 'Launch Atlas' })).toBeVisible({ timeout: 15_000 });
    await pw(atlas.getByRole('button', { name: 'Atlas', exact: true })).toBeFocused(); // not lost to the page
    expect(fs.readFileSync(file('atlas'), 'utf8')).toContain('v1');

    await page.locator('#btn-health').click();
    await pw(page.locator('#health-broken li')).toHaveCount(1);
    await page.screenshot({ path: path.join(shots, 'health-repair.png') });
    await page.locator('#dlg-health').getByRole('button', { name: 'Repair Books' }).click();
    await pw(page.locator('#dlg-health')).not.toBeVisible();
    await pw(page.locator('#headline')).toHaveText('Books');
    await pw(page.locator('#log')).toContainText('Repaired Books (v1)', { timeout: 15_000 });
    await pw(page.locator('#head-actions').getByRole('button', { name: 'Launch' })).toBeVisible();
    await pw(page.locator('#headline')).toBeFocused();

    // Asked for on the app's own page, and then from the panel while that page is open.
    await page.locator('#head-actions').getByRole('button', { name: 'Repair' }).press('Enter');
    await pw(page.locator('#log .entry', { hasText: 'Repaired Books (v1)' })).toHaveCount(2, { timeout: 15_000 });
    await pw(page.locator('#headline')).toBeFocused();
    fs.rmSync(file('books'));
    await page.locator('#btn-health').click();
    await page.locator('#dlg-health').getByRole('button', { name: 'Repair Books' }).press('Enter');
    await pw(page.locator('#headline')).toBeFocused();
    await pw(page.locator('#log .entry', { hasText: 'Repaired Books (v1)' })).toHaveCount(3, { timeout: 15_000 });
    await pw(page.locator('#health-word')).not.toHaveText('Needs attention');
    expect(fs.existsSync(file('books'))).toBe(true);
    expect(problems).toEqual([]);
    await page.close();
  });

  it('shows what takes up the space and deletes the rollback copies', async () => {
    publish('v2');
    fs.mkdirSync(path.join(root, 'Data', 'atlas'), { recursive: true });
    fs.writeFileSync(path.join(root, 'Data', 'atlas', 'map.bin'), Buffer.alloc(300_000));
    const { page, problems, asked } = await open();
    await page.locator('.card[data-id="books"]').waitFor();
    const res = await page.request.post(`${srv.url}/api/update-all`, { headers: { 'x-vibekey': '1' } });
    const job = (await res.json()) as { id: string };
    await expect.poll(async () => ((await (await page.request.get(`${srv.url}/api/jobs/${job.id}`)).json()) as { status: string }).status).toBe('done');
    await page.reload();
    await pw(page.locator('#health-sub')).toHaveText(/ free on this drive$/);
    await page.locator('#btn-health').click();
    const body = page.locator('#health-body');
    await pw(page.locator('#health-space li').first()).toContainText('Atlas');
    await pw(page.locator('#health-space li').first()).toContainText('data 293 KB');
    await pw(body).toContainText(`For ${otherName}`);
    await pw(body).toContainText(/free of \d/);
    await page.screenshot({ path: path.join(shots, 'health-space.png') });
    await page.locator('#health-clean').click();
    await pw(page.locator('#health-clean')).toHaveCount(0);
    expect(asked[0]).toContain('Delete the previous versions of your apps?');
    // Said inside the dialog, which covers the toasts, and where the focus now is.
    await pw(page.locator('#health-cleaned')).toContainText('Freed');
    await pw(page.locator('#health-cleaned')).toBeFocused();
    expect(fs.readdirSync(path.join(root, APPS, '.rollback'))).toEqual([]);
    await page.setViewportSize({ width: 320, height: 800 });
    expect(await page.locator('#dlg-health').evaluate((d) => d.scrollWidth - d.clientWidth)).toBeLessThanOrEqual(0);
    expect(problems).toEqual([]);
    await page.close();
  });

  it('imports a profile and offers the apps in it', async () => {
    const { page, problems, asked } = await open(390);
    const choose = async (name: string, text: string) => page.locator('#profile-input').setInputFiles({ name, mimeType: 'application/json', buffer: Buffer.from(text) });
    await page.locator('#btn-health').click();
    await pw(page.locator('#dlg-health')).toBeVisible(); // Import is inside it, and it opens once the folder is checked
    await choose('holiday.json', 'not json');
    await pw(page.locator('#dlg-health').getByRole('alert')).toHaveText('holiday.json is not a VibeKey profile.');

    const own = { id: 'mine', name: 'Mine', description: 'd', category: 'Productivity', type: 'github-repo', repo: 'me/mine', launch: { kind: 'static', path: 'index.html' } };
    const profile = { format: 'vibekey-profile', version: 1, config: { pinned: ['radio'] }, installed: [{ id: 'radio' }, { id: 'gone', name: 'Gone' }], userManifests: [own] };
    await choose('profile.json', JSON.stringify(profile));
    await pw(page.locator('#dlg-health')).not.toBeVisible();
    expect(asked[0]).toMatch(/adds 1 app of its own to your catalog: Mine\.[\s\S]*Import only a profile you trust/);
    const wanted = page.locator('#wanted');
    await pw(page.locator('#wanted-title')).toBeFocused();
    await pw(wanted).toContainText('From your profile');
    await pw(wanted).toContainText('Not installed here yet: Radio.');
    await pw(wanted).toContainText('No version for this system: Gone.');
    await pw(page.locator('#nav-views button[data-view="favorites"] .count')).toHaveText('1');
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
    await page.screenshot({ path: path.join(shots, 'profile.png'), fullPage: true });
    await wanted.getByRole('button', { name: 'Install Radio' }).click();
    await pw(page.locator('.card[data-id="radio"]')).toBeVisible({ timeout: 15_000 });
    expect(fs.existsSync(path.join(root, 'Catalog', 'user', 'mine.json'))).toBe(true);
    expect(problems).toEqual([]);
    await page.close();
  });
});
