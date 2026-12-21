// VibeKey launcher UI — dependency-free ES module. All text is set via textContent (no innerHTML),
// so manifest data from GitHub can never inject markup.

import { convertPage } from './convert.js';
import { $, api, count, el, fmtBytes } from './dom.js';
import { appEmoji, appIcon, categoryEmoji, icon } from './glyphs.js';
import { halftone } from './halftone.js';
import { mapsPage } from './maps.js';
import { picturePage } from './picture.js';
import { clock, paragraphs, record, subtitles, toWav } from './voice.js';

const state = {
  data: null,
  view: 'discover',
  category: 'all',
  app: null, // id of the app whose page is open
  page: null, // 'convert', 'maps', 'picture' or 'voice' while that page is open
  query: '',
  jobs: new Map(), // appId -> { jobId, progress, done }
  failures: new Map(), // appId -> message of the last failed install or update
  log: [], // newest first: { at, name, text, err }
  checking: false,
  batch: null, // 'install' | 'update' while a list of apps is worked through
  broken: new Map(), // appId -> what is wrong with it, for apps that a repair puts right
  profile: null, // what an imported profile lists and is not here: { missing, unavailable }
  inspected: null,
};

const voice = {
  status: null, // what /api/voice says
  recorder: null,
  name: '', // of the recording being worked on, or shown
  doing: null, // 'read' | 'listen' while a recording is worked on
  job: null,
  progress: null,
  segments: null,
  error: null,
};

const VIEWS = [
  ['favorites', 'Favorites'],
  ['installed', 'Installed'],
  ['discover', 'Discover'],
  ['kit', 'Power Kit'],
  ['updates', 'Updates'],
];
/** Pages that do something themselves, beside the apps. Filled in below, where what they need exists. */
const PAGES = {};
const viewName = () => VIEWS.find(([k]) => k === state.view)[1];

function toast(message, err = false) {
  const t = el('div', { class: `toast${err ? ' err' : ''}`, text: message });
  $('#toasts').append(t);
  setTimeout(() => t.remove(), err ? 9000 : 5000);
}

function note(name, text, err = false) {
  state.log.unshift({ at: new Date(), name, text, err });
  state.log.length = Math.min(state.log.length, 30);
  renderLog();
}

// ───────────── data ─────────────

async function refresh() {
  state.data = await api('state');
  for (const job of state.data.jobs ?? []) {
    const a = byId(job.target);
    if (a) void trackJob(a.id, job.id, a.manifest.name);
  }
  render();
  void loadHealthBadge();
}

const apps = () => state.data?.apps ?? [];
const byId = (id) => apps().find((a) => a.id === id);
const hasUpdate = (a) => !!a.installed && a.update?.available === true;
/** The apps this one runs on: they are installed with it. */
const needs = (a) => (a.manifest.needs ?? []).map(byId).filter(Boolean);
const needsMissing = (a) => needs(a).filter((n) => !n.installed);
const named = (list) => list.map((n) => n.manifest.name).join(', ');
const inKit = (a) => (a.manifest.tags ?? []).includes('power-kit');
const IN_VIEW = { favorites: (a) => a.pinned, installed: (a) => !!a.installed, discover: (a) => a.inCatalog, kit: inKit, updates: hasUpdate };
const inView = () => apps().filter(IN_VIEW[state.view]);

function visibleApps() {
  const words = state.query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  return inView().filter((a) => {
    const m = a.manifest;
    if (state.category !== 'all' && m.category !== state.category) return false;
    const hay = [m.name, m.id, m.description, m.category, ...(m.tags ?? [])].join(' ').toLowerCase();
    return words.every((w) => hay.includes(w));
  });
}

// ───────────── where we are: kept in the address, so Back and reload work ─────────────

const address = ({ app, page, view, category = 'all' }) => (page ? `#/${page}` : app ? `#/app/${app}` : `#/${view}${category === 'all' ? '' : `/${encodeURIComponent(category)}`}`);

function go(place) {
  const hash = address(place);
  if (location.hash === hash) readAddress();
  else location.hash = hash; // readAddress follows from the hashchange event
}

function readAddress() {
  let parts = [];
  try {
    parts = location.hash.replace(/^#\/?/, '').split('/').map(decodeURIComponent);
  } catch {
    /* a mangled address: fall through to the default view */
  }
  const before = state.app;
  const was = state.page;
  state.page = Object.hasOwn(PAGES, parts[0]) && PAGES[parts[0]].available() ? parts[0] : null;
  if (parts[0] === 'app' && byId(parts[1])) state.app = parts[1];
  else if (state.page) state.app = null;
  else {
    state.app = null;
    state.view = Object.hasOwn(IN_VIEW, parts[0]) ? parts[0] : apps().some((a) => a.installed) || state.data?.elsewhere.missing.length ? 'installed' : 'discover';
    state.category = (state.data?.categories ?? []).includes(parts[1]) ? parts[1] : 'all';
  }
  if (state.page && state.page !== was) void PAGES[state.page].enter();
  render();
  if ((state.app && state.app !== before) || (state.page && state.page !== was)) {
    window.scrollTo(0, $('#main').offsetTop);
    $('#headline').focus({ preventScroll: true });
  }
}

const onList = () => !state.app && !state.page;
const toList = () => go({ view: state.view, category: state.category });

function clearSearch() {
  state.query = '';
  $('#search').value = '';
}

// ───────────── rendering: the left column ─────────────

const leaf = (attrs, mark, label, n) =>
  el('button', { type: 'button', class: 'leaf', ...attrs }, mark, el('span', { class: 'name', text: label }), n == null ? null : el('span', { class: 'count', text: n }));
const dot = (a) => el('span', { class: `dot${a.installed ? ' ok' : ''}`, 'aria-hidden': 'true' });
const current = (on) => (on ? 'page' : false);

function renderNav() {
  $('#nav-views').replaceChildren(
    ...VIEWS.map(([view, label]) => {
      const open = () => {
        clearSearch();
        go({ view });
      };
      return el('li', {}, leaf({ 'data-view': view, 'aria-current': current(onList() && state.view === view), onclick: open }, icon(view), label, apps().filter(IN_VIEW[view]).length));
    }),
    ...Object.entries(PAGES)
      .filter(([, p]) => p.available())
      .map(([id, p]) => el('li', {}, leaf({ 'data-view': id, 'aria-current': current(state.page === id), onclick: () => go({ page: id }) }, icon(id), p.title()))),
  );
  const open = state.app ? byId(state.app).manifest.category : state.page ? 'all' : state.category;
  const here = inView();
  $('#nav-cats').replaceChildren(
    ...state.data.categories.map((c) => {
      const list = here.filter((a) => a.manifest.category === c);
      const isOpen = open === c;
      const branch =
        isOpen && list.length
          ? el('ul', { class: 'branch' }, list.map((a) => el('li', {}, leaf({ 'data-app': a.id, 'aria-current': current(state.app === a.id), onclick: () => go({ app: a.id }) }, dot(a), a.manifest.name))))
          : null;
      const attrs = {
        class: 'leaf twig',
        'data-cat': c,
        'aria-expanded': String(isOpen),
        'aria-current': current(onList() && isOpen),
        // A second click closes the branch and shows the whole view again.
        onclick: () => go({ view: state.view, category: isOpen && !state.app ? 'all' : c }),
      };
      return el('li', {}, leaf(attrs, el('span', { class: 'box', 'aria-hidden': 'true' }), c, list.length), branch);
    }),
  );
  const n = apps().filter((a) => a.installed).length;
  $('#blurb').replaceChildren(el('strong', { text: 'VibeKey' }), ` keeps your programs in one folder you can carry. ${n ? `${count(n, 'app')} installed here.` : 'Nothing is installed here yet.'}`);
}

// ───────────── rendering: lists ─────────────

function versionText(a) {
  const m = a.manifest;
  const latest = a.update?.latest;
  if (a.installed) {
    if (hasUpdate(a)) return [el('span', { class: 'badge', text: 'Update available' }), ` ${a.installed.version} → ${latest}`];
    return m.type === 'local-app' ? (a.installed.method === 'reference' ? 'Linked folder' : 'Local copy') : `Installed, ${a.installed.version}`;
  }
  if (a.update?.resolved === false) return 'Latest version unknown';
  return latest ?? m.version ?? (m.type === 'local-app' ? 'Local app' : null);
}

function pinButton(a) {
  const label = `${a.pinned ? 'Remove' : 'Add'} ${a.manifest.name} ${a.pinned ? 'from' : 'to'} Favorites`;
  const toggle = () => run(() => api(`pin/${a.id}`, { method: 'POST', body: { pinned: !a.pinned } }));
  return el('button', { type: 'button', class: 'pin', 'data-act': 'pin', 'aria-pressed': String(a.pinned), 'aria-label': label, title: label, onclick: toggle }, icon('favorites'));
}

const actButton = (a, act, label, glyph, onclick, style = '', disabled = false) =>
  el('button', { type: 'button', class: `btn ${style}`, 'data-act': act, disabled, 'aria-label': style === 'small' ? `${label} ${a.manifest.name}` : false, onclick }, icon(glyph), label);

/** Install, Launch and Update: the same on a card and on the app's page. */
function mainActions(a, size = '') {
  const busy = state.jobs.has(a.id);
  const lacking = a.installed ? needsMissing(a) : [];
  if (!a.installed) return [actButton(a, 'install', 'Install', 'download', () => startJob(a, 'install'), size || 'primary', busy)];
  if (state.broken.has(a.id)) return [actButton(a, 'repair', 'Repair', 'repair', () => startJob(a, 'repair'), size || 'primary', busy)];
  return [
    actButton(a, 'launch', 'Launch', 'play', () => launch(a), size || 'primary', busy),
    // Installing again adds what it runs on; that can be missing when the app came with an older VibeKey.
    lacking.length ? actButton(a, 'install', `Add ${named(lacking)}`, 'download', () => startJob(a, 'install'), size, busy) : null,
    hasUpdate(a) ? actButton(a, 'update', 'Update', 'updates', () => startJob(a, 'update'), size, busy) : null,
  ];
}

function card(a) {
  const m = a.manifest;
  const version = versionText(a);
  return el(
    'article',
    { class: 'card', role: 'listitem', 'data-id': a.id, 'data-category': m.category },
    el('div', { class: 'card-top' }, appIcon(m), dot(a)),
    el('h3', {}, el('button', { type: 'button', class: 'card-open', 'data-act': 'open', onclick: () => go({ app: a.id }) }, m.name)),
    state.view === 'kit' && m.offlineNote ? el('p', { class: 'offline-note' }, el('b', { text: 'Offline: ' }), m.offlineNote) : el('p', { class: 'desc', text: m.description }),
    version && el('p', { class: 'versions' }, version),
    jobBlock(a),
    el('div', { class: 'card-actions' }, mainActions(a, 'small'), pinButton(a)),
  );
}

const PHASES = { resolve: 'Finding the latest version', download: 'Downloading', verify: 'Checking the download', extract: 'Unpacking', setup: 'Setting up', swap: 'Finishing', done: 'Finishing' };

function jobBlock(a) {
  const job = state.jobs.get(a.id);
  if (job) {
    const block = el('div', { class: 'job', 'data-job': a.id }, el('div', { class: 'bar', role: 'progressbar', 'aria-label': `Progress for ${a.manifest.name}` }, el('i')), el('p', { class: 'job-text' }));
    paintJob(block, job);
    return block;
  }
  const failure = state.failures.get(a.id) ?? (a.installed && state.broken.has(a.id) ? `Damaged: ${state.broken.get(a.id)}.` : null);
  return failure ? el('p', { class: 'failure', text: failure }) : null;
}

/** Progress arrives several times a second, so it is painted in place: redrawing the page would drop focus. */
function paintJob(block, { progress: p }) {
  const pct = p?.total && p.received != null ? Math.min(100, Math.round((p.received / p.total) * 100)) : null;
  const bar = $('.bar', block);
  bar.classList.toggle('unknown', pct == null);
  $('i', bar).style.width = pct == null ? '' : `${pct}%`;
  if (pct == null) bar.removeAttribute('aria-valuenow');
  else bar.setAttribute('aria-valuenow', pct);
  const what = PHASES[p?.phase] ?? 'Starting';
  const of = p?.part ? `${p.part}: ` : '';
  $('.job-text', block).textContent = pct == null ? `${of}${what}${p?.phase === 'setup' && p.message ? `: ${p.message}` : ''}…` : `${of}${what}, ${pct}% of ${fmtBytes(p.total)}`;
}

function headline() {
  const n = inView().length;
  if (state.category !== 'all') return `${count(inView().filter((a) => a.manifest.category === state.category).length, 'app')} in ${state.category}.`;
  switch (state.view) {
    case 'favorites':
      return n ? `${count(n, 'favorite')}.` : 'No favorites yet.';
    case 'installed': {
      const updates = apps().filter(hasUpdate).length;
      return n ? `${count(n, 'app')} installed${updates ? `, ${updates} with an update` : ''}.` : 'Nothing installed yet.';
    }
    case 'kit':
      return 'Tools that keep working when the internet does not.';
    case 'updates':
      return n ? `${count(n, 'update')} ready to install.` : state.data.lastCheckedAt ? 'Everything is up to date.' : 'Updates have not been checked yet.';
    default:
      return `${count(n, 'app')} to choose from.`;
  }
}

function headActions() {
  const btn = (id, label, glyph, onclick, primary = false, disabled = false) => el('button', { type: 'button', class: `btn${primary ? ' primary' : ''}`, id, disabled, onclick }, icon(glyph), label);
  if (state.view === 'discover') return [btn('btn-add', 'Add from GitHub', 'plus', openAdd)];
  if (state.view === 'kit') {
    const missing = kitMissing();
    if (!missing.length) return [];
    const none = missing.length === apps().filter(inKit).length;
    return [btn('kit-install', state.batch === 'install' ? 'Installing…' : none ? 'Install all' : `Install the other ${missing.length}`, 'download', installKit, true, !!state.batch)];
  }
  if (state.view === 'favorites') return [];
  const updates = apps().filter(hasUpdate);
  return [
    updates.length ? btn('btn-update-all', state.batch === 'update' ? 'Updating…' : updates.length === 1 ? 'Install the update' : `Update all ${updates.length}`, 'download', () => workThrough('update', updates), true, !!state.batch) : null,
    btn('btn-check-now', state.checking ? 'Checking…' : 'Check for updates', 'updates', checkUpdates, false, state.checking),
  ];
}

function emptyText() {
  if (state.query.trim()) return `No apps match “${state.query.trim()}” in this list.`;
  if (state.category !== 'all') return 'Nothing in this list belongs to this category.';
  return {
    favorites: 'Use the star on any app to keep it in this list.',
    installed: 'Open Discover to install your first app.',
    kit: 'No Power Kit tools are available on this system.',
    updates: state.data.lastCheckedAt ? '' : 'Check for updates to compare your apps with their latest versions.',
    discover: 'All catalogs are turned off. Open Portable folder to turn one on.',
  }[state.view];
}

const PICTURES = { discover: ['🧰', '🎨', '📚', '🗺️', '💡'], kit: ['📻', '🔦', '🧭', '🔋', '📚'] };

function renderList() {
  const list = visibleApps();
  $('#eyebrow').replaceChildren(viewName());
  $('#headline').textContent = headline();
  $('#lede').hidden = true;
  $('#head-actions').replaceChildren(...headActions().filter(Boolean));
  $('#grid').replaceChildren(...list.map(card));
  renderWanted();
  const text = list.length ? '' : emptyText();
  const elsewhere = !list.length && state.query.trim() && (state.view !== 'discover' || state.category !== 'all');
  $('#empty').hidden = !text;
  $('#empty').replaceChildren(text, ...(elsewhere ? [' ', el('button', { type: 'button', class: 'link', onclick: () => go({ view: 'discover' }) }, 'Search the whole catalog')] : []));
  // The picture: what the category or view is about, or the visitor's own apps.
  if (state.category !== 'all') return [categoryEmoji(state.category), ...list.map((a) => appEmoji(a.manifest))];
  if (PICTURES[state.view]) return PICTURES[state.view];
  const own = inView().map((a) => appEmoji(a.manifest));
  return own.length ? own : ['📦'];
}

/** Apps that belong in this list but are not installed here: from an imported profile, or this drive's other systems. */
function renderWanted() {
  const { elsewhere } = state.data;
  const from = state.profile ?? elsewhere;
  // The profile was read a while ago; some of it may be installed by now.
  const missing = from.missing.map((m) => byId(m.id)).filter((a) => a && !a.installed);
  const show = state.view === 'installed' && state.category === 'all' && !state.query.trim() && (missing.length > 0 || (state.profile && from.unavailable.length > 0));
  $('#wanted').hidden = !show;
  if (!show) return $('#wanted').replaceChildren();
  // Links, not buttons: a long name has to break across lines like the sentence around it.
  const names = missing.flatMap((a, i) => [i ? ', ' : '', el('a', { class: 'link', href: address({ app: a.id }) }, a.manifest.name)]);
  const none = from.unavailable.length ? `${missing.length ? 'No' : 'Your profile also lists apps with no'} version for this system: ${from.unavailable.join(', ')}.` : null;
  $('#wanted').replaceChildren(
    ...[
      el('h2', { id: 'wanted-title', tabindex: '-1', text: state.profile ? 'From your profile' : 'Also on this drive' }),
      missing.length > 0 && el('p', {}, state.profile ? 'Not installed here yet: ' : `Installed for ${elsewhere.systems.join(' and ')}, but not for this system: `, names, '.'),
      none && el('p', { class: 'dim', text: none }),
      missing.length > 0 && el('button', { type: 'button', class: 'btn', id: 'wanted-install', disabled: !!state.batch, onclick: () => installWanted(missing) }, icon('download'), state.batch === 'install' ? 'Installing…' : missing.length === 1 ? `Install ${missing[0].manifest.name}` : `Install all ${missing.length}`),
    ].filter(Boolean),
  );
}

async function installWanted(list) {
  if (list.length === 1 || confirm(`Install ${count(list.length, 'app')} for this system?${state.profile ? '' : ' They use the data that is already on this drive.'}`)) await workThrough('install', list);
}

// ───────────── rendering: one app ─────────────

const hostOf = (url) => {
  try {
    return new URL(url).hostname;
  } catch {
    return null;
  }
};

function website(a) {
  const m = a.manifest;
  if (m.repo) return [`https://github.com/${m.repo}`, 'GitHub'];
  if (!m.homepage?.startsWith('https://')) return null;
  return [m.homepage, hostOf(m.homepage) === 'github.com' ? 'GitHub' : 'Website'];
}

function renderApp(a) {
  const m = a.manifest;
  const on = a.installed;
  const busy = state.jobs.has(a.id);
  const link = website(a);
  $('#eyebrow').replaceChildren(el('button', { type: 'button', class: 'link', 'data-act': 'back', onclick: toList }, viewName()), el('span', { 'aria-hidden': 'true', text: '/' }), m.category);
  $('#headline').textContent = m.name;
  $('#lede').textContent = m.description;
  $('#lede').hidden = false;
  $('#head-actions').replaceChildren(
    ...[
      ...mainActions(a),
      on && actButton(a, 'folder', 'Open folder', 'folder', () => run(() => api(`open-folder/${a.id}`, { method: 'POST' }))),
      link && el('a', { class: 'btn', href: link[0], target: '_blank', rel: 'noopener noreferrer', 'data-act': 'website' }, icon('out'), link[1]),
      a.hasRollback && actButton(a, 'rollback', 'Roll back', 'back', () => change(a, 'rollback'), '', busy),
      on && !state.broken.has(a.id) && canRepair(a) && actButton(a, 'repair', 'Repair', 'repair', () => repair(a), '', busy),
      on && actButton(a, 'remove', 'Uninstall', 'bin', () => doRemove(a), 'ghost', busy),
      pinButton(a),
    ].filter(Boolean),
  );

  const fact = (label, value) => el('div', {}, el('dt', { text: label }), el('dd', { text: value }));
  const para = (label, ...text) => el('p', {}, el('b', { text: `${label} ` }), ...text);
  const local = m.type === 'local-app';
  const changed = on && new Date(on.updatedAt ?? on.installedAt);
  const opens = m.launch?.console ? 'It opens in a terminal window.' : ['static', 'url'].includes(m.launch?.kind) || m.launch?.openUrl ? 'It opens in your browser.' : null;
  const notes = [
    m.offlineNote && para('Offline.', m.offlineNote),
    needs(a).length > 0 && para('Runs on.', `${named(needs(a))}. ${!on ? 'Installed along with it.' : needsMissing(a).length ? `Not installed here yet: ${named(needsMissing(a))}.` : 'VibeKey keeps its own copy, beside the apps.'}`),
    opens && para('Launching.', opens),
    on && para('Files.', 'The program is in ', el('code', { text: on.path }), on.method === 'reference' ? '. VibeKey links to that folder and does not change it.' : [m.models ? ' and its models are in ' : ' and its data is in ', el('code', { text: `Data/${a.id}${m.models ? '/models' : ''}` }), m.models ? '. Uninstalling deletes both.' : '. Uninstalling keeps the data.']),
    ...(on?.warnings ?? []).map((w) => para('Note.', w)),
  ].filter(Boolean);
  $('#page').replaceChildren(
    ...[
      jobBlock(a),
      el(
        'dl',
        { class: 'meta' },
        fact('Installed', on ? (local ? 'Yes' : on.version) : 'No'),
        fact('Latest', a.update?.resolved === false ? 'Could not be checked' : a.update?.latest ?? m.version ?? (local ? 'Local app' : 'Not checked yet')),
        on ? fact('Last changed', changed.toLocaleDateString(undefined, { dateStyle: 'medium' })) : fact('From', m.repo ?? hostOf(m.url ?? m.homepage) ?? 'This computer'),
        fact('License', m.license ?? 'Not stated'),
      ),
      notes.length > 0 && el('div', { class: 'prose' }, notes),
    ].filter(Boolean),
  );
  return [appEmoji(m)];
}

// ───────────── rendering: Voice to text ─────────────

/** The app behind one of the launcher's own pages. */
const appFor = (view) => apps().find((a) => a.manifest.launch?.kind === 'view' && a.manifest.launch.view === view);
const voiceApp = () => appFor('voice');

async function loadVoice() {
  try {
    voice.status = await api('voice');
  } catch (e) {
    toast(e.message, true);
  }
  if (state.page === 'voice') render();
}

function renderVoice() {
  const a = voiceApp();
  const s = voice.status;
  const ready = a.installed && s?.ready !== false;
  const button = (id, label, glyph, onclick, style = '', disabled = false) => el('button', { type: 'button', class: `btn ${style}`, id, disabled, onclick }, icon(glyph), label);
  $('#eyebrow').replaceChildren(el('button', { type: 'button', class: 'link', 'data-act': 'about', onclick: () => go({ app: a.id }) }, a.manifest.name));
  $('#headline').textContent = ready ? 'Turn a recording into text.' : 'Turn speech into text on this computer.';
  $('#lede').textContent = 'Works without internet, and recordings never leave this computer. Understands English and 24 other European languages.';
  $('#lede').hidden = false;

  if (!ready) {
    const job = state.jobs.has(a.id);
    const size = s?.downloadBytes ? `, ${fmtBytes(s.downloadBytes)}` : '';
    $('#head-actions').replaceChildren(button('voice-setup', job ? 'Setting up…' : s && !s.downloadBytes ? 'Set up' : `Download and set up${size}`, 'download', () => startJob(a, 'install'), 'primary', !s || job));
    const line = (label, text) => el('p', {}, el('b', { text: `${label} ` }), text);
    $('#page').replaceChildren(
      ...[
        jobBlock(a),
        el(
          'div',
          { class: 'prose', id: 'voice-check' },
          !s
            ? el('p', { text: 'Looking for speech models on this computer…' })
            : [
                s.foundHere ? line('Already here.', `${s.model} is on this computer. VibeKey checks it and copies it into its own folder.`) : line('Speech model.', `None that VibeKey can use was found on this computer, so it downloads ${s.model}.`),
                s.others.length ? line('Also found.', `${s.others.map((o) => `${o.name} (${fmtBytes(o.size)}, ${o.path})`).join('; ')}. VibeKey leaves ${s.others.length === 1 ? 'it' : 'them'} alone: the format is different.`) : null,
              ],
        ),
      ].filter(Boolean),
    );
    return ['🎙️'];
  }

  const busy = !!voice.doing;
  const recording = voice.recorder;
  $('#head-actions').replaceChildren(
    ...(recording
      ? [button('voice-stop', `Stop and transcribe, ${clock((Date.now() - recording.since) / 1000)}`, 'stop', finishRecording, 'primary'), button('voice-discard', 'Discard', 'bin', discardRecording, 'ghost')]
      : [button('voice-file', 'Choose a file', 'file', () => $('#voice-input').click(), 'primary', busy), button('voice-record', 'Record', 'voice', startRecording, '', busy)]),
  );
  const input = el('input', { type: 'file', id: 'voice-input', accept: 'audio/*,video/*', hidden: true, 'aria-label': 'Recording', onchange: (e) => e.target.files[0] && transcribeFile(e.target.files[0]) });
  $('#page').replaceChildren(
    ...[
      input,
      !recording && !busy && !voice.segments && el('p', { class: 'drop', text: 'Or drop an audio or video file anywhere on this page.' }),
      busy && el('div', { class: 'job', id: 'voice-job' }, el('div', { class: 'bar', role: 'progressbar', 'aria-label': 'Transcribing' }, el('i')), el('p', { class: 'job-text' })),
      voice.error && el('p', { class: 'failure', role: 'alert', text: voice.error }),
      el('div', { id: 'voice-result' }),
    ].filter(Boolean),
  );
  paintVoice();
  return ['🎙️'];
}

/** Progress and new sentences, without redrawing what is there: someone may be selecting text. */
function paintVoice() {
  const job = $('#voice-job');
  if (job) {
    const p = voice.progress;
    const pct = p?.received != null ? Math.min(100, Math.round((p.received / p.total) * 100)) : null;
    $('.bar', job).classList.toggle('unknown', pct == null);
    $('i', job).style.width = pct == null ? '' : `${pct}%`;
    if (pct != null) $('.bar', job).setAttribute('aria-valuenow', pct);
    $('.job-text', job).replaceChildren(voice.doing === 'read' ? `Reading ${voice.name}…` : pct == null ? `Transcribing ${voice.name}${p ? `, ${clock(p.total)} long` : ''}… ` : `${voice.name}: ${clock(p.received)} of ${clock(p.total)} `, voice.job ? el('button', { type: 'button', class: 'link', id: 'voice-cancel', onclick: stopTranscribing }, 'Stop') : '');
  }
  const result = $('#voice-result');
  if (!result || !voice.segments || (voice.doing && !voice.segments.length)) return;
  if (!result.firstChild) {
    const head = el('h2', { class: 'section', text: voice.name });
    const tools = el('div', { class: 'actions', id: 'voice-tools' });
    result.append(head, tools, el('div', { class: 'transcript', id: 'transcript' }));
  }
  const text = paragraphs(voice.segments);
  const shown = $('#transcript');
  text.forEach((t, i) => {
    const p = shown.children[i] ?? shown.appendChild(el('p'));
    if (p.textContent !== t) p.textContent = t;
  });
  if (voice.doing || $('#voice-tools').firstChild) return;
  if (!text.length) return void shown.replaceChildren(el('p', { class: 'dim', text: 'No speech was found in this recording.' }));
  const base = voice.name.replace(/\.[^.]+$/, '') || 'recording';
  const tool = (label, glyph, onclick) => el('button', { type: 'button', class: 'btn small', onclick }, icon(glyph), label);
  $('#voice-tools').append(
    tool('Copy', 'copy', async () => {
      try {
        await navigator.clipboard.writeText(text.join('\n\n'));
        toast('Copied');
      } catch {
        getSelection().selectAllChildren(shown);
        toast('The text is selected. Press Ctrl+C to copy it.');
      }
    }),
    tool('Save text', 'download', () => save(`${base}.txt`, `${text.join('\n\n')}\n`)),
    tool('Save subtitles', 'download', () => save(`${base}.srt`, subtitles(voice.segments))),
  );
}

function save(name, text) {
  const url = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
  el('a', { href: url, download: name }).click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

async function transcribeFile(file, name = file.name) {
  if (voice.doing) return toast('Wait for the current recording to finish, or stop it.', true);
  Object.assign(voice, { name, doing: 'read', job: null, progress: null, segments: null, error: null });
  if (state.page === 'voice') render();
  try {
    const body = (await toWav(file)) ?? file;
    const res = await fetch('/api/transcribe', { method: 'POST', headers: { 'x-vibekey': '1', 'content-type': 'application/octet-stream' }, body });
    const started = await res.json();
    if (!res.ok) throw new Error(started.error);
    Object.assign(voice, { doing: 'listen', job: started.id, segments: [] });
    if (state.page === 'voice') render();
    for (;;) {
      await new Promise((r) => setTimeout(r, 350));
      const job = await api(`jobs/${started.id}`);
      voice.progress = job.progress ?? null;
      voice.segments = job.transcript?.segments ?? [];
      if (job.status === 'error') throw new Error(job.error);
      if (job.status === 'done') break;
      paintVoice();
    }
    note(voiceApp()?.manifest.name ?? 'Voice to text', `Transcribed ${name}`);
  } catch (e) {
    if (e.message !== 'Stopped.') voice.error = e.message;
    if (!voice.segments?.length) voice.segments = null;
  }
  voice.doing = null;
  voice.job = null;
  if (state.page === 'voice') render();
}

const stopTranscribing = () => voice.job && api(`stop/${voice.job}`, { method: 'POST', body: {} }).catch((e) => toast(e.message, true));

async function startRecording() {
  voice.error = null;
  try {
    voice.recorder = await record();
    voice.segments = null;
    const tick = setInterval(() => {
      if (!voice.recorder) return clearInterval(tick);
      const b = $('#voice-stop');
      if (b) b.lastChild.textContent = `Stop and transcribe, ${clock((Date.now() - voice.recorder.since) / 1000)}`;
    }, 500);
  } catch (e) {
    voice.error = e.message;
  }
  render();
}

async function finishRecording() {
  const r = voice.recorder;
  voice.recorder = null;
  const when = new Date().toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).replace(/:/g, '.');
  await transcribeFile(await r.stop(), `Recording ${when}`);
}

function discardRecording() {
  voice.recorder.cancel();
  voice.recorder = null;
  render();
}

const context = (page) => ({
  apps,
  byId,
  app: () => appFor(page),
  about: (a) => go({ app: a.id }),
  active: () => state.page === page,
  installing: (id) => state.jobs.has(id),
  install: (a) => startJob(a, 'install'),
  jobBlock: (a) => jobBlock(a),
  redraw: () => state.page === page && render(),
  refresh,
  note,
  toast,
});
PAGES.convert = convertPage(context('convert'));
PAGES.maps = mapsPage(context('maps'));
PAGES.picture = picturePage(context('picture'));
PAGES.voice = {
  title: () => voiceApp().manifest.name,
  available: () => !!voiceApp(),
  enter: loadVoice,
  render: renderVoice,
  busy: () => !!voice.doing,
  drop([file]) {
    if ($('#voice-input')) void transcribeFile(file);
    else toast('Set up Voice to text first.', true);
  },
};

// ───────────── rendering: the page as a whole ─────────────

const hero = { emoji: null, drawn: '' };
function drawHero(emoji = hero.emoji) {
  if (!emoji) return;
  hero.emoji = emoji;
  const { clientWidth: w, clientHeight: h } = $('#hero');
  const key = [w, h, document.documentElement.dataset.theme, ...new Set(emoji)].slice(0, 8).join();
  if (!w || key === hero.drawn) return;
  hero.drawn = key;
  halftone($('#hero'), emoji);
}

function render() {
  if (!state.data) return;
  if (state.app && !byId(state.app)) state.app = null;
  // Redrawing replaces the control someone just used, so keyboard focus moves to its successor.
  const f = document.activeElement;
  const key = ['act', 'view', 'cat', 'app'].find((k) => f?.dataset?.[k]);
  const inCard = f?.closest?.('.card')?.dataset.id;
  const same = f?.id ? `#${CSS.escape(f.id)}` : key && `${inCard ? `.card[data-id="${CSS.escape(inCard)}"] ` : ''}[data-${key}="${CSS.escape(f.dataset[key])}"]`;

  const a = state.app ? byId(state.app) : null;
  if (state.page && !PAGES[state.page].available()) state.page = null;
  const list = onList();
  const title = a?.manifest.name ?? (state.page ? PAGES[state.page].title() : null);
  document.title = title ? `${title} · VibeKey` : 'VibeKey';
  document.body.classList.toggle('on-app', !list);
  $('#grid').hidden = !list;
  if (!list) $('#wanted').hidden = true;
  $('#page').hidden = list;
  if (!list) $('#empty').hidden = true;
  renderNav();
  const emoji = a ? renderApp(a) : state.page ? PAGES[state.page].render() : renderList();
  renderStatus();
  renderLog();
  drawHero(emoji);
  if (same && !f.isConnected) {
    // While its job runs a button is disabled, and afterwards it may be gone (Repair, Install): focus stays with the app.
    const next = $(same);
    const fallback = (inCard && $(`.card[data-id="${CSS.escape(inCard)}"] .card-open`)) || $('#headline');
    (next && !next.disabled ? next : fallback).focus({ preventScroll: true });
  }
}

function renderStatus() {
  const updates = apps().filter(hasUpdate).length;
  const at = state.data.lastCheckedAt;
  $('#check-dot').className = `dot${updates ? ' warn' : at ? ' ok' : ''}`;
  $('#check-word').textContent = state.checking ? 'Checking…' : updates ? `${updates} ready` : at ? 'Up to date' : 'Check now';
  $('#check-word').className = `word${updates && !state.checking ? ' warn' : ''}`;
  $('#btn-check').disabled = state.checking;
  $('#last-checked').textContent = at ? `Checked ${new Date(at).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}` : 'Not checked yet';
  const all = apps().filter(inKit).length;
  const have = all - kitMissing().length;
  $('#kit-dot').className = `dot${have && have === all ? ' ok' : ''}`;
  $('#kit-word').textContent = have === all ? 'Complete' : have ? 'Incomplete' : 'Not installed';
  $('#kit-summary').textContent = `${have} of ${all} installed`;
  const v = voiceApp();
  $('#status-voice').hidden = !v;
  $('#voice-dot').className = `dot${v?.installed ? ' ok' : ''}`;
  $('#voice-word').textContent = voice.doing ? 'Working' : v?.installed ? 'Ready' : 'Set up';
  $('#voice-detail').textContent = v?.installed ? 'Drop in a recording, or speak' : 'Not set up yet';
}

function renderLog() {
  const time = (d) => d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  const entry = (mark, name, word, ...detail) => el('li', { class: 'entry' }, el('span', { class: `dot ${mark}`, 'aria-hidden': 'true' }), el('span', { class: 'tag', text: name }), el('span', { class: 'word', text: word }), el('div', { class: 'detail' }, ...detail));
  const running = [...state.jobs.keys()].map(byId).filter(Boolean);
  const rows = [
    ...running.map((a) => entry('', a.manifest.name, 'Working', jobBlock(a))),
    ...state.log.map((l) => entry(l.err ? 'bad' : 'ok', l.name, time(l.at), l.text)),
  ];
  $('#log').replaceChildren(...(rows.length ? rows : [el('li', { class: 'nothing', text: 'Installs, updates and launches are listed here.' })]));
  $('#log-clear').hidden = !state.log.length;
}

// ───────────── actions ─────────────

// The multi-gigabyte installer goes last, so everything else is ready while it downloads.
const kitMissing = () => apps().filter((a) => inKit(a) && !a.installed).sort((a, b) => (a.manifest.type === 'github-installer') - (b.manifest.type === 'github-installer'));

async function installKit() {
  const missing = kitMissing();
  const big = missing.find((a) => a.manifest.type === 'github-installer');
  const warning = big ? `\n\n${big.manifest.name} downloads several GB and needs about 10 GB free. It is installed last.` : '';
  if (missing.length && confirm(`Install ${count(missing.length, 'tool')}?${warning}`)) await workThrough('install', missing);
}

/** One at a time: a failure is reported on its own card and the rest still go ahead. */
async function workThrough(kind, list) {
  if (state.batch) return;
  state.batch = kind;
  render();
  try {
    for (const a of list) if (!state.jobs.has(a.id)) await startJob(a, kind);
  } finally {
    state.batch = null;
    render();
  }
}

async function run(fn) {
  try {
    await fn();
    await refresh();
  } catch (e) {
    toast(e.message, true);
  }
}

async function launch(a) {
  if (a.manifest.launch?.kind === 'view') return go({ page: a.manifest.launch.view });
  const { name } = a.manifest;
  try {
    const plan = await api(`launch/${a.id}`, { method: 'POST' });
    toast(`Launched ${name}`);
    note(name, plan.description ? `Launched: ${plan.description}` : 'Launched');
  } catch (e) {
    toast(e.message, true);
    note(name, e.message, true);
  }
}

/** Roll back or uninstall. */
const change = (a, action) =>
  run(async () => {
    const { message } = await api(`${action}/${a.id}`, { method: 'POST' });
    state.failures.delete(a.id);
    toast(message);
    note(a.manifest.name, message);
  });

async function doRemove(a) {
  if (confirm(`Uninstall ${a.manifest.name}? ${a.manifest.models ? 'Its downloaded models are deleted too.' : `Your data in Data/${a.id}/ is kept.`}`)) await change(a, 'remove');
}

/** Not a link to a page or folder of the person's own, of which there is no copy to put right. */
const canRepair = (a) => a.manifest.type !== 'local-app' || a.installed.method === 'copy';

async function repair(a) {
  if (confirm(`Download ${a.manifest.name} again? Use this when it does not start or behaves oddly. Your data and settings are kept. Changes you made to files that came with the program are not.`)) await startJob(a, 'repair');
}

async function startJob(a, kind) {
  state.failures.delete(a.id);
  try {
    const job = await api(`${kind}/${a.id}`, { method: 'POST' });
    await trackJob(a.id, job.id, a.manifest.name);
  } catch (e) {
    toast(e.message, true);
  }
}

/** Follow a job to its end. Asking again about a job already followed returns the same promise. */
function trackJob(appId, jobId, name) {
  const known = state.jobs.get(appId);
  if (known?.jobId === jobId) return known.done;
  const cur = { jobId, progress: null };
  state.jobs.set(appId, cur);
  cur.done = followJob(appId, cur, name);
  return cur.done;
}

async function followJob(appId, cur, name) {
  render();
  try {
    let job;
    for (;;) {
      await new Promise((r) => setTimeout(r, 350));
      job = await api(`jobs/${cur.jobId}`);
      if (job.status !== 'running') break;
      cur.progress = job.progress ?? null;
      for (const block of document.querySelectorAll(`[data-job="${CSS.escape(appId)}"]`)) paintJob(block, cur);
    }
    state.jobs.delete(appId);
    if (job.status === 'error') {
      state.failures.set(appId, job.error);
      toast(`${name}: ${job.error}`, true);
      note(name, job.error, true);
    } else {
      const r = job.results?.[0];
      if (r) {
        toast(r.message);
        note(name, r.message);
      }
      for (const w of r?.warnings ?? []) if (/not found/.test(w)) toast(w, true);
    }
    await refresh();
    if (state.page) await PAGES[state.page].enter(); // what it needed may be there now
  } catch (e) {
    state.jobs.delete(appId);
    toast(e.message, true);
    render();
  }
}

async function checkUpdates() {
  if (state.checking) return;
  state.checking = true;
  render();
  try {
    const { results } = await api('check-updates', { method: 'POST', body: { catalog: true } });
    const n = results.filter((r) => r.available).length;
    const bad = results.filter((r) => !r.resolved).length;
    const text = `${n ? `${count(n, 'update')} available` : 'Everything is up to date'}${bad ? `. ${count(bad, 'app')} could not be checked` : ''}`;
    toast(text);
    note('Updates', text);
    state.checking = false;
    await refresh();
    if (n) go({ view: 'updates' });
  } catch (e) {
    toast(e.message, true);
  } finally {
    state.checking = false;
    render();
  }
}

// ───────────── Add from GitHub ─────────────

function openAdd() {
  state.inspected = null;
  $('#add-input').value = '';
  $('#add-error').hidden = true;
  $('#add-preview').hidden = true;
  $('#add-save').disabled = true;
  $('#add-install').disabled = true;
  $('#add-category').replaceChildren(...(state.data?.categories ?? []).map((c) => el('option', { value: c, text: c })));
  $('#dlg-add').showModal();
  $('#add-input').focus();
}

async function inspect() {
  const input = $('#add-input').value.trim();
  const err = $('#add-error');
  err.hidden = true;
  if (!input) return;
  const btn = $('#add-inspect');
  btn.disabled = true;
  btn.textContent = 'Inspecting…';
  try {
    const r = await api('inspect', { method: 'POST', body: { input } });
    state.inspected = r;
    $('#add-summary').replaceChildren(
      el('strong', { text: r.repo.fullName }),
      el('span', { class: 'dim', text: r.repo.description ?? 'No description' }),
      el('span', {}, `Detected: ${r.detection.reason}`),
      el('span', { class: 'dim', text: `${r.repo.license ?? 'No license'}, default branch ${r.repo.defaultBranch}${r.repo.latestRelease ? `, latest release ${r.repo.latestRelease}` : ''}` }),
    );
    $('#add-warnings').replaceChildren(...r.warnings.map((w) => el('li', { text: w })));
    $('#add-category').value = r.manifest.category;
    $('#add-manifest').value = JSON.stringify(r.manifest, null, 2);
    $('#add-preview').hidden = false;
    $('#add-save').disabled = false;
    $('#add-install').disabled = r.detection.kind === 'phone-app';
  } catch (e) {
    err.textContent = e.message;
    err.hidden = false;
  } finally {
    btn.disabled = false;
    btn.textContent = 'Inspect';
  }
}

async function saveManifest(install) {
  const err = $('#add-error');
  err.hidden = true;
  let manifest;
  try {
    manifest = JSON.parse($('#add-manifest').value);
  } catch {
    err.textContent = 'The manifest is not valid JSON.';
    err.hidden = false;
    return;
  }
  manifest.category = $('#add-category').value;
  try {
    const r = await api('add', { method: 'POST', body: { manifest, install } });
    $('#dlg-add').close();
    toast(`${r.manifest.name} added to your catalog`);
    // Followed from here, not from the refreshed state: a quick install is over by then.
    if (r.job) void trackJob(r.manifest.id, r.job.id, r.manifest.name);
    await refresh();
    go({ app: r.manifest.id });
  } catch (e) {
    err.textContent = e.message;
    err.hidden = false;
  }
}

// ───────────── Portable folder ─────────────

/** Too little for one of the larger apps, let alone its update, which needs room for both versions. */
const LOW_SPACE = 1024 ** 3;

async function loadHealthBadge(fresh = false) {
  try {
    const h = await api(`health${fresh ? '?fresh' : ''}`);
    const broken = h.apps.filter((a) => !a.ok).length;
    const ok = h.portable && !broken && !h.catalogErrors.length;
    const full = ok && h.drive?.free < LOW_SPACE;
    $('#health-dot').className = `dot ${full ? 'warn' : ok ? 'ok' : 'bad'}`;
    $('#health-word').textContent = full ? 'Almost full' : ok ? 'Good' : 'Needs attention';
    $('#health-word').className = `word${full ? ' warn' : ok ? '' : ' bad'}`;
    $('#health-label').textContent = `${fmtBytes(h.bytes.total)}, ${count(h.installedCount, 'app')} installed`;
    $('#health-sub').textContent = broken ? count(broken, 'broken app') : h.catalogErrors.length ? 'Part of a catalog could not be read' : h.drive ? `${fmtBytes(h.drive.free)} free on this drive` : '';
    const now = new Map(h.apps.filter((a) => a.repairable).map((a) => [a.id, a.problems.map((p) => p.message).join('; ')]));
    const changed = JSON.stringify([...now]) !== JSON.stringify([...state.broken]);
    state.broken = now;
    if (changed) render();
    return h;
  } catch {
    $('#health-label').textContent = 'Could not be checked';
    return null;
  }
}

function healthProblem(message) {
  if (!$('#dlg-health').open) return toast(message, true);
  // A message outside an open dialog is covered by it, and hidden from screen readers.
  $('#health-error').hidden = false;
  $('#health-error').textContent = message;
  $('#health-error').scrollIntoView({ block: 'nearest' });
}

/** `cleaned` says what deleting the rollback copies did. */
async function openHealth(cleaned) {
  $('#health-error').hidden = true;
  const h = await loadHealthBadge(true);
  if (!h) return toast('The portable folder could not be checked', true);
  state.data = await api('state'); // the check also re-reads the catalogs
  render();
  const broken = h.apps.filter((a) => !a.ok);
  const line = (ok, label, ...details) => el('li', {}, el('span', { class: `dot ${ok ? 'ok' : 'bad'}`, role: 'img', 'aria-label': ok ? 'Good' : 'Problem' }), el('div', {}, label, details.map((d) => (d.nodeType ? d : el('small', { text: d })))));
  const mend = (a) => {
    const app = a.repairable && byId(a.id);
    if (!app) return [];
    const start = () => {
      const here = state.app === a.id;
      $('#dlg-health').close();
      go({ app: a.id }); // where its progress is shown
      // Closing put focus back on the status button; arriving on another page moves it, staying does not.
      if (here) $('#headline').focus({ preventScroll: true });
      void startJob(app, 'repair');
    };
    return [el('button', { type: 'button', class: 'btn small', 'data-repair': a.id, 'aria-label': `Repair ${a.name}`, disabled: state.jobs.has(a.id), onclick: start }, icon('repair'), 'Repair')];
  };
  const size = (i) => i.program + i.data + i.previous;
  const parts = (i) => [i.program && `program ${fmtBytes(i.program)}`, i.data && `data ${fmtBytes(i.data)}`, i.previous && `previous version ${fmtBytes(i.previous)}`].filter(Boolean).join(', ');
  const largest = h.space.slice(0, 6).map((i) => el('li', {}, el('span', { class: 'name', text: i.name }), el('span', { class: 'size', text: fmtBytes(size(i)) }), el('small', { text: parts(i) })));
  const facts = [
    ['Folder', h.root],
    ['Apps', fmtBytes(h.bytes.apps)],
    ...h.otherSystems.map((o) => [`For ${o.system}`, fmtBytes(o.bytes)]),
    ['Your data', fmtBytes(h.bytes.data)],
    ['Rollback copies', fmtBytes(h.bytes.rollback)],
    ['Total', fmtBytes(h.bytes.total)],
    ...(h.drive ? [['Drive', `${fmtBytes(h.drive.free)} free of ${fmtBytes(h.drive.total)}${h.drive.format ? `, ${h.drive.format}` : ''}`]] : []),
    ['System', `${h.platform}, Node ${h.node}`],
  ];
  if (h.rate?.remaining != null) facts.push(['GitHub requests', `${h.rate.remaining} of ${h.rate.limit} left${h.rate.authenticated ? ', signed in' : ''}`]);
  const section = (title, id, items) => (items.length ? [el('h3', { text: `${title} (${items.length})` }), el('ul', { class: 'checks', id }, items)] : []);
  $('#health-body').replaceChildren(...[
    el('p', { class: h.portable ? '' : 'alert', text: h.portable ? 'Everything VibeKey needs is inside one folder. Copy or move it to another drive and it keeps working.' : 'Some apps point outside this folder and will not travel with it.' }),
    ...section('Broken apps', 'health-broken', broken.map((a) => line(false, a.name === a.id ? a.id : `${a.name} (${h.appsDir}/${a.id})`, ...a.problems.map((p) => p.message), ...mend(a)))),
    ...section('Catalog entries that could not be read', 'health-catalogs', h.catalogErrors.map((e) => line(false, e))),
    el('dl', { class: 'kv' }, facts.map(([k, v]) => [el('dt', { text: k }), el('dd', { text: v })])),
    h.drive?.advice && el('p', { class: 'dim', id: 'drive-advice', text: h.drive.advice }),
    largest.length > 0 && el('h3', { text: 'What takes the most space' }),
    largest.length > 0 && el('ul', { class: 'space', id: 'health-space' }, largest),
    cleaned && el('p', { id: 'health-cleaned', tabindex: '-1', text: cleaned }),
    h.bytes.rollback > 0 && el('button', { type: 'button', class: 'btn small', id: 'health-clean', onclick: cleanUp }, icon('bin'), `Delete rollback copies, ${fmtBytes(h.bytes.rollback)}`),
    el('h3', { text: 'Checks' }),
    el('ul', { class: 'checks', id: 'health-checks' }, h.checks.map((c) => line(c.ok, c.label, c.detail))),
    el('h3', { text: 'Catalogs' }),
    ...(state.data?.catalogs ?? [])
      .filter((c) => !c.user)
      .map((c) => {
        const toggle = (e) => run(() => api('catalogs', { method: 'POST', body: { name: c.name, enabled: e.target.checked } }));
        return el('label', { class: 'catalog-row' }, el('input', { type: 'checkbox', checked: c.enabled, 'data-catalog': c.name, onchange: toggle }), `${c.title} (${c.count})`);
      }),
    state.data?.standalone && el('p', { class: 'dim licenses' }, 'VibeKey includes Node.js and other open-source software. ', el('a', { class: 'link', href: 'licenses.txt', target: '_blank' }, 'Licenses')),
  ].filter(Boolean));
  if (!$('#dlg-health').open) $('#dlg-health').showModal();
  if (cleaned) $('#health-cleaned').focus();
}

async function cleanUp() {
  if (!confirm('Delete the previous versions of your apps? You can roll an app back again after its next update. Your data is kept.')) return;
  try {
    const { freed, removed, kept } = await api('clean', { method: 'POST', body: {} });
    const name = (id) => byId(id)?.manifest.name ?? id;
    const text = `${removed.length ? `Freed ${fmtBytes(freed)}` : 'Nothing was deleted'}${kept.length ? `. Kept ${kept.map((k) => `${name(k.id)}: ${k.reason}`).join('; ')}` : ''}`;
    note('Portable folder', text);
    await refresh();
    await openHealth(text);
  } catch (e) {
    healthProblem(e.message);
  }
}

async function importProfile(file) {
  $('#health-error').hidden = true;
  try {
    let profile;
    try {
      profile = JSON.parse(await file.text());
    } catch {
      throw new Error(`${file.name} is not a VibeKey profile.`);
    }
    const own = Array.isArray(profile?.userManifests) ? profile.userManifests.map((m) => m?.name ?? m?.id) : [];
    if (own.length && !confirm(`This profile adds ${count(own.length, 'app')} of its own to your catalog: ${own.join(', ')}.\n\nInstalling such an app can run commands on this computer. Import only a profile you trust.`)) return;
    const r = await api('import', { method: 'POST', body: profile });
    state.profile = { missing: r.missing, unavailable: r.unavailable };
    clearSearch();
    await refresh(); // names the apps the profile brought along
    const text = [
      'Profile imported',
      r.missing.length ? `${count(r.missing.length, 'app')} to install` : 'its apps are already here',
      r.manifestsKept.length && `kept your own version of ${r.manifestsKept.map((id) => byId(id)?.manifest.name ?? id).join(', ')}`,
      r.rejected.length && `${count(r.rejected.length, 'entry', 'entries')} could not be read`,
    ].filter(Boolean).join('. ');
    $('#dlg-health').close();
    toast(text);
    note('Portable folder', text);
    // Closing put focus back on the status button. What the import did is in the list, so go on to there.
    const arrive = () => ($('#wanted').hidden ? $('#headline') : $('#wanted-title')).focus();
    const installed = address({ view: 'installed' });
    if (location.hash === installed) {
      readAddress();
      arrive();
    } else {
      window.addEventListener('hashchange', arrive, { once: true }); // after readAddress, which was there first
      location.hash = installed;
    }
  } catch (e) {
    healthProblem(e.message);
  }
}

// ───────────── wiring ─────────────

document.addEventListener('keydown', (e) => {
  if (document.querySelector('dialog[open]')) return;
  const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName ?? '');
  if (e.key === '/' && !typing && !e.ctrlKey && !e.metaKey && !e.altKey) {
    e.preventDefault();
    $('#search').focus();
    $('#search').select();
  } else if (e.key === 'Escape') {
    if (document.activeElement === $('#search')) {
      clearSearch();
      $('#search').blur();
      render();
    } else if (!onList()) toList();
  }
});
$('#search').addEventListener('input', (e) => {
  state.query = e.target.value;
  if (!onList()) toList(); // results are a list, so leave this page
  else render();
});
window.addEventListener('hashchange', readAddress);
new ResizeObserver(() => drawHero()).observe($('#hero'));

function syncTheme() {
  const dark = document.documentElement.dataset.theme === 'dark';
  const label = `Switch to ${dark ? 'light' : 'dark'} theme`;
  $('#btn-theme').replaceChildren(icon(dark ? 'sun' : 'moon'));
  $('#btn-theme').setAttribute('aria-label', label);
  $('#btn-theme').title = label;
  drawHero();
}
$('#btn-theme').addEventListener('click', () => {
  const next = document.documentElement.dataset.theme === 'light' ? 'dark' : 'light';
  document.documentElement.dataset.theme = next;
  document.documentElement.dataset.picked = '1';
  try { localStorage.setItem('vibekey-theme', next); } catch { /* storage unavailable */ }
  syncTheme();
});
document.addEventListener('themechange', syncTheme);
syncTheme();

$('#btn-check').addEventListener('click', checkUpdates);
const showClosed = () => document.body.replaceChildren(el('p', { class: 'closed', text: 'VibeKey has closed. You can close this window.' }));
$('#btn-quit').append(icon('quit'));
$('#btn-quit').addEventListener('click', async () => {
  const busy = state.jobs.size || Object.values(PAGES).some((p) => p.busy());
  if (busy && !confirm('VibeKey is still working. Quit anyway?')) return;
  try {
    await api('quit', { method: 'POST', body: { force: true } });
  } catch (e) {
    return toast(e.message, true);
  }
  showClosed();
  window.close();
});
$('#btn-voice').addEventListener('click', () => go({ page: 'voice' }));
document.addEventListener('dragover', (e) => {
  if (state.page && e.dataTransfer?.types.includes('Files')) e.preventDefault();
});
document.addEventListener('drop', (e) => {
  const files = [...(e.dataTransfer?.files ?? [])];
  if (!state.page || !files.length) return;
  e.preventDefault();
  PAGES[state.page].drop(files);
});
$('#btn-kit').addEventListener('click', () => go({ view: 'kit' }));
$('#btn-health').addEventListener('click', () => openHealth());
$('#health-import').addEventListener('click', () => $('#profile-input').click());
$('#profile-input').addEventListener('change', (e) => {
  const [file] = e.target.files;
  e.target.value = ''; // so that choosing the same file again counts
  if (file) void importProfile(file);
});
$('#log-clear').addEventListener('click', () => {
  state.log = [];
  renderLog();
});
$('#add-inspect').addEventListener('click', inspect);
$('#add-input').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); inspect(); } });
$('#add-save').addEventListener('click', () => saveManifest(false));
$('#add-install').addEventListener('click', () => saveManifest(true));
for (const d of document.querySelectorAll('dialog')) {
  d.addEventListener('click', (e) => { if (e.target === d || e.target.closest('[data-close]')) d.close(); });
}

(async function init() {
  try {
    await refresh();
    readAddress();
    if (state.data.standalone) {
      $('#btn-quit').hidden = false;
      // The packaged program ends when its last window does; this connection is how it knows.
      new EventSource('/api/window').onerror = async () => {
        await new Promise((resolve) => setTimeout(resolve, 1000));
        await api('ping').catch(showClosed);
      };
    }
  } catch (e) {
    toast(`Cannot reach VibeKey: ${e.message}`, true);
  }
})();
