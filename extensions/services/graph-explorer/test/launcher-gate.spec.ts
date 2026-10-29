/**
 * Failure mode guarded: the launcher's listener lets something through that the read-only loopback contract forbids - a
 * non-GET that reaches the apigen child, a request under a foreign Host, a CORS header, a re-encoded or re-statused error
 * body - or lies about readiness (health 200 before the child answers, or cached after it stopped answering).
 * Tier: S (in-process loopback http servers: the real launcher listener and handler in front of a recording fake front;
 * `spawn` is a double; no real child process, no store, no third-party network).
 * Gap statement: the fake front is not apigen, so this file cannot observe apigen's own query coercion, header set or
 * startup time. `launcher.e2e.spec.ts` (tier P) runs the same listener over a real `apigen-cli serve` for those.
 * Cites: item 29965fde (G-5), AC-G29, AC-G30, AC-G32, AC-G35, AC-G86; API-CONTRACT.md B0/B0b (error table, Host allowlist).
 * The static-file cases have no AC of their own in G-5 (G-11's AC-G52 owns the packaged behaviour); they are cited against
 * AC-G86 because the property they hold is that the only readable surface is the web root.
 * Tags: contract, security
 *
 * Red records (seeded fault -> `npx nx test graph-explorer` exit 1 -> `git restore` -> exit 0; first failing assertion named): drop maxHeaderSize from the listener options -> "the listener options carry maxHeaderSize ..." and the e2e "200 ids of 40 characters"; reap before the bind -> "a second instance on the same port ... neither reaps nor spawns"; drop the Host check -> "every disallowed Host gets 403 ..."; forward non-GET -> "DELETE /api/** answers 405 ..."; drop the "+ sep" traversal guard -> "path traversal never leaves the web root ..."; SIGKILL at the full stop_timeout_ms -> "a child that ignores SIGTERM is SIGKILLed ... minus the safety margin"; ignore an unexpected child exit -> "an unexpected child exit: health is 503 unhealthy first ..."; spread process.env into the child env -> "the env argument is exactly the explicit object" and the AC-G36 source scans.
 *
 * Light risk map:
 *   AC-G29 -> a non-GET forwarded to the child; the 405 body or `allow` header changed; HEAD/OPTIONS treated as GET.
 *   AC-G30 -> Host compared case-sensitively or by prefix; a missing Host accepted; health or the proxy served before the check;
 *             any `access-control-*` header emitted (own or relayed from the child).
 *   AC-G32 -> a proxied body re-serialised (bytes differ), re-statused, or stripped of end-to-end headers; a launcher-made
 *             error body differing from `toApiErrorBody`; a new `ErrorCode` not decided in the table.
 *   AC-G35 -> 200 before the child answers; `ready` cached; any upstream request other than `/_meta/health` (a store opened).
 *   AC-G86 -> a method other than GET on the wire to the child; the web root escaped by `..` or a sibling-prefix path.
 */
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import type http from 'node:http';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { CANONICAL_CODE, DEFAULT_RETRYABLE, ERROR_CODES, createGraphSourceError, toApiErrorBody } from '@adhd/sox-graph-source';
import type { ErrorCode } from '@adhd/sox-graph-source/wire';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LAUNCHER_ERRORS } from '../src/launcher/errors';
import type { LauncherErrorCode } from '../src/launcher/errors';
import { createStaticServer } from '../src/launcher/static';
import { makeHarness, send, sendWithoutHost } from './helpers/launcher-harness';
import type { Harness } from './helpers/launcher-harness';

vi.setConfig({ testTimeout: 20_000, hookTimeout: 20_000 }); // a hung socket must fail in seconds, not at the repo-wide 120 s

const ID = '29965fde';
const API = '/api/client/client/get-schema?sourceId=fake';
const HTTP_STATUS = { invalid_argument: 400, permission_denied: 403, not_found: 404, internal: 500 } as const;

let h: Harness | undefined;
afterEach(async () => {
  await h?.cleanup();
  h = undefined;
});

async function started(options: Parameters<typeof makeHarness>[0] = {}): Promise<Harness> {
  const harness = await makeHarness(options);
  h = harness;
  await harness.launcher.start();
  // With a live front, wait out the startup poll so no background probe lands in a request log under assertion.
  if (options.frontUp !== false) expect(await harness.launcher.whenReady()).toBe(true);
  return harness;
}
const corsHeaders = (headers: http.IncomingHttpHeaders): string[] => Object.keys(headers).filter((k) => k.toLowerCase().startsWith('access-control-'));

/** Every ErrorCode, written out (not derived), so a tenth code in the contract fails the coverage test until it is placed. */
const FRONT_ROWS: ErrorCode[] = [
  'E_BAD_REQUEST',
  'E_NOT_FOUND',
  'E_FORBIDDEN_HOST',
  'E_METHOD_NOT_ALLOWED',
  'E_SOURCE_UNAVAILABLE',
  'E_SOURCE_BUSY',
  'E_SOURCE_TIMEOUT',
  'E_UNSUPPORTED',
  'E_INTERNAL',
];
const LAUNCHER_ROWS: Array<{ code: LauncherErrorCode; why: string; trigger: (h: Harness) => ReturnType<typeof send> }> = [
  { code: 'E_FORBIDDEN_HOST', why: 'foreign Host', trigger: (x) => send(x.port, 'GET', API, { host: 'evil.example' }) },
  { code: 'E_METHOD_NOT_ALLOWED', why: 'POST', trigger: (x) => send(x.port, 'POST', API) },
  { code: 'E_NOT_FOUND', why: 'dot-segment path under /api', trigger: (x) => send(x.port, 'GET', '/api/a/%2e%2e/b') },
  { code: 'E_BAD_REQUEST', why: 'NUL in a static path', trigger: (x) => send(x.port, 'GET', '/%00') },
  {
    code: 'E_SOURCE_UNAVAILABLE',
    why: 'the child is not listening',
    trigger: async (x) => {
      await x.front.stop();
      return send(x.port, 'GET', API);
    },
  },
  {
    code: 'E_SOURCE_TIMEOUT',
    why: 'the child never answers',
    trigger: (x) => {
      x.front.handler = () => undefined; // hold the request open
      return send(x.port, 'GET', API);
    },
  },
];
const bodyOf = (r: { json: unknown }): { code: string; message: string; details: { domainCode: string; retryable: boolean; hint?: string } } => r.json as never;

describe(`${ID} AC-G29: every non-GET is 405 and never reaches the apigen child`, () => {
  it.each(['POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'HEAD', 'TRACE'])('%s /api/** answers 405 E_METHOD_NOT_ALLOWED with allow: GET and the child sees nothing', async (method) => {
    const { port, front } = await started();
    front.requests.length = 0;
    const r = await send(port, method, API);
    expect(r.status).toBe(405);
    expect(r.headers['allow']).toBe('GET');
    if (method !== 'HEAD') {
      expect(bodyOf(r)).toMatchObject({ code: 'invalid_argument', details: { domainCode: 'E_METHOD_NOT_ALLOWED', retryable: false } });
    }
    expect(front.requests).toEqual([]); // not even a health probe: the poll loop has stopped, and the gate never forwards
  });

  it('a non-GET to a non-API path (static, health) is also 405', async () => {
    const { port } = await started();
    for (const path of ['/', '/_meta/health', '/assets/app.abc123.js']) expect((await send(port, 'POST', path)).status).toBe(405);
  });

  it('the proxy spy sees only GET: a mixed barrage leaves one forwarded request, a GET', async () => {
    const { port, front } = await started();
    await send(port, 'GET', API); // wait until ready is irrelevant: the front is up
    front.requests.length = 0;
    await Promise.all(['POST', 'DELETE', 'PUT', 'GET', 'PATCH'].map((m) => send(port, m, API)));
    expect(front.apiRequests.map((r) => r.method)).toEqual(['GET']);
  });
});

describe(`${ID} AC-G30: Host allowlist (DNS-rebinding defence), no CORS, ever`, () => {
  const denied = (port: number): Array<[string, string]> => [
    ['a foreign name', 'evil.example'],
    ['a foreign name on our port', `evil.example:${port}`],
    ['the loopback address without a port', '127.0.0.1'],
    ['localhost without a port', 'localhost'],
    ['the wrong port', `127.0.0.1:${port + 1}`],
    ['IPv6 loopback', `[::1]:${port}`],
    ['a suffix trick', `127.0.0.1:${port}.evil.example`],
    ['userinfo', `127.0.0.1:${port}@evil.example`],
  ];

  it('every disallowed Host gets 403 permission_denied / E_FORBIDDEN_HOST on every path, before the method check', async () => {
    const { port, front } = await started();
    front.requests.length = 0;
    for (const [label, host] of denied(port)) {
      for (const [method, path] of [['GET', '/_meta/health'], ['GET', API], ['GET', '/'], ['POST', API]] as const) {
        const r = await send(port, method, path, { host });
        expect({ label, method, path, status: r.status }).toEqual({ label, method, path, status: 403 });
        expect(bodyOf(r)).toMatchObject({ code: 'permission_denied', details: { domainCode: 'E_FORBIDDEN_HOST', retryable: false } });
      }
    }
    expect(front.requests).toEqual([]);
  });

  it('a request with no Host header at all (HTTP/1.0) gets 403 E_FORBIDDEN_HOST', async () => {
    const { port } = await started();
    const r = await sendWithoutHost(port, '/_meta/health');
    expect(r.status).toBe(403);
    expect(JSON.parse(r.text)).toMatchObject({ details: { domainCode: 'E_FORBIDDEN_HOST' } });
  });

  it('127.0.0.1:<port> and localhost:<port> are served, in any letter case', async () => {
    const { port } = await started();
    for (const host of [`127.0.0.1:${port}`, `localhost:${port}`, `LOCALHOST:${port}`, `LocalHost:${port}`]) {
      const r = await send(port, 'GET', '/', { host });
      expect({ host, status: r.status }).toEqual({ host, status: 200 });
    }
  });

  it('no Access-Control-* header on any response, including ones relayed from a child that sends them, and for a preflight', async () => {
    const { port, front } = await started();
    front.handler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json', 'access-control-allow-origin': '*', 'Access-Control-Allow-Credentials': 'true', 'x-keep': '1' });
      res.end('{}');
    };
    const origin = { origin: 'http://evil.example' };
    const replies = await Promise.all([
      send(port, 'GET', '/_meta/health', origin),
      send(port, 'GET', API, origin),
      send(port, 'GET', '/', origin),
      send(port, 'OPTIONS', API, { ...origin, 'access-control-request-method': 'GET' }),
      send(port, 'GET', API, { ...origin, host: 'evil.example' }),
      send(port, 'GET', '/missing.js', origin),
    ]);
    expect(replies.map((r) => corsHeaders(r.headers))).toEqual(replies.map(() => []));
    expect(replies[1]?.headers['x-keep']).toBe('1'); // only the CORS headers were dropped from the relayed response
  });
});

describe(`${ID} AC-G32: errors follow the canonical-status + domain-code table of API-CONTRACT.md B0`, () => {
  const apigenBody = (code: ErrorCode): string => JSON.stringify(toApiErrorBody(createGraphSourceError(code, `fake ${code} ünïcöde`, { hint: 'try again' }), 'src1'));

  it('every ErrorCode is decided in the table below (a new code fails here until it is placed)', () => {
    const decided = new Set<ErrorCode>([...FRONT_ROWS, ...LAUNCHER_ROWS.map((r) => r.code)]);
    expect([...decided].sort()).toEqual([...ERROR_CODES].sort());
  });

  it.each(FRONT_ROWS)('%s relayed from the child: status, headers and body bytes arrive identical', async (code) => {
    const { port, front } = await started();
    const canonical = CANONICAL_CODE[code];
    const status = HTTP_STATUS[canonical];
    const body = Buffer.from(apigenBody(code), 'utf8');
    front.handler = (_req, res) => {
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': String(body.length), 'x-apigen-trace': '7' });
      res.end(body);
    };
    const r = await send(port, 'GET', API);
    expect(r.status).toBe(status);
    expect(r.body.equals(body)).toBe(true);
    expect(r.headers['content-type']).toBe('application/json; charset=utf-8');
    expect(r.headers['x-apigen-trace']).toBe('7');
    expect(JSON.parse(r.text)).toMatchObject({ code: canonical, details: { domainCode: code, retryable: DEFAULT_RETRYABLE[code] } });
  });

  it.each(LAUNCHER_ROWS)('$code produced by the launcher itself ($why): canonical status and a body equal to toApiErrorBody', async ({ code, trigger }) => {
    const harness = await started({ timing: { upstreamTimeoutMs: 150 } });
    const r = await trigger(harness);
    const body = bodyOf(r);
    const canonicalStatus = code === 'E_METHOD_NOT_ALLOWED' ? 405 : HTTP_STATUS[CANONICAL_CODE[code]];
    expect(r.status).toBe(canonicalStatus);
    expect(body.code).toBe(CANONICAL_CODE[code]);
    expect(body.details.domainCode).toBe(code);
    expect(body.details.retryable).toBe(DEFAULT_RETRYABLE[code]);
    const expected = toApiErrorBody(createGraphSourceError(code, body.message, body.details.hint === undefined ? {} : { hint: body.details.hint }));
    expect(body).toEqual(expected);
    expect(r.headers['content-type']).toBe('application/json; charset=utf-8');
  });

  it('the launcher-side table is the contract table: canonical code and retryable agree with @adhd/sox-graph-source for every launcher error', () => {
    for (const [code, spec] of Object.entries(LAUNCHER_ERRORS) as Array<[LauncherErrorCode, (typeof LAUNCHER_ERRORS)[LauncherErrorCode]]>) {
      expect({ code, canonical: spec.canonical, retryable: spec.retryable }).toEqual({ code, canonical: CANONICAL_CODE[code], retryable: DEFAULT_RETRYABLE[code] });
      expect(spec.status).toBe(code === 'E_METHOD_NOT_ALLOWED' ? 405 : HTTP_STATUS[spec.canonical]);
    }
  });

  it('a child that dies mid-body does not turn into a re-encoded success: the connection is destroyed', async () => {
    const { port, front } = await started();
    front.handler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': '1000' });
      res.write('{"partial":');
      setTimeout(() => res.destroy(), 20);
    };
    await expect(send(port, 'GET', API)).rejects.toBeDefined();
  });
});

describe(`${ID} AC-G35: /_meta/health aggregates the front's health, live, and opens no store`, () => {
  const untilStatus = async (port: number, want: number): Promise<void> => {
    const deadline = Date.now() + 3_000;
    for (;;) {
      if ((await send(port, 'GET', '/_meta/health')).status === want) return;
      if (Date.now() > deadline) throw new Error(`health never reached ${want}`);
      await new Promise((r) => setTimeout(r, 15));
    }
  };

  it('is 503 not-ready until the front answers, then 200 ok with the front\'s hosts', async () => {
    const harness = await started({ frontUp: false });
    const early = await send(harness.port, 'GET', '/_meta/health');
    expect(early.status).toBe(503);
    expect(early.json).toMatchObject({ status: 'not-ready' });
    let ready = false;
    void harness.launcher.whenReady().then((v) => (ready = v));
    await new Promise((r) => setTimeout(r, 60));
    expect(ready).toBe(false);
    await harness.front.start();
    await untilStatus(harness.port, 200);
    expect(await harness.launcher.whenReady()).toBe(true);
    expect((await send(harness.port, 'GET', '/_meta/health')).json).toEqual({ status: 'ok', hosts: { 'fake-client': 'ready' } });
  });

  it.each([
    ['a host that is not ready', 200, JSON.stringify({ status: 'ok', hosts: { 'fake-client': 'starting' } })],
    ['no hosts at all', 200, JSON.stringify({ status: 'ok', hosts: {} })],
    ['status not ok', 200, JSON.stringify({ status: 'degraded', hosts: { 'fake-client': 'ready' } })],
    ['a non-200 answer', 503, JSON.stringify({ status: 'ok', hosts: { 'fake-client': 'ready' } })],
    ['a body that is not JSON', 200, 'ready'],
  ])('%s is 503 not-ready, never ok', async (_label, status, body) => {
    const harness = await started();
    harness.front.health = { status, body };
    const r = await send(harness.port, 'GET', '/_meta/health');
    expect(r.status).toBe(503);
    expect(r.json).toMatchObject({ status: 'not-ready' });
  });

  it('every health request is a live probe: ok turns 503 the moment the front stops answering, and back', async () => {
    const harness = await started();
    await untilStatus(harness.port, 200);
    harness.front.health = { status: 500, body: '{}' };
    expect((await send(harness.port, 'GET', '/_meta/health')).status).toBe(503);
    harness.front.health = { status: 200, body: JSON.stringify({ status: 'ok', hosts: { 'fake-client': 'ready' } }) };
    expect((await send(harness.port, 'GET', '/_meta/health')).status).toBe(200);
    await harness.front.stop();
    expect((await send(harness.port, 'GET', '/_meta/health')).status).toBe(503);
  });

  it('opens no store: serving health sends the front exactly one GET /_meta/health per request and nothing else', async () => {
    const harness = await started();
    await untilStatus(harness.port, 200);
    harness.front.requests.length = 0;
    for (let i = 0; i < 3; i++) await send(harness.port, 'GET', '/_meta/health');
    expect(harness.front.requests.map((r) => `${r.method} ${r.url}`)).toEqual(Array(3).fill('GET /_meta/health'));
  });
});

describe(`${ID} AC-G86: only GET reaches the child; the only readable files are under the web root`, () => {
  it('serves index.html at / and for unknown routes, hashed assets as immutable, and a missing asset as 404', async () => {
    const { port } = await started();
    expect((await send(port, 'GET', '/')).text).toContain('<title>explorer</title>');
    const route = await send(port, 'GET', '/graph/some/deep/route');
    expect(route.status).toBe(200);
    expect(route.headers['content-type']).toBe('text/html; charset=utf-8');
    expect(route.headers['cache-control']).toBe('no-cache');
    const asset = await send(port, 'GET', '/assets/app.abc123.js');
    expect(asset.status).toBe(200);
    expect(asset.headers['cache-control']).toBe('public, max-age=31536000, immutable');
    const missing = await send(port, 'GET', '/assets/nope.js');
    expect(missing.status).toBe(404);
    expect(missing.json).toMatchObject({ details: { domainCode: 'E_NOT_FOUND' } });
  });

  it('path traversal never leaves the web root, including into a sibling directory sharing its name as a prefix', async () => {
    const { port, webRoot } = await started();
    const sibling = `${webRoot}-secret`;
    mkdirSync(sibling);
    writeFileSync(join(sibling, 'secret.txt'), 'TOP-SECRET');
    writeFileSync(join(dirname(webRoot), `${basename(webRoot)}.txt`), 'TOP-SECRET');
    for (const path of [
      `/..%2f${basename(sibling)}%2fsecret.txt`,
      `/%2e%2e/${basename(sibling)}/secret.txt`,
      `/..%2f${basename(webRoot)}.txt`,
      '/assets/..%2f..%2f..%2fetc%2fpasswd',
      '/%2e%2e%2f%2e%2e%2fetc%2fpasswd',
    ]) {
      const r = await send(port, 'GET', path);
      expect({ path, leaked: r.text.includes('TOP-SECRET') || r.text.includes('root:') }).toEqual({ path, leaked: false });
      expect(r.status).not.toBe(200);
    }
  });

  it('a missing or empty web root answers not-found instead of crashing', async () => {
    const empty = mkdtempSync(join(tmpdir(), 'ge-empty-'));
    const res = { headersSent: false } as never; // never written to on not-found
    expect(await createStaticServer(undefined).serve('/', res)).toBe('not-found');
    expect(await createStaticServer(join(empty, 'does-not-exist')).serve('/', res)).toBe('not-found');
    expect(await createStaticServer(empty).serve('/some/route', res)).toBe('not-found'); // no index.html to fall back to
  });
});
