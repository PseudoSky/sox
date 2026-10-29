import type { DomainErrorDetails, ErrorCode } from '@adhd/sox-graph-source/wire';
import { describe, expect, it, vi } from 'vitest';
import { createLimiter } from '../state/limiter';
import { RETRY_MAX_RETRIES } from '../state/limits';
import { BASE, errorResponse, fakeFetch, jsonResponse, recordingSleep } from '../test/fakes';
import { createApiClient, retryDelay } from './client';
import { ERROR_CODES, UiRequestError, uiErrorFromResponse, type UiError } from './errors';
import { createGraphApi } from './graph-api';
import { OPS } from './ops';

const SCHEMA = { sourceId: 's', nodeCount: 0, edgeCount: 0, kinds: [], rels: [], generatedAt: '2026-01-01T00:00:00Z' };

/** One row per domain `ErrorCode`: how it arrives on the wire (API-CONTRACT B0 error table) and whether it retries. */
const ERROR_TABLE: ReadonlyArray<{
  code: ErrorCode;
  status: number;
  canonical: 'invalid_argument' | 'permission_denied' | 'not_found' | 'internal';
  retryable: boolean;
}> = [
  { code: 'E_BAD_REQUEST', status: 400, canonical: 'invalid_argument', retryable: false },
  { code: 'E_NOT_FOUND', status: 404, canonical: 'not_found', retryable: false },
  { code: 'E_FORBIDDEN_HOST', status: 403, canonical: 'permission_denied', retryable: false },
  { code: 'E_METHOD_NOT_ALLOWED', status: 405, canonical: 'invalid_argument', retryable: false },
  { code: 'E_SOURCE_UNAVAILABLE', status: 500, canonical: 'internal', retryable: true },
  { code: 'E_SOURCE_BUSY', status: 500, canonical: 'internal', retryable: true },
  { code: 'E_SOURCE_TIMEOUT', status: 500, canonical: 'internal', retryable: true },
  { code: 'E_UNSUPPORTED', status: 400, canonical: 'invalid_argument', retryable: false },
  { code: 'E_INTERNAL', status: 500, canonical: 'internal', retryable: false },
];

function clientWith(handler: Parameters<typeof fakeFetch>[0], extra: Parameters<typeof createApiClient>[0] = {}) {
  const f = fakeFetch(handler);
  const s = recordingSleep();
  const api = createGraphApi(
    createApiClient({ baseUrl: BASE, fetch: f.fetch, sleep: s.sleep, random: () => 1, ...extra }),
  );
  return { api, f, s };
}

async function rejection(p: Promise<unknown>): Promise<UiRequestError> {
  try {
    await p;
  } catch (e) {
    if (e instanceof UiRequestError) return e;
    throw e;
  }
  throw new Error('expected the call to reject');
}

describe('error table covers the wire contract', () => {
  it('9ff9ba0e AC-G39 ERROR_TABLE has exactly one row per ErrorCode', () => {
    expect(ERROR_TABLE.map((r) => r.code).sort()).toEqual([...ERROR_CODES].sort());
  });
});

describe('error mapping and retry policy', () => {
  for (const row of ERROR_TABLE) {
    it(`9ff9ba0e AC-G39 maps ${row.code} (HTTP ${row.status}) and ${row.retryable ? 'retries' : 'never retries'}`, async () => {
      const details: DomainErrorDetails = { domainCode: row.code, retryable: row.retryable, sourceId: 'memory', hint: 'h' };
      const { api, f, s } = clientWith(() => errorResponse(row.status, row.canonical, details, `msg ${row.code}`));
      const err = await rejection(api.getSchema('memory'));
      expect(err.code).toBe(row.code);
      expect(err.retryable).toBe(row.retryable);
      expect(err.status).toBe(row.status);
      expect(err.sourceId).toBe('memory');
      expect(err.hint).toBe('h');
      expect(err.message).toBe(`msg ${row.code}`);
      expect(f.calls).toHaveLength(row.retryable ? 1 + RETRY_MAX_RETRIES : 1);
      expect(s.delays).toHaveLength(row.retryable ? RETRY_MAX_RETRIES : 0);
    });
  }

  it('9ff9ba0e AC-G39 decides retry from details.retryable, never from the status: two HTTP 500s behave differently', async () => {
    const busy = clientWith(() => errorResponse(500, 'internal', { domainCode: 'E_SOURCE_BUSY', retryable: true }));
    const internal = clientWith(() => errorResponse(500, 'internal', { domainCode: 'E_INTERNAL', retryable: false }));
    await rejection(busy.api.getSchema('x'));
    await rejection(internal.api.getSchema('x'));
    expect(busy.f.calls.length).toBe(1 + RETRY_MAX_RETRIES);
    expect(internal.f.calls.length).toBe(1);
  });

  it('9ff9ba0e AC-G39 a retryable error that succeeds on a later attempt resolves with the body', async () => {
    const { api, f } = clientWith((_req, n) =>
      n < 3
        ? errorResponse(500, 'internal', { domainCode: 'E_SOURCE_BUSY', retryable: true })
        : jsonResponse(SCHEMA),
    );
    await expect(api.getSchema('s')).resolves.toEqual(SCHEMA);
    expect(f.calls).toHaveLength(3);
  });

  it('9ff9ba0e AC-UI40 backoff is 500 ms * 2^n capped at 8 s with jitter in [0.5, 1]', () => {
    expect([0, 1, 2, 3, 4, 5, 6].map((n) => retryDelay(n, () => 1))).toEqual([500, 1000, 2000, 4000, 8000, 8000, 8000]);
    expect(retryDelay(0, () => 0)).toBe(250);
    expect(retryDelay(2, () => 0.5)).toBe(1500);
  });

  it('9ff9ba0e AC-UI40 retry sleeps use the 500/1000/2000 ms schedule between the four attempts', async () => {
    const { api, s } = clientWith(() => errorResponse(500, 'internal', { domainCode: 'E_SOURCE_UNAVAILABLE', retryable: true }));
    await rejection(api.getSchema('s'));
    expect(s.delays).toEqual([500, 1000, 2000]);
  });

  it('9ff9ba0e AC-UI40 a body without details maps from the HTTP status and never retries', async () => {
    const cases: Array<[number, string]> = [
      [400, 'E_BAD_REQUEST'],
      [403, 'E_FORBIDDEN_HOST'],
      [404, 'E_NOT_FOUND'],
      [405, 'E_METHOD_NOT_ALLOWED'],
      [500, 'E_INTERNAL'],
      [502, 'E_INTERNAL'],
    ];
    for (const [status, code] of cases) {
      const { api, f } = clientWith(() => jsonResponse({ code: 'internal', message: 'framework' }, status));
      const err = await rejection(api.getSchema('s'));
      expect(err.code).toBe(code);
      expect(err.retryable).toBe(false);
      expect(f.calls).toHaveLength(1);
    }
  });

  it('9ff9ba0e AC-UI40 a non-JSON error body maps from the status', () => {
    const e = uiErrorFromResponse(502, '<html>bad gateway</html>');
    expect(e).toMatchObject({ code: 'E_INTERNAL', retryable: false, status: 502 });
    expect(e.message).toContain('not JSON');
  });

  it('9ff9ba0e AC-UI40 malformed details are E_SCHEMA_MISMATCH', () => {
    const e = uiErrorFromResponse(500, JSON.stringify({ code: 'internal', message: 'm', details: { domainCode: 'E_NOPE', retryable: true } }));
    expect(e).toMatchObject({ code: 'E_SCHEMA_MISMATCH', retryable: false });
  });

  it('9ff9ba0e AC-UI40 a transport failure is E_NETWORK, retried, and exhausted after the bounded schedule', async () => {
    const { api, f, s } = clientWith(() => {
      throw new TypeError('Failed to fetch');
    });
    const err = await rejection(api.getSchema('s'));
    expect(err).toMatchObject({ code: 'E_NETWORK', retryable: true });
    expect(f.calls).toHaveLength(1 + RETRY_MAX_RETRIES);
    expect(s.delays).toEqual([500, 1000, 2000]);
  });

  it('9ff9ba0e AC-UI40 a non-JSON success body is E_SCHEMA_MISMATCH', async () => {
    const { api } = clientWith(() => new Response('not json', { status: 200, headers: { 'content-type': 'application/json' } }));
    const err = await rejection(api.getSchema('s'));
    expect(err.code).toBe('E_SCHEMA_MISMATCH');
  });

  it('9ff9ba0e AC-UI40 an aborted request is E_ABORTED and is not retried', async () => {
    const controller = new AbortController();
    const { api, f } = clientWith(
      () =>
        new Promise<Response>(() => {
          /* never settles: only the abort ends this request */
        }),
    );
    const pending = rejection(api.getSchema('s', { signal: controller.signal }));
    await Promise.resolve();
    controller.abort();
    const err = await pending;
    expect(err.code).toBe('E_ABORTED');
    expect(f.calls).toHaveLength(1);
  });

  it('9ff9ba0e AC-UI40 aborting during the backoff sleep stops the retry loop', async () => {
    const controller = new AbortController();
    const f = fakeFetch(() => errorResponse(500, 'internal', { domainCode: 'E_SOURCE_BUSY', retryable: true }));
    const api = createGraphApi(createApiClient({ baseUrl: BASE, fetch: f.fetch, random: () => 1 }));
    const pending = rejection(api.getSchema('s', { signal: controller.signal }));
    await vi.waitFor(() => expect(f.calls).toHaveLength(1));
    controller.abort();
    const err = await pending;
    expect(err.code).toBe('E_ABORTED');
    expect(f.calls).toHaveLength(1);
  });

  it('9ff9ba0e AC-UI40 a request the server never answers is aborted client-side as E_SOURCE_TIMEOUT and not retried', async () => {
    const { api, f } = clientWith(
      (req) =>
        new Promise<Response>((_resolve, reject) => {
          req.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
        }),
      { timeoutMs: 20 },
    );
    const err = await rejection(api.getSchema('s'));
    expect(err).toMatchObject({ code: 'E_SOURCE_TIMEOUT', retryable: false });
    expect(f.calls).toHaveLength(1);
  });

  it('9ff9ba0e AC-UI40 the client sends no credentials and no auth header (owner decision 2026-10-22)', async () => {
    const { api, f } = clientWith(() => jsonResponse(SCHEMA));
    await api.getSchema('s');
    const req = f.calls[0];
    expect(req).toBeDefined();
    expect(req?.credentials).toBe('omit');
    expect(req?.headers.has('authorization')).toBe(false);
    expect(req?.method).toBe('GET');
  });

  it('9ff9ba0e AC-UI40 the default base URL is the same-origin /api mount', async () => {
    const f = fakeFetch(() => jsonResponse(SCHEMA));
    const client = createApiClient({ fetch: f.fetch });
    await client.GET(OPS.getSchema, { params: { query: { sourceId: 's' } }, baseUrl: BASE });
    expect(new URL(f.calls[0]?.url ?? '').pathname).toBe('/api/client/client/get-schema');
  });
});

/** A 200 JSON response whose body delivers `chunks` (one per `gapMs`) and then either ends or stalls forever. */
function slowBody(chunks: readonly string[], opts: { gapMs?: number; stall?: boolean } = {}): Response {
  const enc = new TextEncoder();
  let i = 0;
  const body = new ReadableStream<Uint8Array>({
    async pull(c) {
      if (i > 0 && opts.gapMs !== undefined) await new Promise((r) => setTimeout(r, opts.gapMs));
      const chunk = chunks[i++];
      if (chunk !== undefined) c.enqueue(enc.encode(chunk));
      else if (opts.stall === true) await new Promise<void>(() => undefined);
      else c.close();
    },
  });
  return new Response(body, { status: 200, headers: { 'content-type': 'application/json' } });
}

describe('response body lifetime (m4)', () => {
  const HALF = JSON.stringify(SCHEMA).slice(0, 20);

  it('9ff9ba0e AC-UI40 a caller abort cancels a body that stalls after the headers arrived', async () => {
    const { api } = clientWith(() => slowBody([HALF], { stall: true }), { timeoutMs: 60_000 });
    const controller = new AbortController();
    const pending = rejection(api.getSchema('s', { signal: controller.signal }));
    await new Promise((r) => setTimeout(r, 20));
    controller.abort();
    expect((await pending).code).toBe('E_ABORTED');
  }, 1000);

  it('9ff9ba0e AC-UI40 a body that stalls longer than the timeout rejects with E_SOURCE_TIMEOUT', async () => {
    const { api } = clientWith(() => slowBody([HALF], { stall: true }), { timeoutMs: 40 });
    const err = await rejection(api.getSchema('s'));
    expect(err.code).toBe('E_SOURCE_TIMEOUT');
    expect(err.retryable).toBe(false);
  }, 1000);

  it('9ff9ba0e AC-UI40 a stalled body releases its limiter slot when it times out', async () => {
    const { api } = clientWith(() => slowBody([HALF], { stall: true }), { timeoutMs: 40 });
    const limiter = createLimiter(1);
    const first = rejection(limiter.run(() => api.getSchema('s')));
    expect(limiter.inFlight).toBe(1);
    await first;
    expect(limiter.inFlight).toBe(0);
    await expect(limiter.run(async () => 'next')).resolves.toBe('next');
  }, 1000);

  it('9ff9ba0e AC-UI40 a slow but progressing body is not cut off: the timeout is per chunk, not per request', async () => {
    const text = JSON.stringify(SCHEMA);
    const parts = [text.slice(0, 10), text.slice(10, 20), text.slice(20)];
    const { api } = clientWith(() => slowBody(parts, { gapMs: 25 }), { timeoutMs: 60 });
    await expect(api.getSchema('s')).resolves.toMatchObject({ sourceId: 's' });
  }, 1000);

  it('9ff9ba0e AC-UI40 a response without a body and a normal JSON response are unaffected', async () => {
    const { api } = clientWith(() => jsonResponse(SCHEMA));
    await expect(api.getSchema('s')).resolves.toMatchObject({ sourceId: 's' });
  });
});

describe('UiError shape', () => {
  it('9ff9ba0e AC-G39 UiRequestError is an Error and structurally a UiError', () => {
    const e = new UiRequestError({ code: 'E_NOT_FOUND', message: 'm', retryable: false, status: 404 });
    const ui: UiError = e;
    expect(e).toBeInstanceOf(Error);
    expect(ui.code).toBe('E_NOT_FOUND');
    expect(e.toUiError()).toEqual({ code: 'E_NOT_FOUND', message: 'm', retryable: false, status: 404 });
  });
});
