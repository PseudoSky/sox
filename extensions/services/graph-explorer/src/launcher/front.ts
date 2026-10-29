/**
 * The launcher's two conversations with the apigen front on its private loopback port: the health probe and the
 * path-preserving pass-through of `GET /api/**`. Proxied responses are piped, never parsed or re-encoded, so a body is
 * byte-identical on both sides; only an allowlist of response headers is relayed and the hardening headers of `security.ts` are set on top.
 */
import http from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { log } from '@adhd/sox-telemetry';
import { launcherError } from './errors';
import type { LauncherErrorReply } from './errors';
import { SECURITY_HEADERS, clipForLog } from './security';

export type FrontHealth =
  | { readonly ok: true; readonly hosts: Readonly<Record<string, string>> }
  | { readonly ok: false; readonly reason: string };

export type ProbeFront = (port: number, timeoutMs: number) => Promise<FrontHealth>;

/** One GET of `/_meta/health` on the front. `ok` only for a 200 whose `status` is `ok` and whose hosts are all `ready`. */
export const probeFrontHealth: ProbeFront = (port, timeoutMs) =>
  new Promise((done) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/_meta/health', timeout: timeoutMs }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (d: string) => (text += d));
      res.on('end', () => done(parseHealth(res.statusCode ?? 0, text)));
      res.on('error', (error) => done({ ok: false, reason: `response error: ${String(error)}` }));
    });
    req.once('timeout', () => req.destroy(new Error(`no answer within ${timeoutMs} ms`)));
    req.once('error', (error) => done({ ok: false, reason: String(error) }));
  });

export function parseHealth(status: number, text: string): FrontHealth {
  if (status !== 200) return { ok: false, reason: `front answered ${status}` };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    log.debug('graph-explorer.launcher.health_not_json', { error: String(error) });
    return { ok: false, reason: 'front health is not JSON' };
  }
  const body = parsed as { status?: unknown; hosts?: unknown } | null;
  if (body === null || typeof body !== 'object' || body.status !== 'ok') return { ok: false, reason: 'front health status is not ok' };
  const hosts = body.hosts;
  if (typeof hosts !== 'object' || hosts === null) return { ok: false, reason: 'front health lists no hosts' };
  const entries = Object.entries(hosts as Record<string, unknown>);
  if (entries.length === 0 || entries.some(([, v]) => v !== 'ready')) return { ok: false, reason: 'a front host is not ready' };
  return { ok: true, hosts: Object.fromEntries(entries.map(([k, v]) => [k, String(v)])) };
}

/** Response headers relayed from the front by exact name: representation metadata a same-origin `fetch` needs and nothing that acts on the browser. */
const RELAYED = new Set(['content-type', 'content-length', 'cache-control', 'etag', 'last-modified', 'expires', 'vary', 'content-encoding', 'content-language', 'age']);
/** `x-*` extension headers pass (apigen's own trace headers; a test double's marker), except those that switch browser behaviour; ours are set last in any case. */
const BROWSER_CONTROLLING_X = new Set(['x-frame-options', 'x-content-type-options', 'x-xss-protection', 'x-permitted-cross-domain-policies', 'x-dns-prefetch-control', 'x-ua-compatible', 'x-download-options']);

/**
 * The response headers worth keeping, by allowlist. Everything else is dropped: `set-cookie`, `location`, `refresh`,
 * `content-disposition`, `link`, CSP/CORP/COOP, `access-control-*` (same-origin app; none is ever emitted), hop-by-hop headers.
 * Then `SECURITY_HEADERS` are set last so the front can neither remove nor weaken them.
 */
export function filterResponseHeaders(headers: http.IncomingHttpHeaders): http.OutgoingHttpHeaders {
  const out: http.OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(headers)) {
    const lower = name.toLowerCase();
    if (value === undefined) continue;
    if (RELAYED.has(lower) || (lower.startsWith('x-') && !BROWSER_CONTROLLING_X.has(lower))) out[lower] = value;
  }
  return { ...out, ...SECURITY_HEADERS };
}

export type WriteError = (res: ServerResponse, reply: LauncherErrorReply) => void;

export interface ProxyOptions {
  readonly frontPort: number;
  /** Upper bound on the whole upstream exchange; the child enforces `query_timeout_ms` itself, this only catches a hung child. */
  readonly timeoutMs: number;
  readonly writeError: WriteError;
}

/** Forwards `GET <upstreamPath>` (path + query string, byte for byte) to the front and pipes the answer back. */
export function proxyToFront(req: IncomingMessage, res: ServerResponse, upstreamPath: string, options: ProxyOptions): void {
  const headers: http.OutgoingHttpHeaders = { host: `127.0.0.1:${options.frontPort}` };
  if (typeof req.headers.accept === 'string') headers['accept'] = req.headers.accept;
  const upstream = http.request({ host: '127.0.0.1', port: options.frontPort, method: 'GET', path: upstreamPath, headers, timeout: options.timeoutMs }, (reply) => {
    res.writeHead(reply.statusCode ?? 502, reply.statusMessage, filterResponseHeaders(reply.headers));
    reply.pipe(res);
    reply.once('error', (error) => {
      log.warn('graph-explorer.launcher.upstream_stream_failed', { path: clipForLog(upstreamPath), error: String(error) });
      res.destroy();
    });
    // A child that dies mid-body ends the stream without 'end' or 'error'; the browser must see a broken connection, not a hang.
    reply.once('close', () => {
      if (reply.complete) return;
      log.warn('graph-explorer.launcher.upstream_truncated', { path: clipForLog(upstreamPath), status: reply.statusCode ?? 0 });
      res.destroy();
    });
  });
  upstream.once('timeout', () => upstream.destroy(Object.assign(new Error(`front gave no answer within ${options.timeoutMs} ms`), { code: 'ETIMEDOUT' })));
  upstream.once('error', (error: NodeJS.ErrnoException) => {
    if (res.headersSent) {
      log.warn('graph-explorer.launcher.upstream_failed_midstream', { path: clipForLog(upstreamPath), error: String(error) });
      res.destroy();
      return;
    }
    if (error.code === 'ETIMEDOUT') {
      options.writeError(res, launcherError('E_SOURCE_TIMEOUT', error.message, 'retry with a smaller window'));
      return;
    }
    log.warn('graph-explorer.launcher.upstream_unreachable', { path: clipForLog(upstreamPath), error: String(error) });
    options.writeError(res, launcherError('E_SOURCE_UNAVAILABLE', 'the graph API is not reachable right now', 'retry shortly'));
  });
  res.once('close', () => {
    if (!res.writableFinished) upstream.destroy(); // the browser went away mid-flight
  });
  upstream.end();
}
