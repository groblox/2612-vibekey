import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { findByGlob, type Engine } from './engine.js';
import { systemTar } from './extract.js';
import { discard, isAppleDouble } from './paths.js';

// Converts files by driving portable tools of the catalog. Which tool does what is the table RULES below; a tool
// is only needed (and only then installed) for the conversions that use it.

/** Tools by package id, with roughly what they download in MB, so a person knows before agreeing to it. */
export const TOOLS: Record<string, number> = { imagemagick: 12, ffmpeg: 110, pandoc: 43, libreoffice: 375, calibre: 300 };

const PICTURES = 'jpg jpeg jfif png webp gif bmp tif tiff heic heif avif jxl jp2 ico svg psd tga dds dng cr2 cr3 nef arw orf rw2 raf'.split(' ');
const VIDEO = 'mp4 m4v mov mkv webm avi wmv flv mpg mpeg ts mts m2ts 3gp ogv vob'.split(' ');
const AUDIO = 'mp3 m4a aac wav flac ogg oga opus wma aif aiff amr ac3 mka'.split(' ');
const SUBTITLES = ['srt', 'vtt', 'ass'];
const WORD = 'docx doc odt rtf'.split(' ');
const SHEETS = 'xlsx xls xlsm ods csv'.split(' ');
const SLIDES = 'pptx ppt pps ppsx odp'.split(' ');
const TEXT = 'md markdown html htm txt rst tex org ipynb'.split(' ');
const EBOOKS = 'epub mobi azw3 azw fb2 lit pdb cbz cbr chm'.split(' ');
const ARCHIVES = 'zip 7z rar tar tgz gz xz bz2 iso cab'.split(' ');

/** What the files are, for showing similar ones together. */
export const KINDS: Record<string, string[]> = {
  Pictures: PICTURES,
  Video: VIDEO,
  Sound: AUDIO,
  Documents: [...WORD, ...TEXT, 'pdf'],
  Spreadsheets: SHEETS,
  Presentations: SLIDES,
  'E-books': EBOOKS,
  Subtitles: SUBTITLES,
  Archives: ARCHIVES,
};

type Step = 'imagemagick' | 'ffmpeg' | 'pandoc' | 'libreoffice' | 'calibre' | 'pdf-pages' | 'tar' | 'sips';
/** Steps that may rightly take hours; the others are stuck if they take more than ten minutes. */
const LONG: Step[] = ['ffmpeg', 'calibre', 'pdf-pages', 'tar'];
interface Rule {
  from: string[];
  to: string[];
  /** Tools in order; all but the last make the format named after the colon. */
  steps: [Step] | [`${Step}:${string}`, Step];
}

const SOUND_OUT = ['mp3', 'm4a', 'wav', 'flac', 'ogg', 'opus', 'aiff'];
/** The first rule whose tools are installed wins, else the first one. */
const RULES: Rule[] = [
  { from: PICTURES, to: ['jpg', 'png', 'webp', 'avif', 'jxl', 'gif', 'tiff', 'bmp', 'ico', 'pdf'], steps: ['imagemagick'] },
  { from: 'jpg jpeg jfif png webp gif bmp tif tiff heic heif avif jp2 ico psd dng cr2 cr3 nef arw orf rw2 raf'.split(' '), to: ['jpg', 'png', 'gif', 'tiff', 'bmp', 'pdf'], steps: ['sips'] },
  { from: [...VIDEO, 'gif'], to: ['mp4', 'mkv', 'mov', 'webm', 'gif'], steps: ['ffmpeg'] },
  { from: [...VIDEO, ...AUDIO], to: SOUND_OUT, steps: ['ffmpeg'] },
  { from: SUBTITLES, to: SUBTITLES, steps: ['ffmpeg'] },
  // No plain text here: LibreOffice 26.8 never finishes writing it when the document ends with a table.
  { from: WORD, to: ['pdf', 'docx', 'odt', 'rtf', 'html'], steps: ['libreoffice'] },
  { from: ['docx', 'odt', 'epub', ...TEXT], to: ['docx', 'odt', 'html', 'md', 'txt', 'epub', 'rtf', 'tex', 'rst'], steps: ['pandoc'] },
  { from: ['doc', 'rtf'], to: ['md', 'txt', 'epub'], steps: ['libreoffice:docx', 'pandoc'] },
  { from: TEXT, to: ['pdf'], steps: ['pandoc:docx', 'libreoffice'] },
  { from: SHEETS, to: ['xlsx', 'csv', 'ods', 'pdf', 'html'], steps: ['libreoffice'] },
  { from: SLIDES, to: ['pdf', 'pptx', 'odp'], steps: ['libreoffice'] },
  { from: ['pdf'], to: ['jpg', 'png'], steps: ['pdf-pages'] },
  { from: [...EBOOKS, 'pdf'], to: ['epub', 'pdf', 'mobi', 'azw3', 'docx', 'txt'], steps: ['calibre'] },
  { from: [...WORD.filter((x) => x !== 'doc'), 'html', 'htm', 'md', 'txt'], to: ['mobi', 'azw3'], steps: ['calibre'] },
  { from: ARCHIVES, to: ['zip', 'tar.gz'], steps: ['tar'] },
];

const SAME: Record<string, string> = { jpeg: 'jpg', jfif: 'jpg', tif: 'tiff', heif: 'heic', htm: 'html', markdown: 'md', aif: 'aiff', oga: 'ogg', tgz: 'tar.gz' };

/** `photo.JPEG` -> `jpeg`; `backup.tar.gz` -> `tar.gz`'s last part, which the table lists as `gz`. */
export const extensionOf = (name: string): string => path.extname(name).slice(1).toLowerCase();

const toolOf = (step: string): string => step.split(':')[0]!;
/** The package a step needs; tar and sips belong to the system. */
const packageOf = (step: string): string | null => (toolOf(step) === 'pdf-pages' ? 'calibre' : toolOf(step) === 'tar' || toolOf(step) === 'sips' ? null : toolOf(step));

export interface Target {
  to: string;
  /** Packages to install first. */
  needs: string[];
}

export class Converter {
  /** `start` runs a program; replaced in tests. */
  constructor(
    private readonly engine: Engine,
    private readonly start: RunTool = runTool,
  ) {}

  private rule(from: string, to: string): { rule: Rule; needs: string[] } | null {
    if ((SAME[from] ?? from) === to) return null;
    const offered = new Set(this.engine.listApps().map((a) => a.manifest.id));
    const fits = RULES.filter((r) => r.from.includes(from) && r.to.includes(to) && r.steps.every((s) => (toolOf(s) === 'sips' ? this.engine.platform === 'darwin' : !packageOf(s) || offered.has(packageOf(s)!))));
    const all = fits.map((rule) => ({ rule, needs: [...new Set(rule.steps.map(packageOf))].filter((p): p is string => !!p && !this.engine.getInstalled(p)) }));
    return all.find((r) => !r.needs.length) ?? all[0] ?? null;
  }

  targets(from: string): Target[] {
    const seen = new Set(RULES.filter((r) => r.from.includes(from)).flatMap((r) => r.to));
    return [...seen].flatMap((to) => {
      const r = this.rule(from, to);
      return r ? [{ to, needs: r.needs }] : [];
    });
  }

  /** Everything the page needs to know, by file extension. */
  table(): { kinds: Record<string, string[]>; targets: Record<string, Target[]>; tools: Record<string, number> } {
    const all = [...new Set(Object.values(KINDS).flat())];
    return { kinds: KINDS, targets: Object.fromEntries(all.map((x) => [x, this.targets(x)])), tools: TOOLS };
  }

  /** Where results go when no folder is named. */
  get outDir(): string {
    return path.join(this.engine.paths.data, 'converted');
  }

  /** A private folder for one conversion. Ones left by a crash are cleared here after a day. */
  workDir(): string {
    const base = path.join(this.outDir, '.tmp');
    fs.mkdirSync(base, { recursive: true });
    for (const name of fs.readdirSync(base)) {
      const old = path.join(base, name);
      try {
        if (Date.now() - fs.statSync(old).mtimeMs > 24 * 3600_000) fs.rmSync(old, { recursive: true, force: true });
      } catch {
        /* in use or just removed */
      }
    }
    return fs.mkdtempSync(path.join(base, randomBytes(4).toString('hex')));
  }

  /**
   * Convert `file`, called `name` by the person, and put the result in `outDir` without replacing anything.
   * Returns the new file, or a folder when one file became several (the pages of a PDF, the sheets of a workbook).
   */
  async convert(file: string, name: string, to: string, opts: ConvertOptions = {}): Promise<string> {
    const from = extensionOf(name);
    const found = this.rule(from, to);
    if (!found) throw new Error(`VibeKey cannot turn ${from ? `.${from}` : 'files without an extension'} into .${to}.`);
    if (found.needs.length) throw new Error(`This needs ${found.needs.map((id) => this.engine.listApps().find((a) => a.manifest.id === id)?.manifest.name ?? id).join(' and ')}, which is not installed.`);
    const base = safeName(name.slice(0, name.length - path.extname(name).length).replace(/\.tar$/i, ''));
    const work = this.workDir();
    try {
      // The tools get a plain name: what a file is called must never be read as an option or a pattern.
      let input = path.join(work, `in.${from}`);
      await link(file, input);
      const { steps } = found.rule;
      for (const [i, step] of steps.entries()) {
        const target = i === steps.length - 1 ? to : step.split(':')[1]!;
        const dir = path.join(work, `out${i}`);
        fs.mkdirSync(dir);
        await this.run(toolOf(step) as Step, input, target, dir, base, opts);
        opts.signal?.throwIfAborted();
        const made = fs.readdirSync(dir).filter((n) => !isAppleDouble(n) && n !== '.DS_Store' && fs.statSync(path.join(dir, n)).size > 0);
        if (!made.length) throw new Error('Nothing came out of this conversion. The file may be damaged or protected.');
        if (i < steps.length - 1) {
          input = path.join(dir, made[0]!);
          continue;
        }
        const outDir = opts.outDir ?? this.outDir;
        fs.mkdirSync(outDir, { recursive: true });
        if (made.length === 1) return await place(path.join(dir, made[0]!), outDir, base, `.${to}`);
        const inOrder = made.sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
        for (const [n, f] of inOrder.entries()) fs.renameSync(path.join(dir, f), path.join(dir, partName(f, base, n + 1, to)));
        return await place(dir, outDir, base, '');
      }
      throw new Error('unreachable');
    } catch (e) {
      if (opts.signal?.aborted) throw new Error('Stopped.');
      throw e;
    } finally {
      await discard(work);
    }
  }

  private tool(id: string, pattern: string): string {
    const info = this.engine.getInstalled(id)!;
    const file = findByGlob(this.engine.resolveAppRoot(info), pattern);
    if (!file) throw new Error(`${pattern.split('/').pop()} was not found. Install ${info.manifest.name} again to repair it.`);
    return file;
  }

  private async run(step: Step, input: string, to: string, dir: string, title: string, opts: ConvertOptions): Promise<void> {
    const exe = this.engine.platform === 'win32' ? '.exe' : '';
    const out = path.join(dir, `out.${to}`);
    const from = extensionOf(input);
    const go = (id: string | null, file: string, args: string[], onText?: (s: string) => void) =>
      this.start(file, args, { cwd: dir, ...(LONG.includes(step) ? {} : { limitMs: 10 * 60_000 }), ...(id ? { env: this.engine.appEnv(id) } : {}), ...(opts.signal ? { signal: opts.signal } : {}), ...(onText ? { onText } : {}) });
    switch (step) {
      case 'imagemagick':
        return void (await go('imagemagick', this.tool('imagemagick', `**/magick${exe}`), magickArgs(input, from, to, out)));
      case 'sips':
        return void (await go(null, '/usr/bin/sips', ['-s', 'format', to === 'jpg' ? 'jpeg' : to, ...(to === 'jpg' ? ['-s', 'formatOptions', '92'] : []), input, '--out', out]));
      case 'ffmpeg':
        return this.ffmpeg(this.tool('ffmpeg', `**/ffmpeg${exe}`), input, from, to, out, go, opts);
      case 'pandoc': {
        const reader: Record<string, string> = { md: 'markdown', markdown: 'markdown', txt: 'markdown', htm: 'html', tex: 'latex' };
        const writer: Record<string, string> = { md: 'gfm', txt: 'plain', tex: 'latex' };
        const page = to === 'html' || to === 'epub';
        // The sandbox keeps a document from pulling in other files of this computer.
        return void (await go('pandoc', this.tool('pandoc', `**/pandoc${exe}`), ['--sandbox', '-f', reader[from] ?? from, '-t', writer[to] ?? to, '-s', '--wrap=none', ...(page ? ['--metadata', `title=${title}`] : []), ...(to === 'html' ? ['--embed-resources'] : []), '-o', out, input]));
      }
      case 'libreoffice': {
        const filter: Record<string, string> = {
          csv: 'csv:Text - txt - csv (StarCalc):44,34,76,1,,0,false,true,false,false,false,-1', // UTF-8, and every sheet
          html: SHEETS.includes(from) ? 'html' : 'html:HTML (StarWriter):EmbedImages',
        };
        const program = this.tool('libreoffice', this.engine.platform === 'win32' ? '**/soffice.exe' : '**/MacOS/soffice');
        const using = (profile: string) => go('libreoffice', program, [`-env:UserInstallation=${pathToFileURL(profile).href}`, '--headless', '--norestore', '--convert-to', filter[to] ?? to, '--outdir', dir, input]);
        // Its own profile, so that it also works while LibreOffice is open. Keeping it makes the next start twice as
        // fast; when it is in use (the command line and the page at once) or broken, a throwaway one does the job.
        await using(path.join(this.engine.paths.data, 'libreoffice', 'convert')).catch((e: unknown) => {
          if (opts.signal?.aborted) throw e;
          return using(path.join(path.dirname(input), 'profile'));
        });
        return;
      }
      case 'calibre':
        return void (await go('calibre', this.tool('calibre', `**/ebook-convert${exe}`), [input, out, ...(to === 'epub' || to === 'docx' ? [] : ['--title', title])]));
      case 'pdf-pages':
        return void (await go('calibre', this.tool('calibre', `**/pdftoppm${exe}`), ['-r', '150', to === 'png' ? '-png' : '-jpeg', input, path.join(dir, 'page')]));
      case 'tar':
        // Copies the entries from one archive to the other; nothing is unpacked to the disk.
        return void (await go(null, systemTar(), ['-a', '-cf', out, `@${input}`]));
    }
  }

  private async ffmpeg(program: string, input: string, from: string, to: string, out: string, go: (id: string, file: string, args: string[], onText?: (s: string) => void) => Promise<string>, opts: ConvertOptions): Promise<void> {
    // `file` only: a playlist must not make FFmpeg fetch something from the network.
    const open = ['-nostdin', '-hide_banner', '-protocol_whitelist', 'file', '-i', input];
    const about = await go('ffmpeg', program, [...open, '-t', '0', '-f', 'null', '-']).catch((e: Error) => e.message);
    const [, h, m, s] = /Duration: (\d+):(\d+):([\d.]+)/.exec(about) ?? [];
    const seconds = h ? Number(h) * 3600 + Number(m) * 60 + Number(s) : 0;
    const codec = (kind: string): string => new RegExp(`Stream #0:\\d+.*?: ${kind}: (\\w+)`).exec(about)?.[1] ?? '';
    const variants = ffmpegVariants(from, to, codec('Video'), codec('Audio'));
    if (!SUBTITLES.includes(from) && !codec('Audio') && !codec('Video')) throw new Error('FFmpeg found no sound or video in this file. It may be damaged.');
    if (!codec('Audio') && SOUND_OUT.includes(to)) throw new Error('There is no sound in this file.');
    for (const [i, args] of variants.entries()) {
      try {
        await go('ffmpeg', program, [...open, ...args, '-progress', 'pipe:1', '-nostats', '-y', out], (text) => {
          const at = [...text.matchAll(/out_time_us=(\d+)/g)].at(-1);
          if (at && seconds) opts.onProgress?.(Math.min(1, Number(at[1]) / 1e6 / seconds));
        });
        return;
      } catch (e) {
        fs.rmSync(out, { force: true });
        if (opts.signal?.aborted || i === variants.length - 1) throw e;
      }
    }
  }
}

export interface ConvertOptions {
  outDir?: string;
  signal?: AbortSignal;
  /** 0 to 1; only sound and video can say how far they are. */
  onProgress?: (done: number) => void;
}

function magickArgs(input: string, from: string, to: string, out: string): string[] {
  const moving = to === 'gif' || to === 'webp' || to === 'pdf' || to === 'tiff';
  // A Photoshop file starts with the finished picture, then its layers; a HEIC with the photo, then its extras.
  const first = ['psd', 'heic', 'heif', 'avif'].includes(from) || (from === 'gif' && !moving);
  return [
    ...(from === 'svg' ? ['-background', 'none', '-density', '192'] : []),
    first ? `${input}[0]` : input,
    '-auto-orient',
    ...(from === 'gif' && moving ? ['-coalesce'] : []),
    // JPEG and BMP have no transparency: show it as white, not black.
    ...(to === 'jpg' || to === 'bmp' || to === 'pdf' ? ['-background', 'white', '-alpha', 'remove', '-alpha', 'off'] : []),
    ...(to === 'ico' ? ['-background', 'none', '-resize', '256x256>', '-gravity', 'center', '-extent', '%[fx:max(w,h)]x%[fx:max(w,h)]'] : []),
    ...(to === 'jpg' ? ['-quality', '92'] : to === 'webp' || to === 'avif' || to === 'jxl' ? ['-quality', '85'] : []),
    out,
  ];
}

/** Ways to make the file, best first: the next one is tried when a file has something a format cannot hold. */
function ffmpegVariants(from: string, to: string, video: string, audio: string): string[][] {
  const sound: Record<string, string[]> = {
    mp3: ['-c:a', 'libmp3lame', '-q:a', '2'],
    m4a: audio === 'aac' ? ['-c:a', 'copy'] : ['-c:a', 'aac', '-b:a', '192k'],
    wav: ['-c:a', 'pcm_s16le'],
    flac: ['-c:a', 'flac'],
    ogg: ['-c:a', 'libvorbis', '-q:a', '5'],
    opus: ['-c:a', 'libopus', '-b:a', '128k'],
    aiff: ['-c:a', 'pcm_s16be'],
  };
  if (sound[to]) {
    const plain = ['-map', '0:a:0', ...sound[to]!];
    const cover = AUDIO.includes(from) && video && ['mp3', 'm4a', 'flac'].includes(to);
    return cover ? [[...plain, '-map', '0:v:0', '-c:v', 'copy', '-disposition:v:0', 'attached_pic'], plain] : [plain];
  }
  if (SUBTITLES.includes(to)) return [[]];
  if (to === 'gif') return [['-vf', "fps=12,scale='min(640,iw)':-1:flags=lanczos,split[a][b];[a]palettegen[p];[b][p]paletteuse", '-an']];
  const main = ['-map', '0:V:0', '-map', '0:a?'];
  if (to === 'webm') return [[...main, '-c:v', 'libvpx-vp9', '-crf', '32', '-b:v', '0', '-row-mt', '1', '-cpu-used', '3', '-pix_fmt', 'yuv420p', '-c:a', 'libopus', '-b:a', '128k']];
  const encode = ['-c:v', 'libx264', '-crf', '20', '-preset', 'medium', '-pix_fmt', 'yuv420p', '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2'];
  if (to === 'mkv') return [['-map', '0:V:0', '-map', '0:a?', '-map', '0:s?', '-c', 'copy'], [...main, '-c', 'copy'], [...main, ...encode, '-c:a', 'aac', '-b:a', '192k']];
  // Most phones' and cameras' video only needs a new container: instant, and nothing is lost.
  const keep = video === 'h264' || video === 'hevc';
  const v = keep ? ['-c:v', 'copy', ...(video === 'hevc' ? ['-tag:v', 'hvc1'] : [])] : encode;
  const a = ['aac', 'mp3', 'ac3'].includes(audio) ? ['-c:a', 'copy'] : ['-c:a', 'aac', '-b:a', '192k'];
  const end = ['-movflags', '+faststart'];
  return [[...main, '-map', '0:s?', ...v, ...a, '-c:s', 'mov_text', ...end], [...main, ...v, ...a, ...end], [...main, ...encode, '-c:a', 'aac', '-b:a', '192k', ...end]];
}

/** A file name that every system accepts, close to the original. */
export function safeName(name: string): string {
  // eslint-disable-next-line no-control-regex
  const clean = name.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').replace(/^\.+|[. ]+$/g, '').trim().slice(0, 120).replace(/[. ]+$/, '');
  return !clean || /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(clean) ? `file ${clean}`.trim() : clean;
}

/** LibreOffice names a sheet's file `in-Sheet1.csv`; pages are only numbered. */
function partName(file: string, base: string, n: number, to: string): string {
  const sheet = /^in-(.+)\.csv$/.exec(file)?.[1];
  return `${base} ${sheet ? safeName(sheet) : n}.${to}`;
}

/** Hard link when possible: a video should not be copied just to be read. */
async function link(source: string, dest: string): Promise<void> {
  try {
    await fs.promises.link(source, dest);
  } catch {
    await fs.promises.copyFile(source, dest);
  }
}

/** Move a result to `dir` under the first free name: `photo.png`, `photo 2.png`, ... */
async function place(source: string, dir: string, base: string, ext: string): Promise<string> {
  for (let n = 1; ; n++) {
    const dest = path.join(dir, `${base}${n > 1 ? ` ${n}` : ''}${ext}`);
    if (fs.existsSync(dest)) continue;
    try {
      await fs.promises.rename(source, dest);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EXDEV') throw e; // another drive
      await fs.promises.cp(source, dest, { recursive: true, errorOnExist: true, force: false });
    }
    return dest;
  }
}

export type RunTool = (file: string, args: string[], opts: { cwd: string; env?: NodeJS.ProcessEnv; signal?: AbortSignal; onText?: (s: string) => void; limitMs?: number }) => Promise<string>;

/** Run a program to its end and return what it printed. */
const runTool: RunTool = (file, args, opts) =>
  new Promise((resolve, reject) => {
    const posix = process.platform !== 'win32';
    const child = spawn(file, args, { cwd: opts.cwd, env: opts.env ?? process.env, stdio: ['ignore', 'pipe', 'pipe'], detached: posix, windowsHide: true });
    let log = '';
    // The whole tree: LibreOffice and calibre do their work in a second process.
    const stop = () => {
      if (!child.pid) return;
      if (posix) {
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch {
          /* already gone */
        }
      } else spawn('taskkill', ['/pid', String(child.pid), '/t', '/f'], { stdio: 'ignore', windowsHide: true });
    };
    let late = false;
    const limit = setTimeout(() => ((late = true), stop()), opts.limitMs ?? 12 * 3600_000);
    if (opts.signal?.aborted) stop();
    opts.signal?.addEventListener('abort', stop, { once: true });
    child.stdout.setEncoding('utf8').on('data', (d: string) => (opts.onText ? opts.onText(d) : (log = (log + d).slice(-20_000))));
    child.stderr.setEncoding('utf8').on('data', (d: string) => (log = (log + d).slice(-20_000)));
    const done = () => {
      clearTimeout(limit);
      opts.signal?.removeEventListener('abort', stop);
    };
    child.on('error', (e) => (done(), reject(e)));
    child.on('close', (code) => {
      done();
      if (code === 0) resolve(log);
      else if (late) reject(new Error(`${path.basename(file).replace(/\.exe$/i, '')} got stuck on this file, so VibeKey stopped it.`));
      else reject(new Error(`${path.basename(file).replace(/\.exe$/i, '')} could not convert this file: ${log.trim().split(/\r?\n/).slice(-3).join(' ').slice(-400) || `exit code ${code}`}`));
    });
  });
