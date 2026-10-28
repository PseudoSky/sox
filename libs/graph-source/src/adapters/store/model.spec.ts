/**
 * Failure mode guarded: counts, degrees, windows and stubs disagree about which nodes and edges exist - an invalidated
 * node, a superseded node, a dead edge, a self-loop or a multi-community member leaks into one operation but not another.
 * Tier: S (real sqlite fixture edited through a second writable connection before the source is opened).
 * Gap statement: P/H/X - none beyond the engine note in conformance.spec.ts; the semantics are SQL-level facts of the
 *   graph-store schema (t_invalid, is_superseded, MEMBER_OF), identical on every engine.
 * Cites: item 934c9ec2, AC-G15 (one self-consistent model: N = live current non-community nodes, E = live edges among
 *   them), AC-G20 (counts), AC-G79 (lowest-id communityId, externalEdges under multi-membership).
 * Red run (seeded fault, reverted after the run; unfaulted tree exit 0): graph-reads.ts node-eligibility SQL loses `t_invalid IS NULL`; and communities.ts aggregateExternal `weight += 1` -> `+= 2` (two runs):
 *   `npx nx test graph-source --args="--reporter=default model.spec"` exit 1, "Tests  2 failed | 2 passed (4) and 1 failed | 3 passed (4)":
 *     AssertionError: expected { in: 3, out: 3 } to deeply equal { in: 3, out: 2 }; and AssertionError: expected 2 to be 1
 *
 * Light risk map:
 *   AC-G15 -> dead/superseded nodes or dead edges counted; a self-loop double-counted as an edge or a neighbour; a
 *            dead member in memberCount; an invalidated community in the overview.
 *   AC-G79 -> communityId not the lowest id; externalEdges weights wrong for a multi-community member.
 */
import { describe, expect, it } from 'vitest';
import type { GraphSource } from '../../contract/graph-source';
import { buildFixture, signal, sourceFor } from './fixture-store';
import type { Fixture } from './fixture-store';

const NOW = '2026-02-02T00:00:00.000Z';

async function rowid(fx: Fixture, uid: string): Promise<number> {
  return fx.withWriter(async (a) => (await a.executeGet<{ rowid: number }>('SELECT rowid FROM node WHERE uid = ?', [uid]))?.rowid ?? -1);
}

async function degreeOf(source: GraphSource, id: string): Promise<{ in: number; out: number }> {
  const d = (await source.node(id, signal())).degree;
  return { in: d.in, out: d.out };
}

describe('934c9ec2 AC-G15: one model for counts, degrees, windows and stubs', () => {
  it('934c9ec2 AC-G15: invalidated and superseded nodes, and edges touching them, change nothing about N or E', async () => {
    const clean = await buildFixture({});
    const dirty = await buildFixture({});
    const cleanSource = sourceFor(clean);
    const source = sourceFor(dirty);
    try {
      await dirty.withWriter(async (a) => {
        await a.executeRun(`INSERT INTO node (uid, kind, name, content, t_created, t_invalid) VALUES ('dead-1', 'doc', 'zebra tombstone', 'zebra', ?, ?)`, [NOW, NOW]);
        await a.executeRun(`INSERT INTO node (uid, kind, name, content, t_created, is_superseded) VALUES ('old-1', 'doc', 'zebra predecessor', 'zebra', ?, 1)`, [NOW]);
        const ids = Object.fromEntries((await a.executeAll<{ uid: string; rowid: number }>("SELECT uid, rowid FROM node WHERE uid IN ('dead-1','old-1','n001','n002','n003','n004')")).rows.map((r) => [r.uid, r.rowid]));
        await a.executeMany([
          { sql: `INSERT INTO edge (src, dst, rel, t_created) VALUES (?, ?, 'LINKS', ?)`, args: [ids['n001'], ids['dead-1'], NOW] },
          { sql: `INSERT INTO edge (src, dst, rel, t_created) VALUES (?, ?, 'LINKS', ?)`, args: [ids['old-1'], ids['n002'], NOW] },
          { sql: `INSERT INTO edge (src, dst, rel, t_created, t_invalid) VALUES (?, ?, 'OWNS', ?, ?)`, args: [ids['n003'], ids['n004'], NOW, NOW] },
        ]);
      });
      const [a, b] = [await cleanSource.schema(signal()), await source.schema(signal())];
      expect({ nodes: b.nodeCount, edges: b.edgeCount }).toEqual({ nodes: 200, edges: 528 });
      expect(b.kinds).toEqual(a.kinds);
      expect(b.rels).toEqual(a.rels);
      for (const id of ['n001', 'n002', 'n003', 'n004']) expect(await degreeOf(source, id)).toEqual(await degreeOf(cleanSource, id));
      await expect(source.node('dead-1', signal())).rejects.toMatchObject({ code: 'E_NOT_FOUND' });
      await expect(source.node('old-1', signal())).rejects.toMatchObject({ code: 'E_NOT_FOUND' });
      await expect(source.neighbourhood('dead-1', { depth: 1, direction: 'both', maxNodes: 10, maxPerNode: 5, signal: signal() })).rejects.toMatchObject({ code: 'E_NOT_FOUND' });
      expect((await source.listNodes({ limit: 500, signal: signal() })).total).toBe(200);
      expect((await source.search({ text: 'zebra', limit: 10, signal: signal() })).hits).toEqual([]);
      expect((await source.edgesBetween({ fromIds: ['n001'], toIds: ['dead-1'], signal: signal() })).edges).toEqual([]);
      const w = await source.neighbourhood('n001', { depth: 1, direction: 'both', maxNodes: 400, maxPerNode: 400, signal: signal() });
      const w0 = await cleanSource.neighbourhood('n001', { depth: 1, direction: 'both', maxNodes: 400, maxPerNode: 400, signal: signal() });
      expect(w.nodes.map((n) => n.id)).toEqual(w0.nodes.map((n) => n.id));
      expect(w.stubs).toEqual(w0.stubs);
    } finally {
      await cleanSource.close();
      await source.close();
      clean.dispose();
      dirty.dispose();
    }
  });

  it('934c9ec2 AC-G15: a self-loop is one edge, counts twice in the degree, and is never its own neighbour', async () => {
    const fx = await buildFixture({});
    const source = sourceFor(fx);
    try {
      const before = await degreeOf(source, 'n010');
      await source.close();
      const row = await rowid(fx, 'n010');
      await fx.withWriter((a) => a.executeRun(`INSERT INTO edge (src, dst, rel, t_created) VALUES (?, ?, 'LINKS', ?)`, [row, row, NOW]).then(() => undefined));
      const after = await degreeOf(source, 'n010');
      expect(after.out).toBe(before.out + 1);
      expect(after.in).toBe(before.in + 1);
      expect((await source.schema(signal())).edgeCount).toBe(529);
      const w = await source.neighbourhood('n010', { depth: 1, direction: 'both', maxNodes: 400, maxPerNode: 400, signal: signal() });
      expect(w.nodes.filter((n) => n.id === 'n010')).toHaveLength(1);
      expect(w.stubs.some((stub) => stub.anchor === 'n010')).toBe(false); // n010 is fully expanded; stubs belong to its neighbours
      expect(w.edges.filter((e) => e.source === 'n010' && e.target === 'n010')).toHaveLength(1);
    } finally {
      await source.close();
      fx.dispose();
    }
  });
});

describe('934c9ec2 AC-G79: communities under invalidation and multi-membership', () => {
  it('934c9ec2 AC-G79: an invalidated member leaves memberCount and the member list; an invalidated community leaves the overview', async () => {
    const fx = await buildFixture({});
    const source = sourceFor(fx);
    try {
      const before = (await source.overview({ limit: 50, signal: signal() })).nodes;
      const c2 = before.find((n) => n.id === 'community:c2');
      expect(c2?.meta?.memberCount).toBeGreaterThan(10);
      await source.close();
      await fx.withWriter(async (a) => {
        await a.executeRun("UPDATE node SET t_invalid = ? WHERE uid = 'n070'", [NOW]);
        await a.executeRun("UPDATE node SET t_invalid = ? WHERE uid = 'community:c5'", [NOW]);
      });
      const after = (await source.overview({ limit: 50, signal: signal() })).nodes;
      expect(after.some((n) => n.id === 'community:c5')).toBe(false);
      expect(after).toHaveLength(5);
      const mid = n070Community(after);
      expect(mid?.meta?.memberCount).toBe((before.find((n) => n.id === mid.id)?.meta?.memberCount ?? 0) - 1);
      const members = await source.communityMembers(mid.id, { limit: 500, signal: signal() });
      expect(members.nodes.some((n) => n.id === 'n070')).toBe(false);
      await expect(source.communityMembers('community:c5', { limit: 5, signal: signal() })).rejects.toMatchObject({ code: expect.stringMatching(/E_NOT_FOUND|E_BAD_REQUEST/) });
    } finally {
      await source.close();
      fx.dispose();
    }
  });

  it('934c9ec2 AC-G79: a node in two communities reports the lowest id, appears in both member lists, and externalEdges weights follow the underlying edges', async () => {
    const fx = await buildFixture({});
    const source = sourceFor(fx);
    try {
      // n050 belongs to community:c1 (generator); add community:c0 as well.
      await fx.withWriter(async (a) => {
        const r = (await a.executeAll<{ uid: string; rowid: number }>("SELECT uid, rowid FROM node WHERE uid IN ('n050','community:c0')")).rows;
        const node = r.find((x) => x.uid === 'n050')?.rowid ?? 0;
        const community = r.find((x) => x.uid === 'community:c0')?.rowid ?? 0;
        await a.executeRun(`INSERT INTO edge (src, dst, rel, t_created) VALUES (?, ?, 'MEMBER_OF', ?)`, [node, community, NOW]);
      });
      expect((await source.node('n050', signal())).node.communityId).toBe('community:c0');
      const inC0 = (await source.communityMembers('community:c0', { limit: 500, signal: signal() })).nodes.map((n) => n.id);
      const inC1 = (await source.communityMembers('community:c1', { limit: 500, signal: signal() })).nodes.map((n) => n.id);
      expect(inC0).toContain('n050');
      expect(inC1).toContain('n050');
      expect((await source.communityMembers('community:c1', { limit: 500, signal: signal() })).nodes.find((n) => n.id === 'n050')?.communityId).toBe('community:c0');
      // independent recount of n050's external edges toward community:c0 from the database
      const truth = await fx.withWriter(async (a) => {
        const q = `SELECT COUNT(*) AS n FROM edge e
                    WHERE e.t_invalid IS NULL AND e.rel <> 'MEMBER_OF'
                      AND ((e.src = (SELECT rowid FROM node WHERE uid = 'n050') AND e.dst IN (SELECT m.src FROM edge m WHERE m.rel = 'MEMBER_OF' AND m.dst = (SELECT rowid FROM node WHERE uid = 'community:c0')))
                        OR (e.dst = (SELECT rowid FROM node WHERE uid = 'n050') AND e.src IN (SELECT m.src FROM edge m WHERE m.rel = 'MEMBER_OF' AND m.dst = (SELECT rowid FROM node WHERE uid = 'community:c0'))))`;
        return (await a.executeGet<{ n: number }>(q))?.n ?? -1;
      });
      const ext = (await source.communityMembers('community:c1', { limit: 500, signal: signal() })).externalEdges ?? [];
      const toC0 = ext.find((e) => e.source === 'n050' && e.target === 'community:c0');
      expect(toC0?.weight ?? 0).toBe(truth);
      expect(truth).toBeGreaterThan(0);
    } finally {
      await source.close();
      fx.dispose();
    }
  });
});

/** The community n070 belonged to in the generated fixture (floor(70*6/200) = 2). */
function n070Community(metas: ReadonlyArray<{ id: string; meta?: { memberCount: number } }>): { id: string; meta?: { memberCount: number } } {
  return metas.find((m) => m.id === 'community:c2') ?? { id: 'community:c2' };
}
