/**
 * The launcher's request handler. Order is the contract (API-CONTRACT.md B0/B0b):
 *   1. `Host` allowlist, for every path, health included -> 403 `E_FORBIDDEN_HOST` (DNS-rebinding defence, not auth).
 *   2. Method: anything but GET -> 405 `E_METHOD_NOT_ALLOWED`; a non-GET never reaches the apigen child (AC-G29, AC-G86).
 *   3. Routes: `/_meta/health`, `/api/**` (pass-through), otherwise the static app.
 * `/api/**` is additionally fenced: a browser request marked `Sec-Fetch-Site: cross-site|same-site` is refused (403
 * `E_FORBIDDEN_HOST`, the table's permission_denied row), and at most `MAX_INFLIGHT_UPSTREAM` exchanges are in flight (500
 * `E_SOURCE_BUSY`, the table's retryable row). No `Access-Control-*` header is ever set, on any response; every response
 * carries the hardening headers of `security.ts`.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { log } from '@adhd/sox-telemetry';
import { launcherError } from './errors';
import type { LauncherErrorReply } from './errors';
import { proxyToFront } from './front';
import type { FrontHealth } from './front';
import { SECURITY_HEADERS, clipForLog } from './security';
import type { StaticServer } from './static';

export type HealthStatus = 'ok' | 'not-ready' | 'unhealthy';

export interface HealthReply {
  readonly status: HealthStatus;
  readonly hosts?: Readonly<Record<string, string>>;
  readonly reason?: string;
}

export interface HandlerContext {
  /** The port the launcher listens on; the `Host` allowlist is `127.0.0.1:<port>` and `localhost:<port>`. */
  readonly port: number;
  /** The apigen front's private port, once the child is spawned (before that every `/api` call is unavailable). */
  readonly frontPort: () => number | undefined;
  /** True after an unexpected child exit: health is 503 `unhealthy` and nothing is proxied. */
  readonly failed: () => boolean;
  /** One live probe of the front's `/_meta/health`; never opens a store. */
  readonly probe: (frontPort: number) => Promise<FrontHealth>;
  readonly static: StaticServer;
  readonly upstreamTimeoutMs: number;
  /** Cap on concurrent proxied exchanges; a constant of the launcher, not config (AC-G72 fixes `config_schema` to four keys). */
  readonly maxInFlight?: number;
  /** Called with `true` the first time a live probe succeeds. */
  readonly onProbe?: (ok: boolean) => void;
}

/** Concurrent `/api/**` exchanges the launcher lets through to the single apigen child. */
export const MAX_INFLIGHT_UPSTREAM = 32;

export function allowedHosts(port: number): ReadonlySet<string> {
  return new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
}

export function writeError(res: ServerResponse, reply: LauncherErrorReply): void {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  res.writeHead(reply.status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...SECURITY_HEADERS });
  res.end(reply.body);
}

function writeHealth(res: ServerResponse, status: number, reply: HealthReply): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...SECURITY_HEADERS });
  res.end(JSON.stringify(reply));
}

/**
 * `/api/x?y` -> `/x?y`; undefined unless the path is under `/api/`, free of dot segments and free of `%25`. A literal percent
 * in the PATH has no legitimate use (every operation carries its ids in the query string) and `%252e%252e` is a dot segment
 * for any hop that decodes twice; the query string is forwarded untouched, `%25` included.
 */
export function upstreamPathOf(url: string): string | undefined {
  if (!url.startsWith('/api/')) return undefined;
  const upstream = url.slice('/api'.length);
  const queryAt = upstream.indexOf('?');
  const pathPart = queryAt === -1 ? upstream : upstream.slice(0, queryAt);
  if (/%25/.test(pathPart)) return undefined;
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathPart);
  } catch (error) {
    log.debug('graph-explorer.launcher.bad_path_escape', { error: String(error) });
    return undefined;
  }
  if (decoded.split('/').some((segment) => segment === '..' || segment === '.') || decoded.includes('\\') || decoded.includes('\0')) return undefined;
  return upstream;
}

async function health(ctx: HandlerContext, res: ServerResponse): Promise<void> {
  if (ctx.failed()) return writeHealth(res, 503, { status: 'unhealthy', reason: 'the apigen child exited' });
  const frontPort = ctx.frontPort();
  if (frontPort === undefined) return writeHealth(res, 503, { status: 'not-ready', reason: 'the apigen child has not been started' });
  const result = await ctx.probe(frontPort);
  ctx.onProbe?.(result.ok);
  // A child that died while we were probing is `unhealthy`, whatever the probe said.
  if (ctx.failed()) return writeHealth(res, 503, { status: 'unhealthy', reason: 'the apigen child exited' });
  if (!result.ok) return writeHealth(res, 503, { status: 'not-ready', reason: result.reason });
  return writeHealth(res, 200, { status: 'ok', hosts: result.hosts });
}

export function createRequestHandler(ctx: HandlerContext): (req: IncomingMessage, res: ServerResponse) => void {
  const hosts = allowedHosts(ctx.port);
  const maxInFlight = ctx.maxInFlight ?? MAX_INFLIGHT_UPSTREAM;
  let inFlight = 0;
  return (req, res) => {
    const host = req.headers.host?.toLowerCase();
    if (host === undefined || !hosts.has(host)) {
      return writeError(res, launcherError('E_FORBIDDEN_HOST', 'this host name is not served', `use 127.0.0.1:${ctx.port} or localhost:${ctx.port}`));
    }
    if (req.method !== 'GET') {
      res.setHeader('allow', 'GET');
      return writeError(res, launcherError('E_METHOD_NOT_ALLOWED', 'this service is read-only: only GET is served'));
    }
    const url = req.url ?? '/';
    const queryAt = url.indexOf('?');
    const pathname = queryAt === -1 ? url : url.slice(0, queryAt);

    if (pathname === '/_meta/health') {
      health(ctx, res).catch((error: unknown) => {
        log.error('graph-explorer.launcher.health_failed', { error: String(error) });
        writeHealth(res, 503, { status: 'unhealthy', reason: 'health check failed' });
      });
      return;
    }
    if (pathname === '/api' || pathname.startsWith('/api/')) {
      const site = req.headers['sec-fetch-site'];
      if (site === 'cross-site' || site === 'same-site') {
        return writeError(res, launcherError('E_FORBIDDEN_HOST', 'cross-site requests to the graph API are not served', 'open the explorer at its own address'));
      }
      const upstreamPath = upstreamPathOf(url);
      if (upstreamPath === undefined) return writeError(res, launcherError('E_NOT_FOUND', 'no such API path'));
      const frontPort = ctx.frontPort();
      if (ctx.failed() || frontPort === undefined) {
        return writeError(res, launcherError('E_SOURCE_UNAVAILABLE', 'the graph API is not running', 'retry shortly'));
      }
      if (inFlight >= maxInFlight) {
        return writeError(res, launcherError('E_SOURCE_BUSY', 'too many graph API requests are in flight', 'retry shortly'));
      }
      inFlight += 1;
      res.once('close', () => {
        inFlight -= 1;
      });
      return proxyToFront(req, res, upstreamPath, { frontPort, timeoutMs: ctx.upstreamTimeoutMs, writeError });
    }
    ctx.static
      .serve(pathname, res)
      .then((outcome) => {
        if (outcome === 'forbidden') writeError(res, launcherError('E_BAD_REQUEST', 'invalid path'));
        else if (outcome === 'not-found') writeError(res, launcherError('E_NOT_FOUND', 'not found'));
      })
      .catch((error: unknown) => {
        log.error('graph-explorer.launcher.static_failed', { pathname: clipForLog(pathname), error: String(error) });
        writeError(res, launcherError('E_NOT_FOUND', 'not found'));
      });
  };
}
