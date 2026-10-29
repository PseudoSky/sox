/**
 * Static file serving for the bundled web app (G-5 goal item 3). A parameterised root with a path-traversal guard:
 * the request path is decoded, refused if any segment starts with `.` (dotfiles and `..`), resolved against the root, and
 * refused unless the REAL path (symlinks followed) stays inside the real root. Unknown paths fall back to `index.html`
 * (SPA routing); everything under the real `<root>/assets/` is content-hashed and cached as immutable.
 * Only GET reaches this module (the gate has already answered every other method).
 */
import { createReadStream, promises as fs } from 'node:fs';
import type { ServerResponse } from 'node:http';
import { extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { log } from '@adhd/sox-telemetry';
import { SECURITY_HEADERS, clipForLog } from './security';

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

/** `served`: fully written; `aborted`: the client went away (or the read failed) after the status line, so the body was truncated. */
export type StaticOutcome = 'served' | 'aborted' | 'not-found' | 'forbidden';

export interface StaticServer {
  /** Serves `pathname` (already stripped of its query string) onto `res`; `not-found` and `forbidden` write nothing. */
  serve(pathname: string, res: ServerResponse): Promise<StaticOutcome>;
}

/**
 * True when `target` is `base` or lies under it. A path-relation test rather than `startsWith(base + sep)`, which breaks when
 * `base` is the filesystem root (`'/' + '/'` is `'//'`) and must still reject a sibling that merely shares a prefix (`/a/web-evil`).
 */
export function isInside(base: string, target: string): boolean {
  const rel = relative(base, target);
  if (isAbsolute(rel)) return false; // different drive / root on win32
  return rel !== '..' && !rel.startsWith(`..${sep}`);
}

async function isFile(path: string): Promise<boolean> {
  try {
    return (await fs.stat(path)).isFile();
  } catch (error) {
    // ENOENT / ENOTDIR is the normal "no such file" answer; anything else is worth a trace.
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') log.warn('graph-explorer.static.stat_failed', { path: clipForLog(path), error: String(error) });
    return false;
  }
}

/** Writes `path` to `res`. Settles on end, on a client abort (the read stream is destroyed so its fd closes) and on a stream error. */
function send(path: string, res: ServerResponse, cache: string): Promise<StaticOutcome> {
  return new Promise((done) => {
    const stream = createReadStream(path);
    let settled = false;
    const finish = (outcome: StaticOutcome): void => {
      if (settled) return;
      settled = true;
      done(outcome);
    };
    res.once('close', () => {
      stream.destroy();
      if (res.writableFinished) {
        finish('served');
        return;
      }
      log.warn('graph-explorer.static.client_aborted', { path: clipForLog(path) });
      finish('aborted');
    });
    stream.once('open', () => {
      res.writeHead(200, { 'content-type': TYPES[extname(path).toLowerCase()] ?? 'application/octet-stream', 'cache-control': cache, ...SECURITY_HEADERS });
      stream.pipe(res);
    });
    stream.once('error', (error) => {
      log.warn('graph-explorer.static.read_failed', { path: clipForLog(path), error: String(error) });
      if (res.headersSent) {
        res.destroy();
        finish('aborted');
      } else {
        finish('not-found');
      }
    });
    stream.once('end', () => finish('served'));
  });
}

type Located = { readonly kind: 'file'; readonly real: string } | { readonly kind: 'missing' } | { readonly kind: 'outside' };

/** `candidate` as a real file inside `realBase`: `missing` if it is not a file, `outside` if a symlink leads out of the root. */
async function locate(realBase: string, candidate: string): Promise<Located> {
  let real: string;
  try {
    real = await fs.realpath(candidate);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') log.warn('graph-explorer.static.realpath_failed', { path: clipForLog(candidate), error: String(error) });
    return { kind: 'missing' };
  }
  if (!isInside(realBase, real)) {
    log.warn('graph-explorer.static.symlink_escape', { path: clipForLog(candidate), target: clipForLog(real) });
    return { kind: 'outside' };
  }
  return (await isFile(real)) ? { kind: 'file', real } : { kind: 'missing' };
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
        log.debug('graph-explorer.static.bad_escape', { pathname: clipForLog(pathname), error: String(error) });
        return 'forbidden';
      }
      if (decoded.includes('\0')) return 'forbidden';
      // Dotfiles and dot segments (`.env`, `.git/`, `..`) are never served; `..` would also let `/assets/../x` borrow the immutable header.
      // Split on both separators: a backslash is a plain filename character on POSIX but a separator on win32, so it must not hide a dot segment.
      if (decoded.split(/[\\/]/).some((segment) => segment.startsWith('.'))) return 'forbidden';
      const target = resolve(join(base, decoded));
      if (!isInside(base, target)) return 'forbidden';
      let realBase: string;
      try {
        realBase = await fs.realpath(base);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== 'ENOENT' && code !== 'ENOTDIR') log.warn('graph-explorer.static.root_unreadable', { error: String(error) });
        return 'not-found';
      }
      const found = await locate(realBase, target);
      if (found.kind === 'outside') return 'forbidden';
      if (found.kind === 'file') return send(found.real, res, found.real.startsWith(join(realBase, 'assets') + sep) ? IMMUTABLE_CACHE : 'no-cache');
      // A path with a file extension is a missing asset, not an app route: do not mask it with index.html.
      if (extname(decoded) !== '') return 'not-found';
      const index = await locate(realBase, join(realBase, 'index.html'));
      if (index.kind === 'file') return send(index.real, res, 'no-cache');
      return 'not-found';
    },
  };
}
