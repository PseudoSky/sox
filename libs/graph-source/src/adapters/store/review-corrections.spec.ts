/**
 * Failure mode guarded: the static-review findings on StoreGraphSource that a green suite did not catch.
 *   M1 the no-FTS fallback silently cannot find nodes beyond the first SCAN_SPAN rowids and signals nothing;
 *   M2 a bad request throws synchronously from a method whose contract is a rejected promise;
 *   M3 `release` / `please` are classified as a busy store, hiding real faults;
 *   M4 a hub node's incident edges are read with no row cap (graph-store `getEdges` has no limit);
 *   m1 an adapter verb nobody listed (`backupTo`) reaches the database through the read-only guard;
 *   m2 `PRAGMA journal_mode(WAL)` / `load_extension()` pass the statement classifier;
 *   m3 a slow operation writes aggregates computed before a store change into the memo of the newer watermark;
 *   m4 an operation arriving while the previous handle is still closing opens a second handle.
 * Tier: S (real sqlite fixture and the production wiring; m4 drives StoreSession with a fake opener whose close() is
 *   gated, so it needs no database).
 * Gap statement: P/H/X - the Turso engine (single-writer lease, native handle close latency) is not exercised; the
 *   m4 race is shown with a gated fake close, not with a real Turso handle. Real-store runs are G-11/G-12 (OD-1).
 * Cites: item 934c9ec2, AC-G15 (M2), AC-G16 (m1, m2), AC-G17 (M4), AC-G19 (M3, m4), AC-G20 (M1), AC-G21 (m3).
 * Red run (this spec against the tree before each fix; fixed tree exit 0):
 *   `npx nx test graph-source --args="--reporter=default review-corrections.spec"` exit 1, "Tests  18 failed | 13 passed (31)":
 *     M2 AssertionError: neighbourhood depth threw synchronously
 *     M3 AssertionError: expected 'E_SOURCE_BUSY' to be 'E_INTERNAL' ("please retry the request", "released early", ...)
 *     m1 AssertionError: promise resolved "{ destPath: '/tmp/never-written.db' }" instead of rejecting
 *     m2 AssertionError: expected [Function] to throw an error (PRAGMA journal_mode(WAL), load_extension)
 *     m3 AssertionError: expected 200 to be 201
 *     m4 AssertionError: expected [ 'open:1', 'close:1:start', 'open:2' ] to deeply equal [ 'open:1', 'close:1:start' ]
 *   M1 seeded fault (SCAN_WINDOWS_PER_CALL = 1 and no resume cursor), same command, exit 1, "Tests  3 failed | 28 passed (31)":
 *     AssertionError: an empty page must be resumable, never terminal
 *     AssertionError: expected [] to deeply equal [ 'tail-zebra' ]
 *   M4 reproduced (it.fails): AssertionError: expected 3000 to be less than or equal to 1000
 *
 * Light risk map:
 *   AC-G20 -> a node above the scan span unfindable and unsignalled; a page that hides unscanned rowids behind `next: undefined`.
 *   AC-G15 -> any GraphSource method throwing instead of rejecting; a caller using .catch never seeing the error.
 *   AC-G19 -> a non-contention fault reported as E_SOURCE_BUSY; two live handles during a release.
 *   AC-G16 -> an unknown adapter verb, a PRAGMA call-form write, or an extension load reaching the store.
 *   AC-G21 -> aggregates of an older snapshot served under a newer watermark.
 *   AC-G17 -> an unbounded edge read for a hub node.
 */
import { describe, expect, it } from 'vitest';
import type { GraphSource } from '../../contract/graph-source';
import { isGraphSourceError } from '../../contract/errors';
import { guardReadOnlyAdapter, assertReadStatement } from './read-only';
import { SqlRecorder, SqliteAdapterImpl, buildFixture, recordingOpener, signal, sourceFor } from './fixture-store';
import type { StoreAdapter } from './fixture-store';
import { StoreSession, mapStoreError } from './session';
import type { OpenedStore, StoreOpener } from './types';

type SearchPage = Awaited<ReturnType<GraphSource['search']>>;

async function addNodes(fx: Awaited<ReturnType<typeof buildFixture>>, rows: Array<{ uid: string; name: string; content: string }>): Promise<void> {
  await fx.withWriter(async (a) => {
    await a.executeMany(
      rows.map((r) => ({
        sql: `INSERT INTO node (uid, kind, name, content, importance, t_created) VALUES (?, 'doc', ?, ?, 0.1, '2026-01-01T00:00:00.000Z')`,
        args: [r.uid, r.name, r.content],
      })),
    );
  });
}

async function walk(source: GraphSource, text: string, limit: number): Promise<{ ids: string[]; pages: SearchPage[] }> {
  const ids: string[] = [];
  const pages: SearchPage[] = [];
  let cursor: string | undefined;
  for (let guard = 0; guard < 200; guard += 1) {
    const page: SearchPage = await source.search({ text, limit, signal: signal(), ...(cursor ? { cursor } : {}) });
    pages.push(page);
    ids.push(...page.hits.map((h) => h.node.id));
    if (page.next === undefined) return { ids, pages };
    cursor = page.next;
  }
  throw new Error('search paging did not terminate');
}

describe('934c9ec2 AC-G20: M1 the no-FTS fallback reaches every rowid, page by page', () => {
  it('934c9ec2 AC-G20: a node beyond the scan span is found by walking next, and an unfinished scan always carries next', async () => {
    const fx = await buildFixture({});
    await addNodes(fx, [{ uid: 'far-zebra', name: 'far node', content: 'the zebrafish lives past the span' }]);
    const source = sourceFor(fx, new SqlRecorder(), { fullTextSearch: false, scanSpan: 20 });
    try {
      const first = await source.search({ text: 'zebrafish', limit: 5, signal: signal() });
      expect(first.hits.length > 0 || first.next !== undefined, 'an empty page must be resumable, never terminal').toBe(true);
      const { ids } = await walk(source, 'zebrafish', 5);
      expect(ids).toEqual(['far-zebra']);
    } finally {
      await source.close();
      fx.dispose();
    }
  });

  it('934c9ec2 AC-G20: every statement of the walk stays rowid-bounded by the configured span', async () => {
    const fx = await buildFixture({});
    await addNodes(fx, [{ uid: 'far-zebra', name: 'far node', content: 'zebrafish' }]);
    const recorder = new SqlRecorder();
    const source = sourceFor(fx, recorder, { fullTextSearch: false, scanSpan: 20 });
    try {
      await walk(source, 'zebrafish', 5);
      const scans = recorder.queries.filter((q) => /LIKE/i.test(q.sql));
      expect(scans.length).toBeGreaterThan(1);
      for (const scan of scans) {
        const [low, high] = scan.args.filter((a): a is number => typeof a === 'number');
        expect((high ?? Infinity) - (low ?? 0), scan.sql).toBeLessThanOrEqual(20);
      }
    } finally {
      await source.close();
      fx.dispose();
    }
  });
});

describe('934c9ec2 AC-G20: M1 with the default span, a table past 50000 rowids is still searchable', () => {
  it('934c9ec2 AC-G20: a node at rowid > 50000 is found by walking the fallback pages', async () => {
    const fx = await buildFixture({});
    await fx.withWriter(async (a) => {
      await a.executeRun(
        `WITH RECURSIVE s(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM s WHERE i < 50100)
         INSERT INTO node (uid, kind, name, content, importance, t_created)
         SELECT 'bulk-' || i, 'doc', 'bulk ' || i, 'filler ' || i, 0.1, '2026-01-01T00:00:00.000Z' FROM s`,
      );
    });
    await addNodes(fx, [{ uid: 'tail-zebra', name: 'tail node', content: 'the zebrafish lives at the very end' }]);
    const source = sourceFor(fx, new SqlRecorder(), { fullTextSearch: false });
    try {
      const { ids } = await walk(source, 'zebrafish', 5);
      expect(ids).toEqual(['tail-zebra']);
    } finally {
      await source.close();
      fx.dispose();
    }
  }, 60_000);
});

describe('934c9ec2 AC-G15: M2 every GraphSource method rejects, none throws', () => {
  it('934c9ec2 AC-G15: bad requests come back as rejected promises with E_BAD_REQUEST', async () => {
    const fx = await buildFixture({});
    const source = sourceFor(fx);
    try {
      const calls: Array<[string, () => Promise<unknown>]> = [
        ['neighbourhood depth', () => source.neighbourhood('n000', { depth: 7 as never, direction: 'both', maxNodes: 10, maxPerNode: 5, signal: signal() })],
        ['neighbourhood direction', () => source.neighbourhood('n000', { depth: 1, direction: 'sideways' as never, maxNodes: 10, maxPerNode: 5, signal: signal() })],
        ['search short text', () => source.search({ text: 'a', limit: 5, signal: signal() })],
        ['listNodes limit', () => source.listNodes({ limit: 0, signal: signal() })],
        ['overview limit', () => source.overview({ limit: -1, signal: signal() })],
        ['communityMembers limit', () => source.communityMembers('community:c0', { limit: 0, signal: signal() })],
      ];
      for (const [name, call] of calls) {
        let promise: Promise<unknown> = Promise.resolve();
        expect(() => {
          promise = call();
        }, `${name} threw synchronously`).not.toThrow();
        const [settled] = await Promise.allSettled([promise]);
        expect(settled?.status, name).toBe('rejected');
        expect((settled as PromiseRejectedResult).reason, name).toMatchObject({ code: 'E_BAD_REQUEST' });
      }
    } finally {
      await source.close();
      fx.dispose();
    }
  });
});

describe('934c9ec2 AC-G19: M3 only real contention maps to E_SOURCE_BUSY', () => {
  const sourceId = 'src';
  it.each([['please retry the request'], ['failed to release the page cache'], ['released early'], ['unbusy state']])(
    '934c9ec2 AC-G19: %j is a fault, not contention',
    (message) => {
      const mapped = mapStoreError(new Error(message), sourceId);
      expect(isGraphSourceError(mapped) && mapped.code).toBe('E_INTERNAL');
    },
  );
  it.each([['database is locked'], ['store is busy'], ['writer lease held by pid 4242'], ['SQLITE_BUSY: database is locked']])(
    '934c9ec2 AC-G19: %j is contention',
    (message) => {
      const mapped = mapStoreError(new Error(message), sourceId);
      expect(isGraphSourceError(mapped) && mapped.code).toBe('E_SOURCE_BUSY');
    },
  );
});

describe('934c9ec2 AC-G16: m1 the read-only adapter surface is an allowlist', () => {
  it('934c9ec2 AC-G16: an adapter verb nobody listed fails closed, and the read verbs still pass', async () => {
    const calls: string[] = [];
    const fake = {
      capabilities: { fts: true },
      config: { type: 'sqlite' },
      executeAll: async () => ({ rows: [{ n: 1 }] }),
      executeGet: async () => ({ n: 1 }),
      ftsSearch: async () => [],
      ftsCount: async () => 0,
      pragmaGet: async () => 'wal',
      close: async () => undefined,
      backupTo: async (dest: string) => {
        calls.push(`backupTo:${dest}`);
        return { destPath: dest };
      },
      someFutureWriteVerb: async () => {
        calls.push('future');
      },
    };
    type Probe = Pick<StoreAdapter, 'executeAll' | 'executeGet' | 'ftsSearch' | 'ftsCount' | 'pragmaGet' | 'capabilities' | 'config'> & {
      backupTo(dest: string): Promise<unknown>;
      someFutureWriteVerb(): Promise<void>;
    };
    const guarded = guardReadOnlyAdapter(fake as unknown as StoreAdapter) as unknown as Probe;
    await expect(guarded.backupTo('/tmp/never-written.db')).rejects.toMatchObject({ code: 'E_INTERNAL' });
    await expect(guarded.someFutureWriteVerb()).rejects.toMatchObject({ code: 'E_INTERNAL' });
    expect(calls).toEqual([]);
    await expect(guarded.executeAll('SELECT 1')).resolves.toEqual({ rows: [{ n: 1 }] });
    await expect(guarded.executeGet('SELECT 1')).resolves.toEqual({ n: 1 });
    await expect(guarded.ftsCount('node', ['content'], 'x')).resolves.toBe(0);
    await expect(guarded.ftsSearch('node', ['content'], 'x')).resolves.toEqual([]);
    await expect(guarded.pragmaGet('journal_mode')).resolves.toBe('wal');
    expect(guarded.capabilities).toEqual({ fts: true });
    expect(guarded.config).toEqual({ type: 'sqlite' });
  });

  it('934c9ec2 AC-G16: the real sqlite adapter refuses its own backupTo through the guard', async () => {
    const fx = await buildFixture({});
    const raw = new SqliteAdapterImpl(fx.dbPath, { readonly: true });
    try {
      const guarded = guardReadOnlyAdapter(raw) as StoreAdapter & { backupTo?: (d: string) => Promise<unknown> };
      expect(typeof guarded.backupTo).toBe('function');
      await expect(guarded.backupTo?.(`${fx.dir}/copy.db`)).rejects.toMatchObject({ code: 'E_INTERNAL' });
    } finally {
      await raw.close();
      fx.dispose();
    }
  });
});

describe('934c9ec2 AC-G16: m2 the statement classifier refuses PRAGMA call-form writes and extension loads', () => {
  const refused = [
    'PRAGMA journal_mode(WAL)',
    'pragma journal_mode (WAL)',
    'PRAGMA main.journal_mode(DELETE)',
    'PRAGMA writable_schema(1)',
    '/* c */ PRAGMA writable_schema(ON)',
    "SELECT load_extension('/tmp/evil.dylib')",
    "SELECT LOAD_EXTENSION ('/tmp/evil.dylib', 'init')",
    "WITH x AS (SELECT load_extension('/tmp/e')) SELECT * FROM x",
  ];
  const allowed = ['PRAGMA table_info(node)', 'PRAGMA main.table_info(node)', 'PRAGMA journal_mode', 'PRAGMA user_version', 'PRAGMA index_list(node)', "SELECT 'a word' AS word"];
  for (const sql of refused) it(`934c9ec2 AC-G16: refuses ${JSON.stringify(sql)}`, () => expect(() => assertReadStatement(sql)).toThrow(/read-only/));
  for (const sql of allowed) it(`934c9ec2 AC-G16: allows ${JSON.stringify(sql)}`, () => expect(() => assertReadStatement(sql)).not.toThrow());

  it('934c9ec2 AC-G16: the reader refuses an extension load even though it is a single SELECT', async () => {
    const fx = await buildFixture({});
    try {
      const opened = await recordingOpener()({ dbPath: fx.dbPath, engine: 'sqlite', readonly: true, allowFtsInReadonly: true });
      try {
        await expect(opened.reader.all("SELECT load_extension('/tmp/evil.dylib')")).rejects.toMatchObject({ code: 'E_INTERNAL' });
      } finally {
        await opened.close();
      }
    } finally {
      fx.dispose();
    }
  });
});

describe('934c9ec2 AC-G21: m3 a slow operation cannot poison the memo of a newer watermark', () => {
  it('934c9ec2 AC-G21: counts computed before a store change are not served under the watermark after it', async () => {
    const fx = await buildFixture({});
    const base = recordingOpener(new SqlRecorder());
    let armed = false;
    let reached!: () => void;
    const hasReached = new Promise<void>((r) => (reached = r));
    let release!: () => void;
    const released = new Promise<void>((r) => (release = r));
    const opener: StoreOpener = async (request) => {
      const opened = await base(request);
      return {
        ...opened,
        backend: {
          ...opened.backend,
          countBy: async (field, filter) => {
            const counts = await opened.backend.countBy(field, filter);
            if (armed) {
              armed = false;
              reached();
              await released;
            }
            return counts;
          },
        },
      };
    };
    const source = sourceFor(fx, new SqlRecorder(), { opener });
    try {
      armed = true;
      const slow = source.schema(signal());
      await hasReached;
      await fx.mutate();
      await source.listNodes({ limit: 1, signal: signal() }); // a newer operation moves the memo to the new watermark
      release();
      await slow;
      const after = await source.schema(signal());
      expect(after.nodeCount).toBe(201);
    } finally {
      release();
      await source.close();
      fx.dispose();
    }
  });
});

describe('934c9ec2 AC-G19: m4 a release finishes closing before the next open', () => {
  function gatedStore(log: string[], id: number, gate: Promise<void>): OpenedStore {
    return {
      backend: {} as OpenedStore['backend'],
      reader: { all: async () => [] } as unknown as OpenedStore['reader'],
      close: async () => {
        log.push(`close:${id}:start`);
        await gate;
        log.push(`close:${id}:end`);
      },
    };
  }

  it('934c9ec2 AC-G19: run() arriving during store.close() opens only after the close completed', async () => {
    const log: string[] = [];
    let opens = 0;
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    const opener: StoreOpener = async () => {
      opens += 1;
      log.push(`open:${opens}`);
      return gatedStore(log, opens, opens === 1 ? gate : Promise.resolve());
    };
    const session = new StoreSession({
      sourceId: 's',
      request: { dbPath: '/nowhere', engine: 'sqlite', readonly: true, allowFtsInReadonly: true },
      opener,
      idleReleaseMs: 60_000,
      queryTimeoutMs: 30_000,
      trace: (event, fields) => void [event, fields],
    });
    await session.run(signal(), async () => 'warm');
    const closing = session.close(); // release() is now parked inside store.close()
    await new Promise((r) => setTimeout(r, 10));
    const racing = session.run(signal(), async () => 'second');
    await new Promise((r) => setTimeout(r, 10));
    expect(log).toEqual(['open:1', 'close:1:start']); // no second handle while the first is still closing
    open();
    await closing;
    await expect(racing).resolves.toBe('second');
    expect(log).toEqual(['open:1', 'close:1:start', 'close:1:end', 'open:2']);
    await session.close();
  });
});

describe('934c9ec2 AC-G17: M4 a hub node\'s incident edges are read without a row cap', () => {
  // OPEN: reproduced, not fixable inside adapters/store. graph-store `getEdges` takes no `limit`, and AC-G17 allows no
  // edge statement other than keyed `getEdges` reads and the two scalar aggregates, so a cap needs either a `limit` on
  // `IEdgeQuery` (libs/data/graph/graph-store) or an amended AC-G17. `it.fails` pins the gap: when a cap lands this
  // test starts passing, vitest reports it as a failure, and the `.fails` must be removed.
  it.fails('934c9ec2 AC-G17: no single edge read returns more than 1000 rows for a 3000-edge hub', async () => {
    const fx = await buildFixture({});
    await fx.withWriter(async (a) => {
      await a.executeRun(
        `WITH RECURSIVE s(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM s WHERE i < 3000)
         INSERT INTO node (uid, kind, name, content, importance, t_created)
         SELECT 'spoke-' || i, 'doc', 'spoke ' || i, 'spoke', 0.1, '2026-01-01T00:00:00.000Z' FROM s`,
      );
      await a.executeRun(`INSERT INTO node (uid, kind, name, content, importance, t_created) VALUES ('big-hub', 'doc', 'big hub', 'hub', 0.9, '2026-01-01T00:00:00.000Z')`);
      await a.executeRun(
        `INSERT INTO edge (src, dst, rel, t_created)
         SELECT n.rowid, (SELECT rowid FROM node WHERE uid = 'big-hub'), 'LINKS', '2026-01-01T00:00:00.000Z' FROM node n WHERE n.uid LIKE 'spoke-%'`,
      );
    });
    const recorder = new SqlRecorder();
    const source = sourceFor(fx, recorder);
    try {
      const detail = await source.node('big-hub', signal());
      expect(detail.degree.in).toBe(3000); // the degree stays exact
      expect(Math.max(...recorder.edgeRowCounts)).toBeLessThanOrEqual(1000);
    } finally {
      await source.close();
      fx.dispose();
    }
  }, 60_000);
});
