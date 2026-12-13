/** Minimal ustar writer (with GNU long names) so tests can craft hostile tarballs. */
export interface TarEntry {
  name: string;
  data?: string | Buffer;
  mode?: number;
  /** Symlink target. */
  link?: string;
  /** Raw type flag, e.g. '1' for a hard link. */
  type?: string;
}

function header(name: string, size: number, type: string, mode: number, link = ''): Buffer {
  const h = Buffer.alloc(512);
  h.write(name.slice(0, 100), 0);
  const octal = (n: number, at: number, length: number) => h.write(`${n.toString(8).padStart(length - 1, '0')}\0`, at);
  octal(mode, 100, 8);
  octal(0, 108, 8);
  octal(0, 116, 8);
  octal(size, 124, 12);
  octal(0, 136, 12);
  h.write(type, 156);
  h.write(link, 157);
  h.write('ustar\x0000', 257);
  h.fill(' ', 148, 156);
  let sum = 0;
  for (const b of h) sum += b;
  octal(sum, 148, 7);
  return h;
}

const padded = (b: Buffer): Buffer => Buffer.concat([b, Buffer.alloc((512 - (b.length % 512)) % 512)]);

export function makeTar(entries: TarEntry[]): Buffer {
  const out: Buffer[] = [];
  for (const e of entries) {
    const data = Buffer.from(e.data ?? '');
    const type = e.type ?? (e.link !== undefined ? '2' : e.name.endsWith('/') ? '5' : '0');
    if (e.name.length > 100) {
      const long = Buffer.from(`${e.name}\0`);
      out.push(header('././@LongLink', long.length, 'L', 0o644), padded(long));
    }
    out.push(header(e.name, data.length, type, e.mode ?? 0o644, e.link), padded(data));
  }
  out.push(Buffer.alloc(1024));
  return Buffer.concat(out);
}
