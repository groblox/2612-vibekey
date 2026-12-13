// Static file serving, shared by the launcher and by apps that run on their own localhost port.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { pipeline } from 'node:stream';
import { isInside } from './paths.js';

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.wasm': 'application/wasm',
  '.woff2': 'font/woff2',
  '.webmanifest': 'application/manifest+json',
  '.map': 'application/json',
};

export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export function serveStatic(res: http.ServerResponse, baseDir: string, rel: string, headers: Record<string, string> = {}): void {
  let relPath = rel.replace(/^\/+/, '');
  if (relPath === '') relPath = 'index.html';
  let target: string;
  try {
    target = path.resolve(baseDir, relPath);
  } catch {
    throw new HttpError(400, 'Bad path');
  }
  if (relPath.includes('\0') || !isInside(baseDir, target)) throw new HttpError(403, 'Forbidden');
  if (fs.existsSync(target) && fs.statSync(target).isDirectory()) target = path.join(target, 'index.html');
  if (!fs.existsSync(target) || !fs.statSync(target).isFile()) throw new HttpError(404, 'Not found');
  // Refuse symlink/junction escapes from an app folder.
  const real = fs.realpathSync.native(target);
  if (!isInside(fs.realpathSync.native(baseDir), real)) throw new HttpError(403, 'Forbidden');
  const ext = path.extname(target).toLowerCase();
  res.writeHead(200, { 'content-type': MIME[ext] ?? 'application/octet-stream', 'content-length': fs.statSync(target).size, 'x-content-type-options': 'nosniff', ...headers });
  // A file that cannot be read (locked, unplugged drive) ends this response, not the server.
  pipeline(fs.createReadStream(target), res, () => undefined);
}

/** Stable per app, because browser storage is keyed by origin (and therefore by port). */
export function isolatedPort(id: string): number {
  return 4600 + (createHash('sha256').update(id).digest().readUInt16BE(0) % 300);
}

export interface IsolatedApp {
  url: string;
  close(): Promise<void>;
}

const MARKER = 'x-vibekey-app';

/**
 * Serve one installed app on its own localhost port. Unlike the sandboxed `/app/<id>/` route it gets a
 * real origin (storage, Web Serial, Web Bluetooth) that is still cross-origin to the launcher's API.
 */
export async function serveIsolated(id: string, appRoot: string, port = isolatedPort(id)): Promise<IsolatedApp> {
  const marker = createHash('sha256').update(path.resolve(appRoot)).digest('hex').slice(0, 16);
  let bound = port;
  const server = http.createServer((req, res) => {
    try {
      const host = (req.headers.host ?? '').toLowerCase();
      if (host !== `localhost:${bound}` && host !== `127.0.0.1:${bound}`) throw new HttpError(403, 'Bad Host header');
      if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'Method not allowed');
      const rel = decodeURIComponent(new URL(req.url ?? '/', 'http://localhost').pathname).replace(/^\/+/, '');
      const headers = { 'cache-control': 'no-cache', [MARKER]: marker };
      try {
        serveStatic(res, appRoot, rel, headers);
      } catch (e) {
        // Single-page apps route on the client: unknown extensionless paths get the entry page.
        if (e instanceof HttpError && e.status === 404 && !path.extname(rel)) serveStatic(res, appRoot, 'index.html', headers);
        else throw e;
      }
    } catch (e) {
      res.writeHead(e instanceof HttpError ? e.status : 400, { 'content-type': 'text/plain; charset=utf-8' });
      res.end((e as Error).message);
    }
  });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', () => resolve());
    });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw e;
    // Another VibeKey window may already be serving this very folder.
    const running = await fetch(`http://127.0.0.1:${port}/`, { method: 'HEAD', signal: AbortSignal.timeout(1500) }).catch(() => null);
    if (running?.headers.get(MARKER) === marker) return { url: `http://localhost:${port}`, close: async () => undefined };
    throw new Error(`Port ${port} is in use by another program, so "${id}" cannot be served.`);
  }
  const address = server.address();
  if (address && typeof address === 'object') bound = address.port;
  return {
    url: `http://localhost:${bound}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}
