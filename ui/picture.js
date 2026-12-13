// The Picture ID page: set it up, then choose, drop or paste a picture. It is named at once; after that, ask
// about it or have something in it pointed out.

import { $, api, el, fmtBytes } from './dom.js';
import { icon } from './glyphs.js';

/** An upright JPEG of a picture, at most `edge` across and, if it has to be enlarged for that, at least `area` dots. */
function jpeg(bitmap, edge, area = 0) {
  const { width, height } = bitmap;
  const scale = Math.min(edge / Math.max(width, height), Math.max(1, Math.sqrt(area / (width * height))));
  const canvas = el('canvas', { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) });
  const pen = canvas.getContext('2d');
  pen.fillStyle = '#fff'; // JPEG has no transparency
  pen.fillRect(0, 0, canvas.width, canvas.height);
  pen.imageSmoothingQuality = 'high';
  pen.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  return canvas;
}
const blobOf = (canvas) => new Promise((done) => canvas.toBlob(done, 'image/jpeg', 0.92));

/** The picture in the two sizes the model gets, or null when the browser cannot read it. */
async function read(blob) {
  let bitmap;
  try {
    bitmap = await createImageBitmap(blob, { imageOrientation: 'from-image' });
  } catch {
    return null;
  }
  // A name needs little detail, and time grows with it: without a graphics card, about 20 seconds against 50.
  // Small print and exact places need more, also of a small picture.
  const large = jpeg(bitmap, 1600, 1024 * 1024);
  return { quick: await blobOf(jpeg(bitmap, 1024)), sharp: await blobOf(large), url: large.toDataURL('image/jpeg', 0.92) };
}

const post = (path, body) => fetch(`/api/${path}`, { method: 'POST', headers: { 'x-vibekey': '1', 'content-type': 'application/octet-stream' }, body });

export function picturePage(ctx) {
  let status = null; // what /api/picture says
  let picture = null; // { name, quick, sharp, url }
  let turns = []; // newest first: { kind: 'name' | 'ask' | 'find', text, answer, boxes, error }
  let marked = null; // the turn whose boxes are on the picture
  let doing = null; // { turn, job } while the model works
  let opening = null; // name of the file being read
  let problem = null; // why a file could not be opened

  async function load() {
    try {
      status = await api('picture');
    } catch (e) {
      ctx.toast(e.message, true);
    }
    ctx.redraw();
  }

  const ready = () => ctx.app().installed && status?.ready;

  async function open(file) {
    if (!ready()) return ctx.toast('Set up Picture ID first.', true);
    if (doing || opening) return ctx.toast('Wait for the current picture to finish, or stop it.', true);
    opening = file.name || 'picture';
    problem = null;
    ctx.redraw();
    try {
      let sizes = await read(file);
      if (!sizes) {
        // iPhone, camera and Photoshop files: VibeKey has a converter for those.
        const res = await post(`picture-read?${new URLSearchParams({ name: file.name })}`, file);
        if (!res.ok) throw new Error((await res.json()).error);
        sizes = await read(await res.blob());
        if (!sizes) throw new Error('This is not a picture VibeKey can read.');
      }
      picture = { name: opening, ...sizes };
      turns = [];
      marked = null;
    } catch (e) {
      problem = e.message;
    }
    opening = null;
    if (problem) ctx.redraw();
    else await ask('name');
  }

  async function ask(kind, text = '') {
    const turn = { kind, text, answer: '', boxes: null, error: null };
    turns.unshift(turn);
    doing = { turn, job: null };
    ctx.redraw();
    try {
      const res = await post(`picture?${kind === 'name' ? '' : new URLSearchParams({ [kind]: text })}`, kind === 'name' ? picture.quick : picture.sharp);
      const started = await res.json();
      if (!res.ok) throw new Error(started.error);
      doing.job = started.id;
      ctx.redraw();
      for (;;) {
        await new Promise((r) => setTimeout(r, 250));
        const job = await api(`jobs/${started.id}`);
        turn.answer = job.answer?.text ?? '';
        if (job.status === 'error') throw new Error(job.error);
        if (job.status === 'done') {
          turn.boxes = job.answer.boxes ?? null;
          if (turn.boxes?.length) marked = turn;
          break;
        }
        const live = $('#picture-live');
        if (live && turn.answer) live.textContent = turn.answer;
      }
    } catch (e) {
      if (e.message === 'Stopped.') turns = turns.filter((t) => t !== turn || t.answer);
      else turn.error = e.message;
    }
    doing = null;
    ctx.redraw();
  }

  const stop = () => doing?.job && api(`stop/${doing.job}`, { method: 'POST', body: {} }).catch((e) => ctx.toast(e.message, true));

  const button = (id, label, glyph, onclick, style = '', disabled = false) => el('button', { type: 'button', class: `btn ${style}`, id, disabled, onclick }, icon(glyph), label);

  function setUp(a) {
    const job = ctx.installing(a.id);
    const size = status?.downloadBytes ? `, ${fmtBytes(status.downloadBytes)}` : '';
    $('#head-actions').replaceChildren(button('picture-setup', job ? 'Setting up…' : `${size ? 'Download and set up' : 'Set up'}${size}`, 'download', () => ctx.install(a).then(load), 'primary', !status || job));
    const line = (label, text) => el('p', {}, el('b', { text: `${label} ` }), text);
    $('#page').replaceChildren(
      ...[
        ctx.jobBlock(a),
        el(
          'div',
          { class: 'prose', id: 'picture-check' },
          !status
            ? el('p', { text: 'Looking for a picture model on this computer…' })
            : status.foundHere
              ? line('Already here.', `${status.model} is on this computer. VibeKey checks it and copies it into its own folder.`)
              : line('Picture model.', `None that VibeKey can use was found on this computer, so it downloads ${status.model}.`),
        ),
      ].filter(Boolean),
    );
  }

  function entry(turn) {
    const working = doing?.turn === turn;
    const found = turn.boxes && (turn.boxes.length ? `${turn.boxes.length} found.` : 'Not found in this picture.');
    return el(
      'li',
      {},
      turn.kind !== 'name' && el('p', { class: 'question', text: turn.kind === 'find' ? `Where: ${turn.text}` : turn.text }),
      working && el('div', { class: 'job' }, el('div', { class: 'bar unknown', role: 'progressbar', 'aria-label': 'Looking at the picture' }, el('i'))),
      (working || turn.answer || found) && el('p', { class: 'answer', id: working ? 'picture-live' : false, text: found ?? (turn.answer || 'Looking…') }),
      turn.boxes?.length > 0 && marked !== turn && el('button', { type: 'button', class: 'link', onclick: () => ((marked = turn), ctx.redraw()) }, 'Show on the picture'),
      turn.error && el('p', { class: 'failure', role: 'alert', text: turn.error }),
      working && el('button', { type: 'button', class: 'link', id: 'picture-stop', onclick: stop }, 'Stop'),
    );
  }

  function render() {
    const a = ctx.app();
    $('#eyebrow').replaceChildren(el('button', { type: 'button', class: 'link', 'data-act': 'about', onclick: () => ctx.about(a) }, a.manifest.name));
    $('#headline').textContent = 'Find out what is in a picture.';
    $('#lede').textContent = 'It names things, answers questions about a picture and shows where something is. Works without internet, and pictures never leave this computer.';
    $('#lede').hidden = false;
    if (!ready()) {
      setUp(a);
      return ['🖼️'];
    }
    const busy = !!(doing || opening);
    const typed = $('#picture-text')?.value ?? '';
    $('#head-actions').replaceChildren(button('picture-choose', picture ? 'Choose another picture' : 'Choose a picture', 'picture', () => $('#picture-input').click(), picture ? '' : 'primary', busy));
    const submit = (kind) => {
      const box = $('#picture-text');
      const text = box.value.trim();
      if (!text) return box.focus();
      box.value = '';
      void ask(kind, text);
    };
    const boxes = marked?.boxes ?? [];
    const percent = (n) => `${(n * 100).toFixed(2)}%`;
    $('#page').replaceChildren(
      ...[
        el('input', { type: 'file', id: 'picture-input', accept: 'image/*,.heic,.heif,.psd,.dng,.cr2,.cr3,.nef,.arw,.orf,.rw2,.raf', hidden: true, 'aria-label': 'Picture', onchange: (e) => e.target.files[0] && open(e.target.files[0]) }),
        problem && el('p', { class: 'failure', role: 'alert', text: problem }),
        opening ? el('p', { class: 'dim', text: `Opening ${opening}…` }) : !picture && el('p', { class: 'drop', text: 'Or drop or paste a picture anywhere on this page.' }),
        picture &&
          !opening &&
          el(
            'figure',
            { class: 'shot' },
            el('img', { src: picture.url, alt: picture.name }),
            boxes.map(([x1, y1, x2, y2]) => el('span', { class: 'found', title: marked.text, style: `left:${percent(x1)};top:${percent(y1)};width:${percent(x2 - x1)};height:${percent(y2 - y1)}` })),
          ),
        picture &&
          !opening &&
          el(
            'form',
            { class: 'asking', onsubmit: (e) => (e.preventDefault(), submit('ask')) },
            el('label', { for: 'picture-text', text: 'Ask a question, or name something to find' }),
            el('input', { type: 'text', id: 'picture-text', value: typed, autocomplete: 'off', maxlength: '500', disabled: busy }),
            el('button', { type: 'submit', class: 'btn', id: 'picture-ask', disabled: busy }, 'Ask'),
            el('button', { type: 'button', class: 'btn', id: 'picture-find', disabled: busy, onclick: () => submit('find') }, 'Show where'),
          ),
        picture && !opening && el('ul', { class: 'answers', id: 'picture-answers' }, turns.map(entry)),
        el('p', { class: 'dim', id: 'picture-caution', text: 'It can be wrong, and often is about exact species and places. Do not use it to decide what is safe to eat or touch.' }),
      ].filter(Boolean),
    );
    return ['🖼️'];
  }

  document.addEventListener('paste', (e) => {
    const file = [...(e.clipboardData?.files ?? [])].find((f) => f.type.startsWith('image/'));
    if (!file || !ctx.active()) return;
    e.preventDefault();
    void open(file);
  });

  return { title: () => ctx.app().manifest.name, available: () => !!ctx.app(), enter: load, render, busy: () => !!doing, drop: ([file]) => open(file) };
}
