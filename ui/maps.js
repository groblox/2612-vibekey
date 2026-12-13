// The Maps page: download a US state, a country or a larger area, then open it without internet. States are shown by
// map.js, the others by Kiwix.

import { $, api, el, fmtBytes } from './dom.js';
import { icon } from './glyphs.js';

const post = (path) => api(path, { method: 'POST', body: {} });
/** '2026-06a' as 'June 2026'. */
const month = (version) => new Date(Number(version.slice(0, 4)), Number(version.slice(5, 7)) - 1).toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
const plain = (text) => text.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');

function remaining(seconds) {
  if (seconds < 90) return 'about a minute left';
  if (seconds < 90 * 60) return `about ${Math.round(seconds / 60)} minutes left`;
  return `about ${Math.round(seconds / 3600)} hours left`;
}

const isState = (map) => map.id.startsWith('us-');

export function mapsPage(ctx) {
  let status = null; // what /api/maps says
  let loading = false;
  let job = null; // { id, place, name, progress, since, from } while a map is fetched
  let failure = null; // { place, text }
  let opening = false;

  async function load(fresh = false) {
    loading = true;
    try {
      status = await api(`maps${fresh ? '?fresh' : ''}`);
      if (status.job && !job) void follow(status.job.id, status.job.place);
    } catch (e) {
      ctx.toast(e.message, true);
    }
    loading = false;
    ctx.redraw();
  }

  const nameOf = (id) => [...(status?.places ?? []), ...(status?.parts ?? [])].find((p) => p.id === id)?.name ?? 'Map';

  async function get(id) {
    failure = null;
    try {
      const started = await post(`map-get/${encodeURIComponent(id)}`);
      ctx.toast(`Downloading the map of ${nameOf(id)}`);
      await follow(started.id, id);
    } catch (e) {
      ctx.toast(e.message, true);
    }
  }

  async function follow(id, place) {
    const name = nameOf(place);
    job = { id, place, name, progress: null };
    ctx.redraw();
    try {
      for (;;) {
        await new Promise((r) => setTimeout(r, 500));
        const now = await api(`jobs/${id}`);
        job.progress = now.progress ?? null;
        if (now.status === 'error') throw new Error(now.error);
        if (now.status === 'done') break;
        paint();
      }
      ctx.toast(`The map of ${name} is ready`);
      ctx.note('Maps', `${name} downloaded`);
    } catch (e) {
      if (e.message !== 'Stopped.') {
        failure = { place, text: e.message };
        ctx.note('Maps', `${name}: ${e.message}`, true);
        if (!ctx.active()) ctx.toast(`${name}: ${e.message}`, true);
      }
    }
    job = null;
    await ctx.refresh(); // Kiwix may have been installed on the way
    await load();
  }

  function progressText({ phase, message, received, total } = {}) {
    if (phase === 'setup') return `${message ?? 'Setting up'}${total ? `, ${Math.floor((received / total) * 100)}%` : '…'}`;
    if (phase === 'verify') return `Checking the download, ${Math.floor((received / total) * 100)}%`;
    if (phase !== 'download') return 'Starting…';
    if (!job.since) Object.assign(job, { since: Date.now(), from: received });
    const seconds = (Date.now() - job.since) / 1000;
    const speed = (received - job.from) / seconds;
    return `${fmtBytes(received)} of ${fmtBytes(total)}${seconds > 5 && speed > 0 ? `, ${remaining((total - received) / speed)}` : ''}`;
  }

  /** In place: redrawing the page twice a second would disturb what someone is typing. */
  function paint() {
    const bar = $('#map-bar');
    if (!bar || !job) return;
    const p = job.progress ?? {};
    const part = p.total && p.received != null ? Math.round((p.received / p.total) * 100) : null;
    bar.classList.toggle('unknown', part == null);
    $('i', bar).style.width = part == null ? '' : `${part}%`;
    if (part == null) bar.removeAttribute('aria-valuenow');
    else bar.setAttribute('aria-valuenow', part);
    $('#map-progress').textContent = progressText(p);
  }

  async function open(map) {
    if (opening) return;
    opening = true;
    ctx.redraw();
    try {
      const kiwix = () => isState(map) || ctx.byId('kiwix')?.installed;
      if (!kiwix() && ctx.byId('kiwix')) await ctx.install(ctx.byId('kiwix'));
      if (kiwix()) await post(`map-open/${encodeURIComponent(map.file)}`);
    } catch (e) {
      ctx.toast(e.message, true);
    }
    opening = false;
    ctx.redraw();
  }

  async function remove(map, part = false) {
    if (!confirm(part ? `Delete what has arrived of the map of ${map.name}?` : `Delete the map of ${map.name} (${fmtBytes(map.size)})? You can download it again.`)) return;
    try {
      await post(`map-delete/${encodeURIComponent(map.file)}`);
    } catch (e) {
      ctx.toast(e.message, true);
    }
    if (failure?.place === map.id) failure = null;
    await load();
  }

  const act = (label, about, onclick, disabled = false) => el('button', { type: 'button', class: 'link', 'aria-label': `${label}: ${about}`, disabled, onclick }, label);

  function here(map) {
    const listed = status.places.find((p) => p.id === map.id);
    return el(
      'li',
      { class: 'file', 'data-map': map.id },
      el('span', { class: 'dot ok', 'aria-hidden': 'true' }),
      el('span', { class: 'name' }, map.name, ' ', el('span', { class: 'dim', text: month(map.version) })),
      el('span', { class: 'size', text: fmtBytes(map.size) }),
      el('span', { class: 'acts' }, map.newer && act(`Update, ${fmtBytes(listed.size)}`, map.name, () => get(map.id), !!job), act('Delete', map.name, () => remove(map)), el('button', { type: 'button', class: 'btn small', 'data-act': 'open-map', 'aria-label': `Open ${map.name}`, disabled: opening, onclick: () => open(map) }, icon('out'), 'Open')),
    );
  }

  function coming() {
    return el(
      'li',
      { class: 'file', 'data-map': job.place },
      el('span', { class: 'dot', 'aria-hidden': 'true' }),
      el('span', { class: 'name', text: job.name }),
      el('span', { class: 'size', id: 'map-progress', text: 'Starting…' }),
      el('span', { class: 'acts' }, el('button', { type: 'button', class: 'link', id: 'map-stop', onclick: () => post(`stop/${job.id}`).catch((e) => ctx.toast(e.message, true)) }, 'Stop')),
      el('div', { class: 'bar unknown', id: 'map-bar', role: 'progressbar', 'aria-label': `Downloading ${job.name}` }, el('i')),
    );
  }

  function paused(part) {
    const listed = status.places.find((p) => p.id === part.id);
    return el(
      'li',
      { class: 'file', 'data-map': part.id },
      el('span', { class: `dot${failure?.place === part.id ? ' bad' : ''}`, 'aria-hidden': 'true' }),
      el('span', { class: 'name', text: part.name }),
      el('span', { class: 'size', text: `${fmtBytes(part.size)}${listed ? ` of ${fmtBytes(listed.size)}` : ''}` }),
      el('span', { class: 'acts' }, act('Delete', part.name, () => remove(part, true)), act('Continue', part.name, () => get(part.id), !!job)),
      failure?.place === part.id && el('p', { class: 'failure', role: 'alert', text: failure.text }),
    );
  }

  function offer(place) {
    const has = status.maps.some((m) => m.id === place.id);
    const started = status.parts.some((m) => m.id === place.id);
    const coming = job?.place === place.id;
    const right = has
      ? el('span', { class: 'dim', text: 'Downloaded' })
      : coming
        ? el('span', { class: 'dim', text: 'Downloading' })
        : place.size > status.freeBytes
          ? el('span', { class: 'dim', text: 'Not enough space' })
          : act(started ? 'Continue' : 'Download', place.name, () => get(place.id), !!job);
    return el('li', { 'data-place': place.id, 'data-find': plain(`${place.name} ${place.id.replace(/-/g, ' ')} ${place.find}`) }, el('span', { class: 'name', text: place.name }), el('span', { class: 'size', text: fmtBytes(place.size) }), right);
  }

  function filter() {
    const words = plain($('#map-find')?.value ?? '').split(/\s+/).filter(Boolean);
    let shown = 0;
    for (const group of document.querySelectorAll('.places')) {
      let n = 0;
      for (const li of group.querySelectorAll('li')) {
        li.hidden = !words.every((w) => li.dataset.find.includes(w));
        if (!li.hidden) n++;
      }
      group.hidden = !n;
      shown += n;
    }
    $('#map-none').hidden = shown > 0;
  }

  function render() {
    const kiwix = ctx.byId('kiwix');
    const typed = $('#map-find')?.value ?? '';
    $('#eyebrow').replaceChildren('Maps');
    $('#headline').textContent = 'Keep maps that work without internet.';
    $('#lede').textContent = 'Street maps of US states and of every country, from OpenStreetMap. They do not give directions.';
    $('#lede').hidden = false;
    $('#head-actions').replaceChildren();
    if (!status) {
      $('#page').replaceChildren(el('p', { class: 'dim', text: loading ? 'Getting the list of maps…' : 'The list of maps could not be read.' }));
      return ['🗺️'];
    }
    const parts = status.parts.filter((p) => p.id !== job?.place);
    const list = (title, places) => places.length > 0 && el('section', { class: 'places' }, el('h3', { text: title }), el('ul', {}, places.map(offer)));
    $('#page').replaceChildren(
      ...[
        failure && !parts.some((p) => p.id === failure.place) && el('p', { class: 'failure', role: 'alert', text: failure.text }),
        (job || parts.length > 0 || status.maps.length > 0) && el('section', { class: 'files', id: 'maps-here' }, el('div', { class: 'files-head' }, el('h2', { class: 'section', text: 'On this drive' })), el('ul', {}, job && coming(), parts.map(paused), status.maps.map(here)), status.maps.filter(isState).length > 1 && el('p', { class: 'dim', id: 'map-together', text: 'Your states open together, as one map.' }), status.maps.some((m) => !isState(m)) && el('p', { class: 'dim', id: 'map-tip', text: 'To find a town in the map of a country, type its name at the top and pick it from the list that appears. Then zoom in.' })),
        el(
          'section',
          { class: 'files', id: 'maps-offered' },
          el('div', { class: 'files-head' }, el('h2', { class: 'section', text: 'Download a map' }), el('span', { class: 'to', text: `${fmtBytes(status.freeBytes)} free` })),
          status.error && el('p', { class: 'failure', id: 'map-offline', role: 'alert' }, `${status.error} `, act('Try again', 'list of maps', () => load(true), loading)),
          status.places.length > 0 && el('div', { class: 'asking' }, el('label', { for: 'map-find', text: 'US state or country' }), el('input', { type: 'search', id: 'map-find', value: typed, autocomplete: 'off', spellcheck: 'false', oninput: filter })),
          list('US states', status.places.filter((p) => p.group === 'state')),
          list('Larger areas', status.places.filter((p) => p.group === 'area')),
          list('Countries', status.places.filter((p) => p.group === 'country')),
          el('p', { class: 'dim', id: 'map-none', hidden: true, text: 'No map matches. Look for the state or country a place is in.' }),
        ),
        kiwix && !kiwix.installed && el('p', { class: 'dim', text: 'The first map of a country also installs Kiwix, the program that shows it.' }),
      ].filter(Boolean),
    );
    if (status.places.length) filter();
    paint();
    return ['🗺️'];
  }

  return { title: () => 'Maps', available: () => true, enter: () => load(), render, busy: () => !!job, drop: () => undefined };
}
