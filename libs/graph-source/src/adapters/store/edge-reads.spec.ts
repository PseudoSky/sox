/**
 * Failure mode guarded: an edge read that is not keyed by node ids (a `rel`-only or unbounded scan), a per-node query
 * loop (N+1) for communityId / externalEdges, an unchunked id list, a `schema()` that scans or selects whole tables.
 * Tier: S (real sqlite fixtures; a recorder beneath the read-only guard captures the SQL and the backend-level
 *   `getEdges` arguments; EXPLAIN QUERY PLAN is run on a separate connection).
 * Gap statement: P/H/X - query plans are SQLite's; Turso plans can differ (its planner is the same SQL surface, but
 *   the plan text is not asserted there). Real-store runs are G-11/G-12 (OD-1).
 * Cites: item 934c9ec2, AC-G17 (every edge read is getEdges({srcs|dsts|src|dst}), never rel-only or unbounded),
 *   AC-G79 (communityId via one batched MEMBER_OF read per <=500-id chunk; externalEdges from bounded batched reads;
 *   edgesBetween via getEdges({srcs,dsts})), AC-G20 (schema() uses countBy and bounded queries, no full-table SELECT *).
 * Red run (seeded fault, reverted after the run; unfaulted tree exit 0): graph-reads.ts RELS_CHUNK = CHUNK (500 binds with a rel, over the 500-bind limit):
 *   `npx nx test graph-source --args="--reporter=default edge-reads.spec"` exit 1, "Tests  1 failed | 11 passed (12)":
 *     AssertionError: expected [ 500 ] to deeply equal [ 499, 1 ]
 *
 * Light risk map:
 *   AC-G17 -> getEdges({rel}) or getEdges({}) anywhere; an id list > 500; an edge statement outside the two documented
 *            aggregates that is not `WHERE src|dst IN/=`; a plan that SCANs edge.
 *   AC-G79 -> communityId read per node; MEMBER_OF reads not batched or not chunked at <= 500; externalEdges read per
 *            member; edgesBetween not using srcs+dsts.
 *   AC-G20 -> countBy not used for kinds; a SELECT over node/edge without WHERE/LIMIT/GROUP BY.
 */
import { describe, expect, it } from 'vitest';
import { SqlRecorder, buildFixture, signal, sourceFor } from './fixture-store';
import type { Fixture, IEdgeQueryLike } from './fixture-store';

const MAX_BINDS = 500;

const isKeyed = (q: IEdgeQueryLike): boolean => (q.srcs?.length ?? 0) > 0 || (q.dsts?.length ?? 0) > 0 || q.src !== undefined || q.dst !== undefined;

/** The only statements allowed to touch `edge` without an id key: scalar aggregates that return no edge rows. */
const REL_COUNT_AGGREGATE = /^SELECT e\.rel AS rel, COUNT\(\*\) AS n FROM edge e\s+JOIN node s ON s\.rowid = e\.src JOIN node d ON d\.rowid = e\.dst[\s\S]*GROUP BY e\.rel ORDER BY e\.rel$/;
const WATERMARK_PROBE = /^SELECT \(SELECT MAX\(rowid\) FROM node\) AS n, \(SELECT MAX\(rowid\) FROM edge\) AS e$/;
const KEYED_EDGE_READ = /^SELECT \* FROM edge WHERE [\s\S]*\b(src|dst) (IN|=) /;

async function workload(fx: Fixture, recorder: SqlRecorder): Promise<void> {
  const communities = fx.expectations.hasCommunities;
  const source = sourceFor(fx, recorder);
  const ids = (await source.listNodes({ limit: 500, signal: signal() })).nodes.map((n) => n.id);
  await source.schema(signal());
  await source.overview({ limit: 200, signal: signal() });
  await source.node('n000', signal());
  for (const depth of [1, 2, 3] as const) {
    await source.neighbourhood('n000', { depth, direction: 'both', maxNodes: 400, maxPerNode: 25, signal: signal() });
  }
  await source.neighbourhood('n010', { depth: 2, direction: 'out', rels: ['LINKS'], maxNodes: 50, maxPerNode: 5, signal: signal() });
  for (let k = 0; communities && k < 6; k += 1) await source.communityMembers(`community:c${k}`, { limit: 500, signal: signal() });
  await source.edgesBetween({ fromIds: ids.slice(0, 200), toIds: ids.slice(0, 200), signal: signal() });
  await source.edgesBetween({ fromIds: ['n000'], toIds: ids.slice(0, 100), rels: ['LINKS', 'MENTIONS'], signal: signal() });
  await source.search({ text: 'quokka', limit: 5, signal: signal() });
  await source.close();
}

describe('934c9ec2 AC-G17: every edge read is keyed and bounded', () => {
  for (const communities of [true, false]) {
    it(`934c9ec2 AC-G17: backend getEdges arguments are srcs|dsts|src|dst keyed, never rel-only, <= ${MAX_BINDS} ids (communities=${communities})`, async () => {
      const fx = await buildFixture({ communities });
      const recorder = new SqlRecorder();
      try {
        await workload(fx, recorder);
        const queries = recorder.edgeQueries;
        expect(queries.length).toBeGreaterThan(20);
        for (const q of queries) {
          expect(isKeyed(q), JSON.stringify(q).slice(0, 200)).toBe(true);
          expect(q.rel, 'scalar rel is a rel-only shape').toBeUndefined();
          expect(q.metadata, 'metadata filters are never used').toBeUndefined();
          expect(q.srcs?.length ?? 0).toBeLessThanOrEqual(MAX_BINDS);
          expect(q.dsts?.length ?? 0).toBeLessThanOrEqual(MAX_BINDS);
          if (q.rels !== undefined) expect(q.rels.length).toBeLessThanOrEqual(64);
        }
      } finally {
        fx.dispose();
      }
    });

    it(`934c9ec2 AC-G17: every SQL statement touching edge is a keyed IN/= read or one of the two scalar aggregates (communities=${communities})`, async () => {
      const fx = await buildFixture({ communities });
      const recorder = new SqlRecorder();
      try {
        await workload(fx, recorder);
        const touching = recorder.queries.filter((q) => /\bFROM edge\b/i.test(q.sql));
        expect(touching.length).toBeGreaterThan(20);
        const unexplained = touching.filter((q) => !(KEYED_EDGE_READ.test(q.sql) || REL_COUNT_AGGREGATE.test(q.sql.trim()) || WATERMARK_PROBE.test(q.sql.trim())));
        expect(unexplained.map((q) => q.sql)).toEqual([]);
        for (const q of touching.filter((s) => KEYED_EDGE_READ.test(s.sql))) expect(q.args.length).toBeLessThanOrEqual(MAX_BINDS);
      } finally {
        fx.dispose();
      }
    });
  }

  it('934c9ec2 AC-G17: the keyed edge statements run as an index SEARCH on ix_edge_*_live, never a SCAN of edge', async () => {
    const fx = await buildFixture({});
    const recorder = new SqlRecorder();
    try {
      await workload(fx, recorder);
      const shapes = new Map<string, unknown[]>();
      for (const q of recorder.queries) if (KEYED_EDGE_READ.test(q.sql) && !shapes.has(q.sql.replace(/\(\?(, \?)*\)/g, '(?)'))) shapes.set(q.sql.replace(/\(\?(, \?)*\)/g, '(?)'), q.args.length > 0 ? q.args : []);
      expect(shapes.size).toBeGreaterThanOrEqual(3);
      const plans = await fx.withWriter(async (adapter) => {
        const out: string[] = [];
        for (const q of recorder.queries.filter((s) => KEYED_EDGE_READ.test(s.sql)).slice(0, 60)) {
          const { rows } = await adapter.executeAll<{ detail: string }>(`EXPLAIN QUERY PLAN ${q.sql}`, q.args);
          out.push(rows.map((r) => r.detail).join(' | '));
        }
        return out;
      });
      expect(plans.length).toBeGreaterThan(10);
      for (const plan of plans) {
        expect(plan).toMatch(/SEARCH edge/);
        expect(plan).not.toMatch(/SCAN edge/);
      }
    } finally {
      fx.dispose();
    }
  });
});

describe('934c9ec2 AC-G79: batched community and edge reads', () => {
  /** A fixture whose community c0 has well over 500 members, so chunking at <= 500 ids is observable. */
  async function bigCommunity(): Promise<Fixture> {
    const fx = await buildFixture({});
    await fx.withWriter(async (adapter) => {
      const community = await adapter.executeGet<{ rowid: number }>("SELECT rowid FROM node WHERE uid = 'community:c0'");
      const rows = Array.from({ length: 700 }, (_, i) => ({ sql: `INSERT INTO node (uid, kind, name, content, importance, t_created) VALUES (?, 'doc', ?, 'x', 0.1, '2026-01-01T00:00:00.000Z')`, args: [`bulk-${i}`, `bulk ${i}`] }));
      await adapter.executeMany(rows);
      const { rows: ids } = await adapter.executeAll<{ rowid: number }>("SELECT rowid FROM node WHERE uid LIKE 'bulk-%'");
      await adapter.executeMany(ids.map((r) => ({ sql: `INSERT INTO edge (src, dst, rel, t_created) VALUES (?, ?, 'MEMBER_OF', '2026-01-01T00:00:00.000Z')`, args: [r.rowid, community?.rowid ?? 0] })));
    });
    return fx;
  }

  it('934c9ec2 AC-G79: a page of 500 nodes gets communityId from ceil(500/499)=2 batched getEdges({srcs, rels:[MEMBER_OF]}) calls, not 500', async () => {
    const fx = await bigCommunity();
    const recorder = new SqlRecorder();
    const source = sourceFor(fx, recorder);
    try {
      const page = await source.listNodes({ limit: 500, signal: signal() });
      expect(page.nodes).toHaveLength(500);
      const membership = recorder.edgeQueries.filter((q) => q.rels?.length === 1 && q.rels[0] === 'MEMBER_OF' && (q.srcs?.length ?? 0) > 0);
      expect(membership.map((q) => q.srcs?.length)).toEqual([499, 1]);
      expect(new Set(membership.flatMap((q) => [...(q.srcs ?? [])])).size).toBe(500);
      // and it is the communityId source: bulk nodes belong to c0
      expect(page.nodes.filter((n) => n.id.startsWith('bulk-')).every((n) => n.communityId === 'community:c0')).toBe(true);
    } finally {
      await source.close();
      fx.dispose();
    }
  });

  it('934c9ec2 AC-G79: a window of N nodes issues one MEMBER_OF read per <= 500 ids (neighbourhood of 61 nodes -> exactly one)', async () => {
    const fx = await buildFixture({});
    const recorder = new SqlRecorder();
    const source = sourceFor(fx, recorder);
    try {
      const w = await source.neighbourhood('n000', { depth: 2, direction: 'both', maxNodes: 61, maxPerNode: 10, signal: signal() });
      expect(w.nodes).toHaveLength(61);
      const membership = recorder.edgeQueries.filter((q) => q.rels?.length === 1 && q.rels[0] === 'MEMBER_OF' && (q.srcs?.length ?? 0) > 0);
      expect(membership).toHaveLength(1);
      expect(membership[0]?.srcs).toHaveLength(61);
      expect(w.nodes.every((n) => n.communityId !== undefined)).toBe(true);
    } finally {
      await source.close();
      fx.dispose();
    }
  });

  it('934c9ec2 AC-G79: communityMembers computes externalEdges from O(1) batched reads, independent of the member count', async () => {
    const fx = await buildFixture({});
    const small = new SqlRecorder();
    const sourceA = sourceFor(fx, small);
    const bigFx = await bigCommunity();
    const big = new SqlRecorder();
    const sourceB = sourceFor(bigFx, big);
    try {
      const a = await sourceA.communityMembers('community:c1', { limit: 500, signal: signal() });
      expect(a.nodes.length).toBeGreaterThan(20);
      const b = await sourceB.communityMembers('community:c0', { limit: 500, signal: signal() });
      expect(b.nodes).toHaveLength(500);
      expect(b.externalEdges).toBeDefined();
      const keyedA = small.edgeQueries.length;
      const keyedB = big.edgeQueries.length;
      expect(keyedA).toBeLessThan(15);
      expect(keyedB).toBeLessThan(25); // 700+ members: a per-member loop would be > 500 reads
      for (const q of [...small.edgeQueries, ...big.edgeQueries]) expect(isKeyed(q)).toBe(true);
    } finally {
      await sourceA.close();
      await sourceB.close();
      fx.dispose();
      bigFx.dispose();
    }
  });

  it('934c9ec2 AC-G79: edgesBetween reads getEdges({srcs, dsts}) in both directions and nothing else', async () => {
    const fx = await buildFixture({});
    const recorder = new SqlRecorder();
    const source = sourceFor(fx, recorder);
    try {
      const r = await source.edgesBetween({ fromIds: ['n000'], toIds: ['n003', 'n006', 'n007'], signal: signal() });
      expect(r.edges.length).toBeGreaterThan(0);
      const edgeReads = recorder.edgeQueries;
      expect(edgeReads).toHaveLength(2);
      for (const q of edgeReads) {
        expect(q.srcs?.length).toBeGreaterThan(0);
        expect(q.dsts?.length).toBeGreaterThan(0);
        expect(q.rel).toBeUndefined();
      }
      const [forward, backward] = edgeReads;
      expect(forward?.srcs).toHaveLength(1);
      expect(forward?.dsts).toHaveLength(3);
      expect(backward?.srcs).toHaveLength(3);
      expect(backward?.dsts).toHaveLength(1);
    } finally {
      await source.close();
      fx.dispose();
    }
  });

  it('934c9ec2 AC-G79: edgesBetween with an empty side, or with only unknown ids, issues no edge read', async () => {
    const fx = await buildFixture({});
    const recorder = new SqlRecorder();
    const source = sourceFor(fx, recorder);
    try {
      expect((await source.edgesBetween({ fromIds: [], toIds: ['n000'], signal: signal() })).edges).toEqual([]);
      expect((await source.edgesBetween({ fromIds: ['n000'], toIds: ['__nope__'], signal: signal() })).edges).toEqual([]);
      expect(recorder.edgeQueries).toEqual([]);
    } finally {
      await source.close();
      fx.dispose();
    }
  });
});

describe('934c9ec2 AC-G20: schema() uses countBy and bounded queries', () => {
  it('934c9ec2 AC-G20: kinds come from one backend.countBy("kind") and no statement scans a table without a bound', async () => {
    const fx = await buildFixture({});
    const recorder = new SqlRecorder();
    const source = sourceFor(fx, recorder);
    try {
      const schema = await source.schema(signal());
      expect(schema.nodeCount).toBe(200);
      expect(schema.edgeCount).toBe(528);
      expect(schema.kinds.map((k) => [k.kind, k.count])).toEqual([['doc', 67], ['person', 67], ['task', 66]]);
      expect(schema.rels.map((r) => [r.rel, r.count]).sort()).toEqual([['LINKS', expect.any(Number)], ['MENTIONS', expect.any(Number)], ['OWNS', expect.any(Number)]]);
      expect(recorder.calls.filter((c) => c.method === 'countBy').map((c) => c.args[0])).toEqual(['kind']);
      const bounded = /\bWHERE\b[\s\S]*\bLIMIT\b|\bGROUP BY\b|MAX\(rowid\)/i;
      const scans = recorder.queries.filter((q) => /\bFROM (node|edge)\b/i.test(q.sql) && !bounded.test(q.sql));
      expect(scans.map((q) => q.sql)).toEqual([]);
      expect(recorder.queries.some((q) => /SELECT \* FROM (node|edge)\s*$/i.test(q.sql.trim()))).toBe(false);
      for (const kind of schema.kinds) expect(kind.propertyKeys).toBeInstanceOf(Array);
    } finally {
      await source.close();
      fx.dispose();
    }
  });

  it('934c9ec2 AC-G20: per-kind and per-rel counts equal independent recounts of the live nodes and edges', async () => {
    const fx = await buildFixture({});
    const source = sourceFor(fx);
    try {
      const schema = await source.schema(signal());
      const truth = await fx.withWriter(async (a) => ({
        kinds: (await a.executeAll<{ kind: string; n: number }>("SELECT kind, COUNT(*) AS n FROM node WHERE t_invalid IS NULL AND kind <> 'community' GROUP BY kind ORDER BY kind")).rows,
        rels: (await a.executeAll<{ rel: string; n: number }>("SELECT rel, COUNT(*) AS n FROM edge WHERE t_invalid IS NULL AND rel <> 'MEMBER_OF' GROUP BY rel ORDER BY rel")).rows,
      }));
      expect(schema.kinds.map((k) => ({ kind: k.kind, n: k.count }))).toEqual(truth.kinds);
      expect(schema.rels.map((r) => ({ rel: r.rel, n: r.count }))).toEqual(truth.rels);
    } finally {
      await source.close();
      fx.dispose();
    }
  });
});
