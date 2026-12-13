// The Convert files page: choose files, choose what they should become, collect the results from one folder.

import { $, api, count, el, fmtBytes } from './dom.js';
import { icon } from './glyphs.js';

/** What people usually want, best first; the first one that fits is chosen for them. */
const USUAL = {
  Pictures: ['jpg', 'png'],
  Video: ['mp4', 'mkv'],
  Sound: ['mp3', 'wav'],
  Documents: ['pdf', 'docx'],
  Spreadsheets: ['xlsx', 'pdf'],
  Presentations: ['pdf'],
  'E-books': ['epub', 'pdf'],
  Subtitles: ['srt', 'vtt'],
  Archives: ['zip', 'tar.gz'],
};

const names = (apps) => new Intl.ListFormat('en').format(apps.map((a) => a.manifest.name.replace(/ \(.*/, '')));
const extension = (name) => /\.([^.]+)$/.exec(name)?.[1].toLowerCase() ?? '';

export function convertPage(ctx) {
  let table = null;
  let items = []; // { file, ext, kind, state: 'waiting' | 'working' | 'done' | 'failed', done, made, error, to }
  const choice = {}; // kind -> format
  let running = null; // { item, job } while files are worked on
  let stopping = false;

  const load = async () => {
    try {
      table = await api('convert');
    } catch (e) {
      ctx.toast(e.message, true);
    }
    ctx.redraw();
  };

  const kindOf = (ext) => Object.entries(table.kinds).find(([, exts]) => exts.includes(ext))?.[0] ?? null;

  /** Formats that every waiting file of this kind can become. */
  function formats(kind) {
    const lists = items.filter((i) => i.kind === kind && i.state === 'waiting').map((i) => table.targets[i.ext]);
    return (lists[0] ?? []).filter((t) => lists.every((l) => l.some((x) => x.to === t.to)));
  }
  const chosen = (kind) => {
    const all = formats(kind);
    return all.find((t) => t.to === choice[kind]) ?? USUAL[kind].map((u) => all.find((t) => t.to === u)).find(Boolean) ?? all[0];
  };
  /** Tools still missing for what is chosen now. Asked of every file: two of a kind can take different routes. */
  const missing = () => {
    const ids = items.filter((i) => i.state === 'waiting').flatMap((i) => table.targets[i.ext].find((t) => t.to === chosen(i.kind)?.to)?.needs ?? []);
    return [...new Set(ids)].map(ctx.byId).filter((a) => a && !a.installed);
  };

  /** Waiting files that have a format to go to; a zip next to a tar.gz has none in common. */
  const ready = () => items.filter((i) => i.state === 'waiting' && chosen(i.kind));

  async function add(files) {
    if (!table) await load();
    if (!table) return;
    const refused = [];
    for (const file of files) {
      const ext = extension(file.name);
      const kind = kindOf(ext);
      if (kind && table.targets[ext]?.length) items.push({ file, ext, kind, state: 'waiting' });
      else refused.push(file.name);
    }
    if (refused.length) ctx.toast(`VibeKey cannot convert ${refused.length > 3 ? count(refused.length, 'of these files', 'of these files') : refused.join(', ')}.`, true);
    ctx.redraw();
  }

  async function install() {
    for (const a of missing()) await ctx.install(a);
    await load();
  }

  async function start() {
    stopping = false;
    const todo = ready();
    for (const i of todo) i.to = chosen(i.kind).to;
    for (const item of todo) {
      if (stopping) break;
      running = { item, job: null };
      Object.assign(item, { state: 'working', done: null });
      ctx.redraw();
      try {
        const res = await fetch(`/api/convert?${new URLSearchParams({ name: item.file.name, to: item.to })}`, { method: 'POST', headers: { 'x-vibekey': '1', 'content-type': 'application/octet-stream' }, body: item.file });
        const started = await res.json();
        if (!res.ok) throw new Error(started.error);
        running.job = started.id;
        if (stopping) void stop();
        for (;;) {
          await new Promise((r) => setTimeout(r, 300));
          const job = await api(`jobs/${started.id}`);
          item.done = job.progress?.received ?? null;
          if (job.status === 'error') throw new Error(job.error);
          if (job.status === 'done') {
            Object.assign(item, { state: 'done', made: job.made });
            break;
          }
          paint(item);
        }
      } catch (e) {
        Object.assign(item, stopping ? { state: 'waiting' } : { state: 'failed', error: e.message });
      }
      running = null;
      ctx.redraw();
    }
    const done = todo.filter((i) => i.state === 'done').length;
    const failed = todo.filter((i) => i.state === 'failed').length;
    if (done || failed) ctx.note('Convert files', `${count(done, 'file')} converted${failed ? `, ${failed} failed` : ''}`, !!failed);
  }

  async function stop() {
    stopping = true;
    if (running?.job) await api(`stop/${running.job}`, { method: 'POST', body: {} }).catch((e) => ctx.toast(e.message, true));
  }

  /** Progress in place, so that a redraw does not disturb the rest of the page three times a second. */
  function paint(item) {
    const bar = $('#convert-bar');
    if (!bar) return;
    bar.classList.toggle('unknown', item.done == null);
    $('i', bar).style.width = item.done == null ? '' : `${Math.round(item.done * 100)}%`;
    if (item.done != null) bar.setAttribute('aria-valuenow', Math.round(item.done * 100));
  }

  const button = (id, label, glyph, onclick, style = '', disabled = false) => el('button', { type: 'button', class: `btn ${style}`, id, disabled, onclick }, icon(glyph), label);

  function row(item) {
    const right = {
      waiting: () => (running ? el('span', { class: 'dim', text: 'Waiting' }) : el('button', { type: 'button', class: 'link', 'aria-label': `Remove ${item.file.name}`, onclick: () => ((items = items.filter((i) => i !== item)), ctx.redraw()) }, 'Remove')),
      working: () => el('button', { type: 'button', class: 'link', id: 'convert-stop', onclick: stop }, 'Stop'),
      done: () => (item.made.files ? el('span', { class: 'dim', text: `${item.made.files} files in a folder` }) : el('a', { class: 'link', href: `/api/converted/${encodeURIComponent(item.made.name)}`, download: item.made.name }, 'Save a copy')),
      failed: () => el('button', { type: 'button', class: 'link', onclick: () => (Object.assign(item, { state: 'waiting', error: null }), ctx.redraw()) }, 'Try again'),
    }[item.state]();
    return el(
      'li',
      { class: `file ${item.state}` },
      el('span', { class: `dot${item.state === 'done' ? ' ok' : item.state === 'failed' ? ' bad' : ''}`, 'aria-hidden': 'true' }),
      el('span', { class: 'name', text: item.state === 'done' ? item.made.name : item.file.name }),
      el('span', { class: 'size', text: fmtBytes(item.state === 'done' ? (item.made.size ?? item.file.size) : item.file.size) }),
      right,
      item.state === 'working' && el('div', { class: 'bar unknown', id: 'convert-bar', role: 'progressbar', 'aria-label': `Converting ${item.file.name}` }, el('i')),
      item.error && el('p', { class: 'failure', role: 'alert', text: item.error }),
    );
  }

  function render() {
    $('#eyebrow').replaceChildren('Convert files');
    $('#headline').textContent = 'Turn a file into another kind.';
    $('#lede').textContent = 'Pictures, video, sound, documents, e-books and archives. They are converted on this computer and never leave it.';
    $('#lede').hidden = false;
    const waiting = table ? ready() : [];
    const lacking = table && !running ? missing() : [];
    const installing = lacking.some((a) => ctx.installing(a.id));
    const size = lacking.reduce((n, a) => n + (table.tools[a.id] ?? 0), 0);
    const main =
      running || !waiting.length
        ? null
        : lacking.length
          ? button('convert-install', installing ? 'Installing…' : `Install ${lacking.length > 1 ? `${lacking.length} tools` : names(lacking)}, about ${size} MB`, 'download', install, 'primary', installing)
          : button('convert-start', `Convert ${count(waiting.length, 'file')}`, 'convert', start, 'primary');
    $('#head-actions').replaceChildren(
      ...[main, button('convert-choose', items.length ? 'Add files' : 'Choose files', 'file', () => $('#convert-input').click(), main || running ? '' : 'primary'), button('convert-folder', 'Open results', 'folder', () => api('open-converted', { method: 'POST', body: {} }).catch((e) => ctx.toast(e.message, true)), 'ghost')].filter(Boolean),
    );
    const input = el('input', { type: 'file', id: 'convert-input', multiple: true, hidden: true, 'aria-label': 'Files', onchange: (e) => add([...e.target.files]) });
    const groups = table ? Object.keys(table.kinds).filter((k) => items.some((i) => i.kind === k)) : [];
    $('#page').replaceChildren(
      ...[
        input,
        !items.length && el('p', { class: 'drop', text: 'Or drop files anywhere on this page.' }),
        ...lacking.filter((a) => ctx.installing(a.id)).map((a) => ctx.jobBlock(a)),
        !running && lacking.length > 0 && !installing && el('p', { class: 'dim', id: 'convert-needs', text: lacking.length > 1 ? `${names(lacking)} do these conversions. They stay installed for next time.` : `${names(lacking)} does this conversion. It stays installed for next time.` }),
        ...groups.map((kind) => {
          const list = formats(kind);
          const pick = list.length
            ? el('label', { class: 'to' }, 'to ', el('select', { id: `to-${kind}`, disabled: !!running, 'aria-label': `Turn ${kind.toLowerCase()} into`, onchange: (e) => ((choice[kind] = e.target.value), ctx.redraw()) }, list.map((t) => el('option', { value: t.to, selected: t.to === chosen(kind).to, text: t.to.toUpperCase() }))))
            : items.some((i) => i.kind === kind && i.state === 'waiting') && el('span', { class: 'dim', text: 'These have no format in common. Remove some, and convert them separately.' });
          return el('section', { class: 'files' }, el('div', { class: 'files-head' }, el('h2', { class: 'section', text: kind }), pick), el('ul', {}, items.filter((i) => i.kind === kind).map(row)));
        }),
        items.some((i) => i.state === 'done') && !running && el('p', {}, el('button', { type: 'button', class: 'link', id: 'convert-clear', onclick: () => ((items = items.filter((i) => i.state !== 'done')), ctx.redraw()) }, 'Clear finished'), ' ', el('span', { class: 'dim', text: 'Results stay in Data/converted.' })),
      ].filter(Boolean),
    );
    if (running) paint(running.item);
    return ['🔁'];
  }

  return { title: () => 'Convert files', available: () => ctx.apps().length > 0, enter: load, render, busy: () => !!running, drop: add };
}
