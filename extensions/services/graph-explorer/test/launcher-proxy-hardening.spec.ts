/**
 * Failure mode guarded: the launcher's `/api/**` proxy is an open door for a hostile web page or a hostile upstream: a
 * cross-site browser request reaches the store, unbounded concurrent requests exhaust the child, the child (or a bug in
 * it) can set cookies / redirects / downloads / its own CSP on the app's origin, double-encoded dot segments reach the
 * front, and attacker-controlled paths are logged unbounded.
 * Tier: S (real launcher and real loopback sockets; the apigen front is a recording loopback server).
 * Gap statement: none above S needed; the front is a double only because the real apigen front is held by `served.e2e.spec.ts`.
 * Cites: item 29965fde (G-5), security review F4, F5, F6, F8; AC-G30 (Host defence, no CORS), AC-G32 (error table of
 * API-CONTRACT.md B0: `E_FORBIDDEN_HOST` = permission_denied/403, `E_SOURCE_BUSY` = internal/500 retryable; proxied bodies byte-identical).
 * Tags: security, concurrency
 *
 * Light risk map:
 *   F4 (AC-G30/G32) -> a `Sec-Fetch-Site: cross-site|same-site` request proxied; more than the cap in flight; a slot never released.
 *   F5 (AC-G32)     -> a relayed `set-cookie`/`location`/`content-disposition`/CSP/frame/CORP header reaching the browser; the hardening headers missing on proxied, error or health responses.
 *   F6              -> `%252e%252e` or `%252f` in the `/api` path forwarded to the front.
 *   F8              -> a 5 000-character `/api` path written to the log verbatim.
 */
import type http from 'node:http';
import { log } from '@adhd/sox-telemetry';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeHarness, send } from './helpers/launcher-harness';
import type { Harness } from './helpers/launcher-harness';

vi.setConfig({ testTimeout: 20_000, hookTimeout: 20_000 });

const ID = '29965fde';
const API = '/api/graph/ping';
const harnesses: Harness[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(harnesses.splice(0).map((x) => x.cleanup()));
});
async function started(options: Parameters<typeof makeHarness>[0] = {}): Promise<Harness> {
  const harness = await makeHarness(options);
  harnesses.push(harness);
  await harness.launcher.start();
  expect(await harness.launcher.whenReady()).toBe(true);
  return harness;
}
const domainCode = (r: { json: unknown }): unknown => (r.json as { details?: { domainCode?: unknown } } | undefined)?.details?.domainCode;
const CSP = "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; worker-src 'self' blob:; connect-src 'self'; frame-ancestors 'none'";

describe(`${ID} AC-G30 hardening F4: cross-site browser requests never reach the front`, () => {
  it.each(['cross-site', 'same-site'])('Sec-Fetch-Site: %s on /api/** is 403 E_FORBIDDEN_HOST and the front sees nothing', async (site) => {
    const h = await started();
    const r = await send(h.port, 'GET', API, { 'sec-fetch-site': site });
    expect(r.status).toBe(403);
    expect(r.json).toMatchObject({ code: 'permission_denied', details: { domainCode: 'E_FORBIDDEN_HOST', retryable: false } });
    expect(h.front.apiRequests).toHaveLength(0);
  });

  it.each([['same-origin'], ['none'], [undefined]])('Sec-Fetch-Site: %s is proxied', async (site) => {
    const h = await started();
    const r = await send(h.port, 'GET', API, site === undefined ? {} : { 'sec-fetch-site': site });
    expect(r.status).toBe(200);
    expect(h.front.apiRequests).toHaveLength(1);
  });

  it('the app shell and health are still served to a cross-site navigation (only /api/** is fenced)', async () => {
    const h = await started();
    expect((await send(h.port, 'GET', '/', { 'sec-fetch-site': 'cross-site' })).status).toBe(200);
    expect((await send(h.port, 'GET', '/_meta/health', { 'sec-fetch-site': 'cross-site' })).status).toBe(200);
  });
});

describe(`${ID} AC-G32 hardening F4: the in-flight upstream cap`, () => {
  it('the 33rd concurrent /api request is 500 E_SOURCE_BUSY (retryable) without reaching the front; a freed slot is reusable', async () => {
    const h = await started();
    const held: http.ServerResponse[] = [];
    h.front.handler = (_req, res) => {
      held.push(res);
    };
    const pending = Array.from({ length: 32 }, (_, i) => send(h.port, 'GET', `${API}?i=${i}`));
    const deadline = Date.now() + 5_000;
    while (held.length < 32 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5));
    expect(held).toHaveLength(32);

    const over = await send(h.port, 'GET', `${API}?i=over`);
    expect(over.status).toBe(500);
    expect(over.json).toMatchObject({ code: 'internal', details: { domainCode: 'E_SOURCE_BUSY', retryable: true } });
    expect(h.front.apiRequests).toHaveLength(32);

    held.splice(0).forEach((res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
    });
    expect((await Promise.all(pending)).map((r) => r.status)).toEqual(Array.from({ length: 32 }, () => 200));
    h.front.handler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"again":true}');
    };
    expect((await send(h.port, 'GET', `${API}?i=after`)).status).toBe(200);
  });
});

describe(`${ID} AC-G32 hardening F5: hardening headers on every response; only an allowlist of upstream headers is relayed`, () => {
  it('proxied: upstream cookies, redirects, downloads and its own CSP/frame/CORP are dropped; ours win; end-to-end headers pass', async () => {
    const h = await started();
    h.front.handler = (_req, res) => {
      res.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'private, max-age=5',
        etag: '"abc"',
        'set-cookie': 'sid=1; Path=/',
        location: 'http://evil.example/',
        'content-disposition': 'attachment; filename=x.html',
        'content-security-policy': 'default-src *',
        'x-frame-options': 'ALLOWALL',
        'cross-origin-resource-policy': 'cross-origin',
        'x-content-type-options': 'sniff',
        'x-keep': '1',
      });
      res.end('{"ok":true}');
    };
    const r = await send(h.port, 'GET', API);
    expect(r.status).toBe(200);
    expect(r.text).toBe('{"ok":true}');
    expect(r.headers['set-cookie']).toBeUndefined();
    expect(r.headers['location']).toBeUndefined();
    expect(r.headers['content-disposition']).toBeUndefined();
    expect(r.headers['content-security-policy']).toBe(CSP);
    expect(r.headers['x-frame-options']).toBe('DENY');
    expect(r.headers['cross-origin-resource-policy']).toBe('same-origin');
    expect(r.headers['x-content-type-options']).toBe('nosniff');
    expect(r.headers['content-type']).toBe('application/json; charset=utf-8');
    expect(r.headers['cache-control']).toBe('private, max-age=5');
    expect(r.headers['etag']).toBe('"abc"');
    expect(r.headers['x-keep']).toBe('1');
  });

  it.each([
    ['launcher error (404)', '/api/%2e%2e/x', {}],
    ['launcher error (403 host)', API, { host: 'evil.example' }],
    ['health', '/_meta/health', {}],
    ['missing asset', '/missing.js', {}],
  ])('%s carries the hardening headers', async (_name, path, headers) => {
    const h = await started();
    const r = await send(h.port, 'GET', path, headers);
    expect(r.headers['x-content-type-options']).toBe('nosniff');
    expect(r.headers['cross-origin-resource-policy']).toBe('same-origin');
    expect(r.headers['x-frame-options']).toBe('DENY');
    expect(r.headers['content-security-policy']).toBe(CSP);
  });
});

describe(`${ID} AC-G32 hardening F6: double-encoded dot segments and slashes in the /api path are refused`, () => {
  it.each(['/api/%252e%252e/x', '/api/%252E%252E/x', '/api/a%252fb', '/api/graph%252f..%252fx'])('%s is 404 and never reaches the front', async (path) => {
    const h = await started();
    const r = await send(h.port, 'GET', path);
    expect(r.status).toBe(404);
    expect(domainCode(r)).toBe('E_NOT_FOUND');
    expect(h.front.apiRequests).toHaveLength(0);
  });

  it('a %25 in the QUERY string (a literal percent in an id) is still forwarded byte for byte', async () => {
    const h = await started();
    await send(h.port, 'GET', `${API}?id=100%25&x=1`);
    expect(h.front.apiRequests.map((r) => r.url)).toEqual(['/graph/ping?id=100%25&x=1']);
  });
});

describe(`${ID} AC-G32 hardening F8: an attacker-controlled /api path is truncated in the logs`, () => {
  it('an unreachable front logs at most 256 characters of a 5 000-character path', async () => {
    const h = await started();
    await h.front.stop();
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => undefined);
    const path = `/api/${'a'.repeat(5_000)}`;
    const r = await send(h.port, 'GET', path);
    expect(r.status).toBe(500);
    const fields = warn.mock.calls.flatMap((call) => Object.values((call[1] ?? {}) as Record<string, unknown>));
    const logged = fields.filter((v): v is string => typeof v === 'string' && v.includes('aaaa'));
    expect(logged.length).toBeGreaterThan(0);
    for (const value of logged) expect(value.length).toBeLessThanOrEqual(256);
  });
});
