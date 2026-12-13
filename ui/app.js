// VibeKey launcher UI — dependency-free ES module. All text is set via textContent (no innerHTML),
// so manifest data from GitHub can never inject markup.

const $ = (sel, root = document) => root.querySelector(sel);

function el(tag, attrs = {}, ...kids) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === false || v == null) continue;
    if (k === 'class') node.className = v;
    else if (k === 'text') node.textContent = v;
    else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v === true ? '' : String(v));
  }
  for (const kid of kids.flat()) if (kid != null && kid !== false) node.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
  return node;
}

async function api(path, { method = 'GET', body } = {}) {
  const res = await fetch(`/api/${path}`, {
    method,
    headers: method === 'GET' ? {} : { 'content-type': 'application/json', 'x-vibekey': '1' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let data = null;
  try {
    data = await res.json();
  } catch {
    /* non-JSON error body */
  }
  if (!res.ok) throw new Error(data?.error ?? `Request failed (${res.status})`);
  return data;
}

const fmtBytes = (n) => {
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(v >= 100 ? 0 : 1)} ${units[i]}`;
};

const hue = (s) => {
  let h = 0;
  for (const c of s) h = (h * 31 + c.charCodeAt(0)) % 360;
  return h;
};

const state = {
  data: null,
  view: 'discover',
  category: 'all',
  query: '',
  jobs: new Map(), // appId -> { jobId, progress, error }
  rowStatus: new Map(), // appId -> { text, err }
  checking: false,
  kitRunning: false,
  openMenu: null,
  inspected: null,
};

const VIEWS = [
  ['favorites', 'Favorites'],
  ['installed', 'Installed'],
  ['discover', 'Discover Catalog'],
  ['kit', 'Power Kit'],
  ['updates', 'Updates'],
];

function toast(message, err = false) {
  const t = el('div', { class: `toast${err ? ' err' : ''}`, text: message });
  $('#toasts').append(t);
  setTimeout(() => t.remove(), err ? 9000 : 5000);
}

// ───────────── data ─────────────

async function refresh() {
  state.data = await api('state');
  render();
  void loadHealthBadge();
}

const apps = () => state.data?.apps ?? [];
const hasUpdate = (a) => !!a.installed && a.update?.available === true;
const inKit = (a) => (a.manifest.tags ?? []).includes('power-kit');

function visibleApps() {
  const q = state.query.trim().toLowerCase();
  return apps().filter((a) => {
    if (state.view === 'favorites' && !a.pinned) return false;
    if (state.view === 'installed' && !a.installed) return false;
    if (state.view === 'updates' && !hasUpdate(a)) return false;
    if (state.view === 'discover' && !a.inCatalog) return false;
    if (state.view === 'kit' && !inKit(a)) return false;
    if (state.category !== 'all' && a.manifest.category !== state.category) return false;
    if (!q) return true;
    const hay = [a.manifest.name, a.manifest.id, a.manifest.description, a.manifest.category, ...(a.manifest.tags ?? [])].join(' ').toLowerCase();
    return q.split(/\s+/).every((w) => hay.includes(w));
  });
}

// ───────────── rendering ─────────────

function renderNav() {
  const list = apps();
  const counts = {
    favorites: list.filter((a) => a.pinned).length,
    installed: list.filter((a) => a.installed).length,
    discover: list.filter((a) => a.inCatalog).length,
    updates: list.filter(hasUpdate).length,
    kit: list.filter(inKit).length,
  };
  const views = $('#nav-views');
  views.replaceChildren(
    ...VIEWS.map(([key, label]) =>
      el(
        'li',
        {},
        el(
          'button',
          { 'data-view': key, 'aria-current': String(state.view === key), onclick: () => setView(key) },
          label === 'Updates' ? `Updates (${counts.updates})` : label,
          label === 'Updates' ? null : el('span', { class: 'count', text: counts[key] }),
        ),
      ),
    ),
  );
  const cats = $('#nav-cats');
  const all = [['all', 'All apps', list.length], ...(state.data?.categories ?? []).map((c) => [c, c, list.filter((a) => a.manifest.category === c).length])];
  cats.replaceChildren(
    ...all.map(([key, label, n]) =>
      el('li', {}, el('button', { 'data-cat': key, 'aria-current': String(state.category === key), onclick: () => setCategory(key) }, label, el('span', { class: 'count', text: n }))),
    ),
  );
}

function versionRow(a) {
  const row = el('div', { class: 'versions' });
  const latest = a.update?.latest;
  if (a.installed) {
    row.append(el('span', {}, 'Installed ', el('b', { text: a.installed.version })));
    if (latest && a.manifest.type !== 'local-app') row.append(el('span', {}, 'Latest ', el('b', { text: latest })));
    if (a.update?.available) row.append(el('span', { class: 'badge', text: 'Update available' }));
    else if (a.manifest.type === 'local-app') row.append(el('span', { class: 'badge local', text: a.installed.method === 'reference' ? 'Live folder' : 'Local copy' }));
  } else if (a.manifest.type === 'local-app') {
    row.append(el('span', { class: 'badge local', text: 'Local app' }));
  } else {
    row.append(el('span', { class: 'muted' }, latest ? `Latest ${latest}` : a.manifest.repo ?? (a.manifest.version ? `Version ${a.manifest.version}` : '')));
    if (a.update && a.update.resolved === false) row.append(el('span', { class: 'badge', title: a.update.error ?? '', text: 'Unresolved' }));
  }
  return row;
}

function pinButton(a) {
  return el(
    'button',
    { class: 'pin', 'aria-pressed': String(a.pinned), 'aria-label': `${a.pinned ? 'Unpin' : 'Pin'} ${a.manifest.name}`, title: a.pinned ? 'Unpin' : 'Pin to Favorites', onclick: () => run(() => api(`pin/${a.id}`, { method: 'POST', body: { pinned: !a.pinned } })) },
    (() => {
      const ns = 'http://www.w3.org/2000/svg';
      const svg = document.createElementNS(ns, 'svg');
      svg.setAttribute('width', '16');
      svg.setAttribute('height', '16');
      svg.setAttribute('viewBox', '0 0 24 24');
      const p = document.createElementNS(ns, 'path');
      p.setAttribute('d', 'M12 3.5l2.6 5.4 5.9.8-4.3 4.1 1 5.9L12 16.9 6.8 19.7l1-5.9L3.5 9.7l5.9-.8z');
      svg.append(p);
      return svg;
    })(),
  );
}

function githubUrl(a) {
  const m = a.manifest;
  if (m.repo) return `https://github.com/${m.repo}`;
  return m.homepage && m.homepage.startsWith('https://') ? m.homepage : null;
}

function card(a) {
  const m = a.manifest;
  const job = state.jobs.get(a.id);
  const status = state.rowStatus.get(a.id);
  const busy = !!job && !job.error;
  const actions = el('div', { class: 'actions' });
  if (a.installed) {
    actions.append(el('button', { class: 'btn btn-primary btn-sm', 'data-act': 'launch', disabled: busy, onclick: () => launch(a) }, 'Launch'));
    if (hasUpdate(a)) actions.append(el('button', { class: 'btn btn-warn btn-sm', 'data-act': 'update', disabled: busy, onclick: () => startJob(a, 'update') }, 'Update'));
    actions.append(el('button', { class: 'btn btn-sm', 'data-act': 'folder', onclick: () => run(() => api(`open-folder/${a.id}`, { method: 'POST' })) }, 'Open Folder'));
  } else {
    actions.append(el('button', { class: 'btn btn-primary btn-sm', 'data-act': 'install', disabled: busy, onclick: () => startJob(a, 'install') }, 'Install'));
  }
  const gh = githubUrl(a);
  if (gh) actions.append(el('a', { class: 'btn btn-ghost btn-sm', href: gh, target: '_blank', rel: 'noopener noreferrer', 'data-act': 'github' }, 'GitHub'));
  if (a.installed) actions.append(menu(a, busy));

  return el(
    'article',
    { class: 'card', role: 'listitem', 'data-id': a.id },
    el(
      'div',
      { class: 'card-top' },
      el('div', { class: 'tile', style: `background:hsl(${hue(a.id)} 45% 38%)`, 'aria-hidden': 'true', text: m.name.trim()[0]?.toUpperCase() ?? '?' }),
      el('div', { class: 'card-title' }, el('h3', { text: m.name, title: m.name }), el('div', { class: 'cat', text: m.category })),
      pinButton(a),
    ),
    el('p', { class: 'desc', text: m.description, title: m.description }),
    versionRow(a),
    state.view === 'kit' && m.offlineNote ? el('p', { class: 'offline-note' }, el('b', { text: 'Offline: ' }), m.offlineNote) : null,
    job && !job.error ? progressBar(job) : null,
    status ? el('div', { class: `status${status.err ? ' err' : ''}`, text: status.text }) : null,
    actions,
  );
}

function progressBar(job) {
  const p = job.progress;
  const pct = p?.total && p.received != null ? Math.min(100, Math.round((p.received / p.total) * 100)) : null;
  const bar = el('div', { class: `progress${pct == null ? ' indeterminate' : ''}`, role: 'progressbar', 'aria-label': 'Working' }, el('i', { style: pct == null ? '' : `width:${pct}%` }));
  const label = p ? `${p.phase}${p.message ? `: ${p.message}` : ''}${pct != null ? ` ${pct}%` : ''}` : 'starting…';
  return el('div', {}, bar, el('div', { class: 'status', text: label }));
}

function menu(a, busy) {
  const open = state.openMenu === a.id;
  const wrap = el('div', { class: 'menu more' });
  wrap.append(el('button', { class: 'btn btn-ghost btn-sm', 'aria-haspopup': 'menu', 'aria-expanded': String(open), 'aria-label': `More actions for ${a.manifest.name}`, 'data-act': 'more', onclick: (e) => { e.stopPropagation(); state.openMenu = open ? null : a.id; render(); } }, 'More'));
  if (open) {
    wrap.append(
      el(
        'div',
        { class: 'menu-pop', role: 'menu' },
        el('button', { role: 'menuitem', 'data-act': 'rollback', disabled: !a.hasRollback || busy, onclick: () => doRollback(a) }, a.hasRollback ? 'Roll back to previous' : 'No previous version'),
        el('button', { role: 'menuitem', 'data-act': 'remove', class: 'danger', disabled: busy, onclick: () => doRemove(a) }, 'Uninstall'),
      ),
    );
  }
  return wrap;
}

function render() {
  if (!state.data) return;
  renderNav();
  const list = visibleApps();
  const viewLabel = VIEWS.find(([k]) => k === state.view)[1];
  const nUpdates = apps().filter(hasUpdate).length;
  $('#view-title').textContent = state.view === 'updates' ? `Updates (${nUpdates})` : viewLabel;
  $('#view-count').textContent = `${list.length} ${list.length === 1 ? 'app' : 'apps'}${state.category !== 'all' ? ` in ${state.category}` : ''}`;
  $('#last-checked').textContent = state.data.lastCheckedAt ? `Checked ${new Date(state.data.lastCheckedAt).toLocaleTimeString()}` : 'Updates not checked yet';
  renderKit();
  $('#grid').replaceChildren(...list.map(card));
  const empty = $('#empty');
  empty.hidden = list.length > 0;
  if (list.length === 0) {
    empty.textContent =
      state.query ? `No apps match “${state.query}”.` :
      state.view === 'favorites' ? 'Nothing pinned yet. Use the star on any app to pin it here.' :
      state.view === 'installed' ? 'Nothing installed yet. Open Discover Catalog to install your first app.' :
      state.view === 'kit' ? 'No Power Kit tools are available on this system.' :
      state.view === 'updates' ? (state.data.lastCheckedAt ? 'Everything is up to date.' : 'Run “Check updates” to look for new versions.') :
      'No apps in this category.';
  }
}

// The multi-gigabyte installer goes last, so everything else is ready while it downloads.
const kitMissing = () => apps().filter((a) => inKit(a) && !a.installed).sort((a, b) => (a.manifest.type === 'github-installer') - (b.manifest.type === 'github-installer'));

function renderKit() {
  $('#kit').hidden = state.view !== 'kit';
  const all = apps().filter(inKit);
  const missing = kitMissing();
  $('#kit-summary').textContent = `${all.length - missing.length} of ${all.length} installed`;
  const button = $('#kit-install');
  button.hidden = missing.length === 0;
  button.disabled = state.kitRunning;
  button.textContent = state.kitRunning ? 'Installing…' : missing.length === all.length ? 'Install all' : `Install the other ${missing.length}`;
}

async function installKit() {
  const missing = kitMissing();
  const big = missing.find((a) => a.manifest.type === 'github-installer');
  const warning = big ? `\n\n${big.manifest.name} downloads several GB and needs about 10 GB free. It is installed last.` : '';
  if (!missing.length || !confirm(`Install ${missing.length} ${missing.length === 1 ? 'tool' : 'tools'}?${warning}`)) return;
  state.kitRunning = true;
  render();
  try {
    // One at a time: a failure is reported on its own card and the rest still install.
    for (const a of missing) await startJob(a, 'install');
  } finally {
    state.kitRunning = false;
    render();
  }
}

// ───────────── actions ─────────────

function setView(v) { state.view = v; render(); }
function setCategory(c) { state.category = c; render(); }

async function run(fn) {
  try {
    await fn();
    await refresh();
  } catch (e) {
    toast(e.message, true);
  }
}

async function launch(a) {
  try {
    const plan = await api(`launch/${a.id}`, { method: 'POST' });
    toast(`Launched ${a.manifest.name}${plan.description ? ` — ${plan.description}` : ''}`);
  } catch (e) {
    toast(e.message, true);
  }
}

async function doRollback(a) {
  state.openMenu = null;
  await run(async () => toast((await api(`rollback/${a.id}`, { method: 'POST' })).message));
}

async function doRemove(a) {
  state.openMenu = null;
  if (!confirm(`Uninstall ${a.manifest.name}? Your data in Data/${a.id}/ is kept.`)) return render();
  await run(async () => toast((await api(`remove/${a.id}`, { method: 'POST' })).message));
}

async function startJob(a, kind) {
  state.rowStatus.delete(a.id);
  try {
    const job = await api(`${kind}/${a.id}`, { method: 'POST' });
    await trackJob(a.id, job.id, a.manifest.name);
  } catch (e) {
    toast(e.message, true);
  }
}

function trackJob(appId, jobId, name) {
  state.jobs.set(appId, { jobId, progress: null });
  render();
  let finished;
  const done = new Promise((resolve) => (finished = resolve));
  const tick = async () => {
    try {
      const job = await api(`jobs/${jobId}`);
      const cur = state.jobs.get(appId);
      if (!cur) return finished();
      if (job.status === 'running') {
        cur.progress = job.progress ?? null;
        render();
        setTimeout(tick, 350);
        return;
      }
      state.jobs.delete(appId);
      if (job.status === 'error') {
        state.rowStatus.set(appId, { text: job.error, err: true });
        toast(`${name}: ${job.error}`, true);
      } else {
        const r = job.results?.[0];
        if (r) toast(r.message);
        for (const w of r?.warnings ?? []) if (/not found/.test(w)) toast(w, true);
      }
      await refresh();
      finished();
    } catch (e) {
      state.jobs.delete(appId);
      toast(e.message, true);
      render();
      finished();
    }
  };
  setTimeout(tick, 200);
  return done;
}

async function checkUpdates() {
  if (state.checking) return;
  state.checking = true;
  const btn = $('#btn-check');
  btn.disabled = true;
  btn.textContent = 'Checking…';
  try {
    const { results } = await api('check-updates', { method: 'POST', body: { catalog: true } });
    const n = results.filter((r) => r.available).length;
    const bad = results.filter((r) => !r.resolved).length;
    toast(n ? `${n} update${n === 1 ? '' : 's'} available` : 'Everything is up to date' + (bad ? ` (${bad} could not be checked)` : ''), false);
    await refresh();
    if (n) setView('updates');
  } catch (e) {
    toast(e.message, true);
  } finally {
    state.checking = false;
    btn.disabled = false;
    btn.textContent = 'Check updates';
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
    const summary = $('#add-summary');
    summary.replaceChildren(
      el('strong', { text: r.repo.fullName }),
      el('span', { class: 'muted', text: r.repo.description ?? 'No description' }),
      el('span', {}, `Detected: ${r.detection.reason}`),
      el('span', { class: 'muted', text: `${r.repo.license ?? 'No license'} · default branch ${r.repo.defaultBranch}${r.repo.latestRelease ? ` · latest release ${r.repo.latestRelease}` : ''}` }),
    );
    $('#add-warnings').replaceChildren(...r.warnings.map((w) => el('li', { text: w })));
    $('#add-category').value = r.manifest.category;
    $('#add-manifest').value = JSON.stringify(r.manifest, null, 2);
    $('#add-preview').hidden = false;
    $('#add-save').disabled = false;
    $('#add-install').disabled = false;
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
    await refresh();
    state.view = 'discover';
    state.category = 'all';
    render();
    if (install && r.job) trackJob(r.manifest.id, r.job.id, r.manifest.name);
  } catch (e) {
    err.textContent = e.message;
    err.hidden = false;
  }
}

// ───────────── Portable health ─────────────

async function loadHealthBadge() {
  try {
    const h = await api('health');
    $('#health-dot').className = `health-dot ${h.portable && h.healthy ? 'ok' : 'bad'}`;
    $('#health-label').textContent = h.portable && h.healthy ? 'Portable · self-contained' : 'Portable · needs attention';
    $('#health-sub').textContent = `${fmtBytes(h.bytes.total)} · ${h.installedCount} installed`;
    return h;
  } catch (e) {
    $('#health-sub').textContent = 'unavailable';
    return null;
  }
}

async function openHealth() {
  const h = await loadHealthBadge();
  if (!h) return toast('Could not read portable health', true);
  const total = Math.max(1, h.bytes.apps + h.bytes.data);
  const body = $('#health-body');
  const broken = h.apps.filter((a) => !a.ok);
  // replaceChildren() would print a null as text, so drop the absent sections.
  body.replaceChildren(...[
    el('p', { class: h.portable ? '' : 'error', text: h.portable ? 'Everything VibeKey needs lives inside one folder. Copy or move it to another drive and it keeps working.' : 'Some entries point outside the root and will not travel with it.' }),
    broken.length ? el('h3', { text: `Broken apps (${broken.length})` }) : null,
    broken.length
      ? el('ul', { class: 'checks', id: 'health-broken' }, broken.map((a) => el('li', {}, el('span', { class: 'mark bad', text: '!' }), el('div', {}, a.name === a.id ? a.id : `${a.name} (${h.appsDir}/${a.id})`, ...a.problems.map((p) => el('small', { text: p.message }))))))
      : null,
    el(
      'dl',
      { class: 'kv' },
      el('dt', { text: 'Root folder' }), el('dd', { text: h.root }),
      el('dt', { text: 'Disk footprint' }), el('dd', { text: `${fmtBytes(h.bytes.total)} total` }),
      el('dt', { text: 'Apps' }), el('dd', { text: fmtBytes(h.bytes.apps) }),
      el('dt', { text: 'Your data' }), el('dd', { text: fmtBytes(h.bytes.data) }),
      el('dt', { text: 'Rollback copies' }), el('dd', { text: fmtBytes(h.bytes.rollback) }),
      el('dt', { text: 'Runtime' }), el('dd', { text: `${h.platform}, Node ${h.node}` }),
    ),
    el('div', { class: 'sizebar', 'aria-hidden': 'true' }, el('i', { style: `width:${(h.bytes.apps / total) * 100}%` }), el('i', { style: `width:${(h.bytes.data / total) * 100}%` })),
    el('ul', { class: 'checks' }, h.checks.map((c) => el('li', {}, el('span', { class: `mark${c.ok ? '' : ' bad'}`, text: c.ok ? '✓' : '!' }), el('div', {}, c.label, el('small', { text: c.detail }))))),
    h.rate?.remaining != null ? el('p', { class: 'muted small', text: `GitHub API: ${h.rate.remaining}/${h.rate.limit} requests left${h.rate.authenticated ? ' (authenticated)' : ''}.` }) : null,
    el('h3', { text: 'Catalogs' }),
    ...(state.data?.catalogs ?? []).filter((c) => !c.user).map((c) =>
      el('label', { class: 'catalog-row' }, el('input', { type: 'checkbox', checked: c.enabled, 'data-catalog': c.name, onchange: (e) => run(() => api('catalogs', { method: 'POST', body: { name: c.name, enabled: e.target.checked } })) }), `${c.title} (${c.count})`),
    ),
  ].filter(Boolean));
  $('#dlg-health').showModal();
}

// ───────────── wiring ─────────────

document.addEventListener('keydown', (e) => {
  const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName ?? '');
  if (e.key === '/' && !typing && !document.querySelector('dialog[open]')) {
    e.preventDefault();
    $('#search').focus();
    $('#search').select();
  } else if (e.key === 'Escape') {
    if (document.activeElement === $('#search') && !document.querySelector('dialog[open]')) {
      $('#search').value = '';
      state.query = '';
      $('#search').blur();
      render();
    }
    if (state.openMenu) { state.openMenu = null; render(); }
  }
});
document.addEventListener('click', () => {
  if (state.openMenu) { state.openMenu = null; render(); }
});
$('#search').addEventListener('input', (e) => { state.query = e.target.value; render(); });
$('#btn-check').addEventListener('click', checkUpdates);
function syncThemeButton() {
  const light = document.documentElement.dataset.theme === 'light';
  $('#btn-theme').textContent = light ? 'Dark' : 'Light';
  $('#btn-theme').setAttribute('aria-label', light ? 'Switch to dark theme' : 'Switch to light theme');
}
$('#btn-theme').addEventListener('click', () => {
  const next = document.documentElement.dataset.theme === 'light' ? 'dark' : 'light';
  document.documentElement.dataset.theme = next;
  try { localStorage.setItem('vibekey-theme', next); } catch { /* storage unavailable */ }
  syncThemeButton();
});
syncThemeButton();
$('#btn-add').addEventListener('click', openAdd);
$('#kit-install').addEventListener('click', installKit);
$('#btn-health').addEventListener('click', openHealth);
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
    state.view = apps().some((a) => a.installed) ? 'installed' : 'discover';
    render();
    await loadHealthBadge();
  } catch (e) {
    toast(`Cannot reach VibeKey: ${e.message}`, true);
  }
})();
