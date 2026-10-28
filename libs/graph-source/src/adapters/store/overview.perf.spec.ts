/**
 * Failure mode guarded: a cold community overview that is O(all edges) per request or per page (a full-table scan per
 * community, an N+1 per meta-node) and so blows the budget on a realistic store; and an aggregation that is fast but
 * wrong (weights that do not equal the number of underlying edges).
 * Tier: S (real sqlite file with 12,000 members in 3,000 communities and 36,000 relation edges, written with raw
 *   executeMany on a writable adapter, then read through the soft-readonly path of the source).
 * Gap statement: P/H/X - sqlite on a loaded dev host, not Turso, not the real memory store (OD-1). The 1500 ms budget
 *   is the AC bound; the measured time is printed, and the statement count is asserted as the machine-independent
 *   guard (a regression to per-community queries multiplies statements, not just milliseconds).
 * Cites: item 934c9ec2, AC-G18 (cold overview({limit:200}) over 12k nodes / 3k communities < 1500 ms, <= 200
 *   meta-nodes, aggregated weights equal a brute-force recount).
 * Red run (seeded fault, reverted after the run; unfaulted tree exit 0): communities.ts pageAggregates `weight += 1` -> `+= 2`:
 *   `npx nx test graph-source --args="--reporter=default overview.perf.spec"` exit 1, "Tests  1 failed (1)":
 *     AssertionError: expected { weight: 22, rel: 'LINKS' } to deeply equal { weight: 11, rel: 'LINKS' }
 *
 * Light risk map:
 *   AC-G18 -> cold-path time; statement count growth with the number of communities; weight arithmetic; the 200 cap.
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqlRecorder, SqliteAdapterImpl, createGraphBackend, recordingOpener, signal } from './fixture-store';
import { createStoreGraphSource } from './store-graph-source';

const MEMBERS = 12_000;
const COMMUNITIES = 3_000;
const RELS = ['LINKS', 'MENTIONS', 'OWNS'] as const;
const NOW = '2026-01-01T00:00:00.000Z';
const BUDGET_MS = 1500;

/** Deterministic LCG so the recount and the database see the same graph. */
function lcg(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

interface Built {
  dir: string;
  dbPath: string;
  /** member index -> community index */
  community: number[];
  edges: Array<{ src: number; rel: string; dst: number }>;
}

async function build(): Promise<Built> {
  const dir = mkdtempSync(join(tmpdir(), 'graph-source-perf-'));
  const dbPath = join(dir, 'store.db');
  const rand = lcg(934);
  const community = Array.from({ length: MEMBERS }, (_, i) => i % COMMUNITIES);
  const edges: Built['edges'] = [];
  for (let i = 0; i < MEMBERS; i += 1) {
    for (let k = 0; k < 3; k += 1) {
      // 70% of edges stay near the member's own community neighbourhood so aggregated weights exceed 1.
      const dst = rand() < 0.7 ? (i + 1 + Math.floor(rand() * 40) * COMMUNITIES) % MEMBERS : Math.floor(rand() * MEMBERS);
      if (dst !== i) edges.push({ src: i, rel: RELS[k % RELS.length] as string, dst });
    }
  }
  const writer = new SqliteAdapterImpl(dbPath);
  try {
    await createGraphBackend(writer, { typePolicy: { validateKind() {}, validateRel() {} } }).applySchema();
    const batch = async (rows: Array<{ sql: string; args: unknown[] }>): Promise<void> => {
      for (let i = 0; i < rows.length; i += 2000) await writer.executeMany(rows.slice(i, i + 2000));
    };
    const ins = `INSERT INTO node (uid, kind, name, content, importance, t_created) VALUES (?, ?, ?, ?, ?, ?)`;
    await batch([
      ...Array.from({ length: MEMBERS }, (_, i) => ({ sql: ins, args: [`m${i}`, 'doc', `member ${i}`, `body ${i}`, (i % 100) / 100, NOW] })),
      ...Array.from({ length: COMMUNITIES }, (_, c) => ({ sql: ins, args: [`community:${c}`, 'community', `Community ${c}`, '', 0.5, NOW] })),
    ]);
    // rowid of m<i> is i+1, of community:<c> is MEMBERS+c+1 (inserted in that order into an empty table).
    const edgeSql = `INSERT INTO edge (src, dst, rel, t_created) VALUES (?, ?, ?, ?)`;
    await batch([
      ...edges.map((e) => ({ sql: edgeSql, args: [e.src + 1, e.dst + 1, e.rel, NOW] })),
      ...community.map((c, i) => ({ sql: edgeSql, args: [i + 1, MEMBERS + c + 1, 'MEMBER_OF', NOW] })),
    ]);
  } finally {
    await writer.close();
  }
  return { dir, dbPath, community, edges };
}

/** Brute force: one aggregate per ordered pair of distinct communities; weight = every underlying edge, rel = the most frequent (ties: rel asc). */
function recount(b: Built): Map<string, { weight: number; rel: string }> {
  const buckets = new Map<string, Map<string, number>>();
  for (const e of b.edges) {
    const [a, c] = [b.community[e.src] as number, b.community[e.dst] as number];
    if (a === c) continue;
    const key = `community:${a}|community:${c}`;
    const rels = buckets.get(key) ?? new Map<string, number>();
    rels.set(e.rel, (rels.get(e.rel) ?? 0) + 1);
    buckets.set(key, rels);
  }
  const out = new Map<string, { weight: number; rel: string }>();
  for (const [key, rels] of buckets) {
    const ordered = [...rels].sort(([x], [y]) => (x < y ? -1 : 1));
    let best = ordered[0] as [string, number];
    for (const entry of ordered) if (entry[1] > best[1]) best = entry;
    out.set(key, { weight: [...rels.values()].reduce((n, v) => n + v, 0), rel: best[0] });
  }
  return out;
}

describe('934c9ec2 AC-G18: cold overview on 12k nodes / 3k communities', () => {
  it('returns <= 200 meta-nodes in under 1500 ms, with statement count independent of community count, and weights equal to a brute-force recount', async () => {
    const built = await build();
    const recorder = new SqlRecorder();
    const source = createStoreGraphSource({
      id: 'perf',
      label: 'Perf store',
      dbPath: built.dbPath,
      engine: 'sqlite',
      idleReleaseMs: 60_000,
      queryTimeoutMs: 30_000,
      opener: recordingOpener(recorder),
    });
    try {
      const started = performance.now();
      const window = await source.overview({ limit: 200, signal: signal() });
      const elapsed = performance.now() - started;
      console.info(`AC-G18 cold overview: ${elapsed.toFixed(0)} ms, ${recorder.statementCount} statements, ${window.nodes.length} meta-nodes, ${window.edges.length} aggregated edges`);
      expect(window.nodes.length).toBeLessThanOrEqual(200);
      expect(window.nodes.length).toBe(200);
      expect(window.nodes.every((n) => n.kind === 'community')).toBe(true);
      expect(window.next).toBeDefined(); // 3,000 communities do not fit in one page
      expect(elapsed).toBeLessThan(BUDGET_MS);
      expect(recorder.statementCount).toBeLessThan(80); // bounded by the 200-node page (500-bind chunks), not by the 3,000 communities
      expect(recorder.writes()).toEqual([]);

      const truth = recount(built);
      const ids = new Set(window.nodes.map((n) => n.id));
      const aggregates = window.edges.filter((e) => e.id.startsWith('agg|'));
      expect(aggregates.length).toBeGreaterThan(0);
      let multi = 0;
      for (const e of aggregates) {
        const want = truth.get(`${e.source}|${e.target}`);
        expect(ids.has(e.source) && ids.has(e.target)).toBe(true);
        expect({ weight: e.weight, rel: e.rel }).toEqual(want);
        if ((e.weight ?? 0) > 1) multi += 1;
      }
      expect(multi).toBeGreaterThan(0); // the data really aggregates, so the weight assertion has teeth
      // Completeness: every ordered pair of returned communities that has an underlying edge appears exactly once.
      const expected = [...truth.keys()].filter((k) => k.split('|').every((c) => ids.has(c)));
      expect(aggregates.map((e) => `${e.source}|${e.target}`).sort()).toEqual(expected.sort());
      // Member counts equal the construction (4 members per community).
      expect(window.nodes.every((n) => n.meta?.memberCount === 4)).toBe(true);
    } finally {
      await source.close();
      rmSync(built.dir, { recursive: true, force: true });
    }
  }, 120_000);
});
