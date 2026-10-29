/**
 * Static file serving for the bundled web app (G-5 goal item 3). A parameterised root with a path-traversal guard:
 * the request path is decoded, resolved against the root and refused unless the result stays inside it. Unknown paths
 * fall back to `index.html` (SPA routing); everything under `/assets/` is content-hashed and cached as immutable.
 * Only GET reaches this module (the gate has already answered every other method).
 */
import { createReadStream, promises as fs } from 'node:fs';
import type { ServerResponse } from 'node:http';
import { extname, join, resolve, sep } from 'node:path';
import { log } from '@adhd/sox-telemetry';

const TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
};

export const IMMUTABLE_CACHE = 'public, max-age=31536000, immutable';

export type StaticOutcome = 'served' | 'not-found' | 'forbidden';

export interface StaticServer {
  /** Serves `pathname` (already stripped of its query string) onto `res`; `not-found` and `forbidden` write nothing. */
  serve(pathname: string, res: ServerResponse): Promise<StaticOutcome>;
}

async function isFile(path: string): Promise<boolean> {
  try {
    return (await fs.stat(path)).isFile();
  } catch (error) {
    // ENOENT / ENOTDIR is the normal "no such file" answer; anything else is worth a trace.
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') log.warn('graph-explorer.static.stat_failed', { path, error: String(error) });
    return false;
  }
}

function send(path: string, res: ServerResponse, cache: string): Promise<StaticOutcome> {
  return new Promise((done) => {
    const stream = createReadStream(path);
    stream.once('open', () => {
      res.writeHead(200, { 'content-type': TYPES[extname(path).toLowerCase()] ?? 'application/octet-stream', 'cache-control': cache });
      stream.pipe(res);
    });
    stream.once('error', (error) => {
      log.warn('graph-explorer.static.read_failed', { path, error: String(error) });
      if (!res.headersSent) done('not-found');
      else res.destroy();
    });
    stream.once('end', () => done('served'));
  });
}

export function createStaticServer(root: string | undefined): StaticServer {
  const base = root === undefined ? undefined : resolve(root);
  return {
    async serve(pathname, res) {
      if (base === undefined) return 'not-found';
      let decoded: string;
      try {
        decoded = decodeURIComponent(pathname);
      } catch (error) {
        log.debug('graph-explorer.static.bad_escape', { pathname, error: String(error) });
        return 'forbidden';
      }
      if (decoded.includes('\0')) return 'forbidden';
      const target = resolve(join(base, decoded));
      if (target !== base && !target.startsWith(base + sep)) return 'forbidden';
      if (await isFile(target)) return send(target, res, decoded.startsWith('/assets/') ? IMMUTABLE_CACHE : 'no-cache');
      // A path with a file extension is a missing asset, not an app route: do not mask it with index.html.
      if (extname(decoded) !== '') return 'not-found';
      const index = join(base, 'index.html');
      if (await isFile(index)) return send(index, res, 'no-cache');
      return 'not-found';
    },
  };
}
