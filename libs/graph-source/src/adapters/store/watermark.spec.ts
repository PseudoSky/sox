/**
 * Failure mode guarded: watermark() that does not move when the graph grows (the Refresh button silently serves stale
 * data), moves on a read, scans a table to compute itself, or a memo that survives growth; and the documented blind
 * spot (an in-place invalidate does not move it) drifting without the documentation noticing.
 * Tier: S (real sqlite fixture, a second writable connection plays "another process").
 * Gap statement: P/H/X - a Turso store's rowid maxima are the same SQL; its plan text is not asserted. A watermark that
 *   catches in-place UPDATEs would need a schema change (an indexed marker) and is out of scope for a read-only adapter.
 * Cites: item 934c9ec2, AC-G21 (watermark() changes after a fixture write and not otherwise; the marker is index-backed).
 * Red run (seeded fault, reverted after the run; unfaulted tree exit 0): graph-reads.ts probeWatermark returns `n<max>.e0` (edge maximum dropped):
 *   `npx nx test graph-source --args="--reporter=default watermark.spec"` exit 1, "Tests  2 failed | 3 passed (5)":
 *     AssertionError: expected 'n206.e0' to be 'n206.e728'
 *
 * Light risk map:
 *   AC-G21 -> insert (node, edge, node+edge) not changing it; a read changing it; an O(n) plan; the memo of counts not
 *            dropped when it moves; info().watermark disagreeing with watermark(); window.watermark stale.
 */
import { describe, expect, it } from 'vitest';
import { SqlRecorder, buildFixture, signal, sourceFor } from './fixture-store';

const NOW = '2026-02-02T00:00:00.000Z';

describe('934c9ec2 AC-G21: watermark()', () => {
  it('934c9ec2 AC-G21: is n<max node rowid>.e<max edge rowid>, stable across every read', async () => {
    const fx = await buildFixture({});
    const source = sourceFor(fx);
    try {
      const w0 = await source.watermark(signal());
      expect(w0).toBe('n206.e728'); // 206 node rows (200 + 6 communities); 528 relation edges + 200 MEMBER_OF rows
      await source.schema(signal());
      await source.overview({ limit: 50, signal: signal() });
      await source.node('n000', signal());
      await source.neighbourhood('n000', { depth: 2, direction: 'both', maxNodes: 50, maxPerNode: 5, signal: signal() });
      await source.listNodes({ limit: 20, signal: signal() });
      await source.search({ text: 'quokka', limit: 3, signal: signal() });
      expect(await source.watermark(signal())).toBe(w0);
      const info = await source.info(signal());
      expect(info.watermark).toBe(w0);
    } finally {
      await source.close();
      fx.dispose();
    }
  });

  it('934c9ec2 AC-G21: moves on a new node, on a new edge alone, and on a new node with an edge', async () => {
    const fx = await buildFixture({});
    const source = sourceFor(fx);
    try {
      const seen = new Set<string | null>([await source.watermark(signal())]);
      await fx.withWriter(async (a) => {
        await a.executeRun(`INSERT INTO node (uid, kind, name, content, t_created) VALUES ('w-a', 'doc', 'wa', 'x', ?)`, [NOW]);
      });
      seen.add(await source.watermark(signal()));
      await fx.withWriter(async (a) => {
        const rows = (await a.executeAll<{ rowid: number; uid: string }>("SELECT rowid, uid FROM node WHERE uid IN ('w-a', 'n001')")).rows;
        const w = rows.find((r) => r.uid === 'w-a')?.rowid ?? 0;
        const n = rows.find((r) => r.uid === 'n001')?.rowid ?? 0;
        await a.executeRun(`INSERT INTO edge (src, dst, rel, t_created) VALUES (?, ?, 'LINKS', ?)`, [w, n, NOW]);
      });
      seen.add(await source.watermark(signal()));
      await fx.mutate();
      seen.add(await source.watermark(signal()));
      expect(seen.size).toBe(4);
      expect([...seen].every((w) => typeof w === 'string' && /^n\d+\.e\d+$/.test(w))).toBe(true);
    } finally {
      await source.close();
      fx.dispose();
    }
  });

  it('934c9ec2 AC-G21: the memoized counts are dropped when the watermark moves (schema() sees the new node)', async () => {
    const fx = await buildFixture({});
    const source = sourceFor(fx);
    try {
      expect((await source.schema(signal())).nodeCount).toBe(200);
      await fx.mutate();
      const after = await source.schema(signal());
      expect(after.nodeCount).toBe(201);
      expect(after.edgeCount).toBe(529);
      expect((await source.overview({ limit: 50, signal: signal() })).watermark).toBe(await source.watermark(signal()));
    } finally {
      await source.close();
      fx.dispose();
    }
  });

  it('934c9ec2 AC-G21: the probe is two rightmost-btree reads: its plan never SCANs node or edge', async () => {
    const fx = await buildFixture({});
    const recorder = new SqlRecorder();
    const source = sourceFor(fx, recorder);
    try {
      await source.watermark(signal());
      const probe = recorder.queries.find((q) => /MAX\(rowid\)/.test(q.sql));
      expect(probe).toBeDefined();
      const plan = await fx.withWriter(async (a) => (await a.executeAll<{ detail: string }>(`EXPLAIN QUERY PLAN ${probe?.sql ?? ''}`)).rows.map((r) => r.detail).join(' | '));
      expect(plan).not.toMatch(/SCAN (node|edge)/);
      expect(plan).toMatch(/SEARCH node/);
      expect(plan).toMatch(/SEARCH edge/);
    } finally {
      await source.close();
      fx.dispose();
    }
  });

  it('934c9ec2 AC-G21: DOCUMENTED LIMIT - an in-place invalidate does not move the watermark; per-operation reads still see it, memoized counts lag until the next insert or idle release', async () => {
    const fx = await buildFixture({});
    const source = sourceFor(fx);
    try {
      const w0 = await source.watermark(signal());
      expect((await source.schema(signal())).nodeCount).toBe(200);
      await fx.withWriter(async (a) => {
        await a.executeRun("UPDATE node SET t_invalid = ? WHERE uid = 'n005'", [NOW]);
      });
      expect(await source.watermark(signal())).toBe(w0); // the limit: no index-backed marker covers t_invalid
      await expect(source.node('n005', signal())).rejects.toMatchObject({ code: 'E_NOT_FOUND' }); // per-operation reads are fresh
      expect((await source.listNodes({ limit: 500, signal: signal() })).nodes.some((n) => n.id === 'n005')).toBe(false);
      expect((await source.schema(signal())).nodeCount).toBe(200); // memoized aggregate lags (documented)
      await source.close(); // idle release drops the memo
      expect((await source.schema(signal())).nodeCount).toBe(199);
    } finally {
      await source.close();
      fx.dispose();
    }
  });
});
