/**
 * Failure mode guarded: the store stays open (and holds its lease) after the source goes quiet; info() reopens an idle
 * source or lies about health; a running query is closed underneath itself; concurrent first queries open the store
 * twice; a hung or aborted query is not cut off or keeps issuing queries; an open failure is not reported with the right
 * error code or is not retried; invalid lifecycle config is accepted.
 * Tier: S (real sqlite fixture; fake timers for the clock; a gated backend to hold a query in flight).
 * Gap statement: P/H/X - an OS-level lease on a real memory/backlog store and a daemon-held connection are not
 *   exercised; the idle timer is proven via fake timers plus the `unref` check, not by a real 30 s wait.
 * Cites: item 934c9ec2, AC-G19 (with fake timers the adapter closes after idleReleaseMs of inactivity, info() then
 *   reports idle without reopening, the next query reopens lazily), AC-G15 case 6/7 behaviour at the lifecycle level.
 * Red run (seeded fault, reverted after the run; unfaulted tree exit 0): session.ts idle timer loses `unref()`:
 *   `npx nx test graph-source --args="--reporter=default lifecycle.spec"` exit 1, "Tests  1 failed | 21 passed (22)":
 *     AssertionError: expected true to be false (a timer was not unref'd)
 *
 * Light risk map:
 *   AC-G19 -> no close at idleReleaseMs; close earlier; timer not reset by activity; close during an in-flight op;
 *            info() opening the store; a ref'd timer keeping the process alive; double open under concurrency.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createGraphSourceError, isGraphSourceError } from '../../contract/errors';
import type { GraphSource } from '../../contract/graph-source';
import { SqlRecorder, buildFixture, recordingOpener, signal, sourceFor } from './fixture-store';
import type { Fixture } from './fixture-store';
import { createStoreGraphSource } from './index';
import { mapStoreError } from './session';
import type { OpenedStore, StoreOpener } from './types';

let fx: Fixture;
let source: GraphSource | undefined;

beforeEach(async () => {
  fx = await buildFixture({});
});
afterEach(async () => {
  vi.useRealTimers();
  await source?.close();
  source = undefined;
  fx.dispose();
});

const timers = (): void => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
};

/** An opener whose backend `countBy` and `getEdges` wait on `gate` (a query held in flight). */
function gatedOpener(recorder: SqlRecorder, gate: { wait: Promise<void>; arrived: number }): StoreOpener {
  const base = recordingOpener(recorder);
  return async (request): Promise<OpenedStore> => {
    const opened = await base(request);
    return {
      ...opened,
      backend: {
        ...opened.backend,
        countBy: async (...a) => {
          gate.arrived += 1;
          await gate.wait;
          return opened.backend.countBy(...a);
        },
        getEdges: async (...a) => {
          gate.arrived += 1;
          await gate.wait;
          return opened.backend.getEdges(...a);
        },
      },
    };
  };
}

function deferred(): { wait: Promise<void>; open(): void; arrived: number } {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { wait, open, arrived: 0 };
}

describe('934c9ec2 AC-G19: idle release', () => {
  it('934c9ec2 AC-G19: closes after exactly idleReleaseMs of inactivity; info() then reports idle without reopening; the next query reopens', async () => {
    timers();
    const rec = new SqlRecorder();
    source = sourceFor(fx, rec, { idleReleaseMs: 30_000 });
    expect((await source.info(signal())).health.state).toBe('idle');
    expect(rec.opens).toHaveLength(0);

    await source.schema(signal());
    expect(rec.opens).toHaveLength(1);
    const ready = await source.info(signal());
    expect(ready.health.state).toBe('ready');
    expect(ready.watermark).toMatch(/^n\d+\.e\d+$/);

    await vi.advanceTimersByTimeAsync(29_999);
    expect(rec.closes).toBe(0);
    expect((await source.info(signal())).health.state).toBe('ready');
    await vi.advanceTimersByTimeAsync(1);
    expect(rec.closes).toBe(1);

    for (let i = 0; i < 3; i += 1) {
      const idle = await source.info(signal());
      expect(idle.health.state).toBe('idle');
      expect(idle.watermark).toBeNull();
    }
    expect(rec.opens).toHaveLength(1); // info() never reopened it

    await source.schema(signal());
    expect(rec.opens).toHaveLength(2);
    expect((await source.info(signal())).health.state).toBe('ready');
  });

  it('934c9ec2 AC-G19: activity restarts the idle clock (a query at +20 s pushes the release to +50 s)', async () => {
    timers();
    const rec = new SqlRecorder();
    source = sourceFor(fx, rec, { idleReleaseMs: 30_000 });
    await source.schema(signal());
    await vi.advanceTimersByTimeAsync(20_000);
    await source.watermark(signal());
    await vi.advanceTimersByTimeAsync(29_999);
    expect(rec.closes).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(rec.closes).toBe(1);
  });

  it('934c9ec2 AC-G19: a query still in flight is never closed underneath itself; the clock starts when it finishes', async () => {
    timers();
    const rec = new SqlRecorder();
    const gate = deferred();
    source = createStoreGraphSource({ id: 'g', label: 'g', dbPath: fx.dbPath, engine: 'sqlite', idleReleaseMs: 1_000, queryTimeoutMs: 10_000_000, opener: gatedOpener(rec, gate) });
    const pending = source.schema(signal());
    await vi.advanceTimersByTimeAsync(50_000);
    expect(rec.closes).toBe(0);
    gate.open();
    await pending;
    expect(rec.closes).toBe(0);
    await vi.advanceTimersByTimeAsync(999);
    expect(rec.closes).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(rec.closes).toBe(1);
  });

  it('934c9ec2 AC-G19: every timer the source arms is unref()ed, so an idle source never keeps a process alive', async () => {
    timers();
    const armed: Array<{ hasRef(): boolean }> = [];
    const real = globalThis.setTimeout;
    globalThis.setTimeout = ((...args: Parameters<typeof setTimeout>) => {
      const t = real(...args) as unknown as { hasRef(): boolean };
      armed.push(t);
      return t as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout;
    try {
      source = sourceFor(fx, new SqlRecorder(), { idleReleaseMs: 30_000 });
      await source.schema(signal());
      expect(armed.length).toBeGreaterThanOrEqual(2); // the query deadline and the idle timer
      for (const t of armed) expect(t.hasRef()).toBe(false);
    } finally {
      globalThis.setTimeout = real;
    }
  });

  it('934c9ec2 AC-G19: close() waits for in-flight work, is idempotent, and the source reopens lazily afterwards', async () => {
    const rec = new SqlRecorder();
    const gate = deferred();
    source = createStoreGraphSource({ id: 'g', label: 'g', dbPath: fx.dbPath, engine: 'sqlite', idleReleaseMs: 60_000, queryTimeoutMs: 30_000, opener: gatedOpener(rec, gate) });
    const pending = source.schema(signal());
    await vi.waitFor(() => expect(rec.opens).toHaveLength(1));
    let closed = false;
    const closing = source.close().then(() => {
      closed = true;
    });
    await new Promise((r) => setImmediate(r));
    expect(closed).toBe(false);
    expect(rec.closes).toBe(0);
    gate.open();
    await pending;
    await closing;
    expect(rec.closes).toBe(1);
    await source.close();
    await source.close();
    expect(rec.closes).toBe(1);
    expect((await source.info(signal())).health.state).toBe('idle');
    await source.watermark(signal());
    expect(rec.opens).toHaveLength(2);
  });

  it('934c9ec2 AC-G19: concurrent first queries open the store exactly once (single-flight)', async () => {
    const rec = new SqlRecorder();
    source = sourceFor(fx, rec);
    await Promise.all([source.schema(signal()), source.watermark(signal()), source.listNodes({ limit: 5, signal: signal() }), source.search({ text: 'quokka', limit: 3, signal: signal() })]);
    expect(rec.opens).toHaveLength(1);
  });

  it('934c9ec2 AC-G19: info() with an aborted signal rejects with a contract error and still opens nothing', async () => {
    const rec = new SqlRecorder();
    source = sourceFor(fx, rec);
    const c = new AbortController();
    c.abort();
    await expect(source.info(c.signal)).rejects.toMatchObject({ code: 'E_SOURCE_TIMEOUT' });
    expect(rec.opens).toHaveLength(0);
  });
});

describe('934c9ec2 AC-G19: deadlines, aborts and open failures', () => {
  it('934c9ec2 AC-G19: a query that outlives queryTimeoutMs rejects with E_SOURCE_TIMEOUT (retryable) and the source stays usable', async () => {
    timers();
    const rec = new SqlRecorder();
    const gate = deferred();
    source = createStoreGraphSource({ id: 'g', label: 'g', dbPath: fx.dbPath, engine: 'sqlite', idleReleaseMs: 60_000, queryTimeoutMs: 5_000, opener: gatedOpener(rec, gate) });
    const hung = source.schema(signal());
    const outcome = hung.then(() => undefined, (e: unknown) => e);
    await vi.advanceTimersByTimeAsync(4_999);
    let settled = false;
    void outcome.then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const error = await outcome;
    expect(isGraphSourceError(error)).toBe(true);
    expect(error).toMatchObject({ code: 'E_SOURCE_TIMEOUT', retryable: true });
    expect((error as Error).message).toContain('5000 ms');
    gate.open();
    await expect(source.watermark(signal())).resolves.toMatch(/^n\d+\.e\d+$/);
  });

  it('934c9ec2 AC-G19: aborting mid-flight rejects promptly and no further backend query is issued after the abort', async () => {
    const rec = new SqlRecorder();
    const gate = deferred();
    source = createStoreGraphSource({ id: 'g', label: 'g', dbPath: fx.dbPath, engine: 'sqlite', idleReleaseMs: 60_000, queryTimeoutMs: 30_000, opener: gatedOpener(rec, gate) });
    const c = new AbortController();
    try {
      const run = source.neighbourhood('n000', { depth: 3, direction: 'both', maxNodes: 400, maxPerNode: 25, signal: c.signal });
      const outcome = run.then(() => undefined, (e: unknown) => e);
      await vi.waitFor(() => expect(gate.arrived).toBeGreaterThan(0));
      const before = rec.calls.length;
      c.abort();
      const error = await outcome;
      expect(error).toMatchObject({ code: 'E_SOURCE_TIMEOUT' });
      gate.open();
      await new Promise((r) => setTimeout(r, 40));
      const settled = rec.calls.length;
      expect(settled - before).toBeLessThanOrEqual(1); // only the call that was already in flight completes
      await new Promise((r) => setTimeout(r, 40));
      expect(rec.calls.length).toBe(settled);
    } finally {
      gate.open();
    }
  });

  const failures: Array<[string, Error & { code?: string }, string]> = [
    ['a missing file', Object.assign(new Error('unable to open database file'), { code: 'SQLITE_CANTOPEN' }), 'E_SOURCE_UNAVAILABLE'],
    ['a locked store', Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' }), 'E_SOURCE_BUSY'],
    ['a held lease', new Error('store lease held by pid 123'), 'E_SOURCE_BUSY'],
    ['an unexpected failure', new Error('boom'), 'E_INTERNAL'],
  ];
  for (const [what, failure, code] of failures) {
    it(`934c9ec2 AC-G19: an open that fails with ${what} is ${code}, info() reports unavailable, and the next query retries the open`, async () => {
      const rec = new SqlRecorder();
      let attempts = 0;
      const flaky: StoreOpener = (request) => {
        attempts += 1;
        return attempts === 1 ? Promise.reject(failure) : recordingOpener(rec)(request);
      };
      source = sourceFor(fx, rec, { opener: flaky });
      await expect(source.schema(signal())).rejects.toMatchObject({ code });
      const info = await source.info(signal());
      expect(info.health).toMatchObject({ state: 'unavailable', code });
      await expect(source.schema(signal())).resolves.toMatchObject({ nodeCount: 200 });
      expect((await source.info(signal())).health.state).toBe('ready');
      expect(attempts).toBe(2);
    });
  }

  it('934c9ec2 AC-G19: mapStoreError keeps a GraphSourceError as is and maps a foreign ConstraintError to E_BAD_REQUEST', () => {
    const own = createGraphSourceError('E_UNSUPPORTED', 'x');
    expect(mapStoreError(own, 's')).toBe(own);
    const constraint = Object.assign(new Error('getEdges: bad ids'), { name: 'ConstraintError' });
    expect(mapStoreError(constraint, 's')).toMatchObject({ code: 'E_BAD_REQUEST' });
    expect(mapStoreError('plain string', 's')).toMatchObject({ code: 'E_INTERNAL' });
    expect(mapStoreError(null, 's')).toMatchObject({ code: 'E_INTERNAL' });
  });
});

describe('934c9ec2 AC-G19: lifecycle config is validated at construction (ADR-0013 typed config)', () => {
  const base = { id: 's', label: 'S', dbPath: '/nonexistent/never-opened.db', idleReleaseMs: 30_000, queryTimeoutMs: 10_000 };
  const bad: Array<[string, Record<string, unknown>]> = [
    ['an empty id', { id: '' }],
    ['an empty dbPath', { dbPath: '' }],
    ['a negative idleReleaseMs', { idleReleaseMs: -1 }],
    ['a NaN idleReleaseMs', { idleReleaseMs: Number.NaN }],
    ['a zero queryTimeoutMs', { queryTimeoutMs: 0 }],
    ['an infinite queryTimeoutMs', { queryTimeoutMs: Number.POSITIVE_INFINITY }],
    ['an unknown engine', { engine: 'postgres' }],
  ];
  for (const [what, patch] of bad) {
    it(`934c9ec2 AC-G19: rejects ${what} with E_BAD_REQUEST before anything is opened`, () => {
      expect(() => createStoreGraphSource({ ...base, ...patch } as never)).toThrow(expect.objectContaining({ code: 'E_BAD_REQUEST' }));
    });
  }
  it('934c9ec2 AC-G19: accepts idleReleaseMs 0 and constructing a source touches no file', () => {
    const s = createStoreGraphSource({ ...base, idleReleaseMs: 0 });
    expect(s.id).toBe('s');
    expect(s.flavor).toBe('graph-store');
  });
});
