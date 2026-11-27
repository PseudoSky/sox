/**
 * autolink-incremental.63bf8aec.spec.ts — regression for backlog item 63bf8aec.
 *
 * THE BUG: `buildAutoLinks` (enrich Step 5) walked every (i, j) pair of
 * entity-bearing episodes in JS and issued one `INSERT … WHERE NOT EXISTS`
 * per qualifying pair, on EVERY pass — including passes where every edge
 * already existed and nothing could be inserted. Profiled on the production
 * store copy (12.4k live episodes): Step 5 = ~105 s of a ~110 s pass,
 * Step 4 = ~3 s. That per-pass cost is the ~67 s / ~100 % CPU child the
 * backend forked every tick (and still forks on the hourly forced pass).
 *
 * THE FIX: an inverted entity → episodes index replaces the quadratic pair
 * walk, and the live RELATES_TO set is read once so an already-linked pair
 * never costs a statement. The produced edge set must be byte-identical to
 * the original algorithm — that is pinned here against a verbatim copy of
 * the original (the oracle), over randomized and cap-saturating fixtures.
 *
 * Tests:
 *   1. oracle equivalence (random sparse corpus, with and without pre-existing edges)
 *   2. oracle equivalence (cap-saturating dense corpus — exercises the 10-edge cap order)
 *   3. RED→GREEN 63bf8aec: a re-pass over an already-linked store issues ZERO edge INSERTs
 *   4. idempotence: second pass inserts nothing and leaves the edge set unchanged
 */
import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { StoreAdapter } from '@adhd/sox-store-adapter';

import { openDb } from './db.js';
import { buildAutoLinks } from './autolink.js';

// ── verbatim copy of the pre-63bf8aec algorithm (the oracle) ────────────────
async function oracleAutoLinks(adapter: StoreAdapter, stoplistThreshold = 0.3, chunk = 500): Promise<number> {
  const now = new Date().toISOString();
  let edgesInserted = 0;
  const total = (await adapter.executeGet<{ cnt: number }>(
    `SELECT COUNT(*) AS cnt FROM node WHERE kind = 'episode' AND t_invalid IS NULL`,
  ))?.cnt ?? 0;
  if (total < 2) return 0;
  const freq = await adapter.executeAll<{ entity_uid: string; ep_count: number }>(
    `SELECT n_ent.uid AS entity_uid, COUNT(DISTINCT n_ep.rowid) AS ep_count
     FROM node n_ent
     JOIN edge e ON e.dst = n_ent.rowid AND e.rel = 'MENTIONS' AND e.t_expired IS NULL
     JOIN node n_ep ON n_ep.rowid = e.src AND n_ep.kind = 'episode' AND n_ep.t_invalid IS NULL
     WHERE n_ent.kind = 'entity' AND n_ent.t_invalid IS NULL
     GROUP BY n_ent.uid`,
  );
  const stop = new Set<string>();
  for (const r of freq.rows) if (r.ep_count / total > stoplistThreshold) stop.add(r.entity_uid);
  const m = await adapter.executeAll<{ episode_rowid: number; entity_rowid: number; entity_uid: string }>(
    `SELECT n_ep.rowid AS episode_rowid, n_ent.rowid AS entity_rowid, n_ent.uid AS entity_uid
     FROM edge e
     JOIN node n_ep ON n_ep.rowid = e.src AND n_ep.kind = 'episode' AND n_ep.t_invalid IS NULL
     JOIN node n_ent ON n_ent.rowid = e.dst AND n_ent.kind = 'entity' AND n_ent.t_invalid IS NULL
     WHERE e.rel = 'MENTIONS' AND e.t_expired IS NULL
     ORDER BY n_ep.rowid, n_ent.rowid`,
  );
  const eps = new Map<number, number[]>();
  for (const r of m.rows) {
    if (stop.has(r.entity_uid)) continue;
    if (!eps.has(r.episode_rowid)) eps.set(r.episode_rowid, []);
    eps.get(r.episode_rowid)!.push(r.entity_rowid);
  }
  const sorted = Array.from(eps.entries()).sort(([a], [b]) => a - b);
  const cap = new Map<number, number>();
  for (let start = 0; start < sorted.length; start += chunk) {
    const end = Math.min(start + chunk, sorted.length);
    await adapter.transaction(async (tx) => {
      for (let i = start; i < end; i++) {
        const [ri, ei] = sorted[i]!;
        const si = new Set(ei);
        for (let j = i + 1; j < sorted.length; j++) {
          const [rj, ej] = sorted[j]!;
          if ((cap.get(ri) ?? 0) >= 10 && (cap.get(rj) ?? 0) >= 10) continue;
          let shared = 0;
          for (const e of ej) if (si.has(e)) shared++;
          if (shared < 2) continue;
          const w = shared / Math.max(ei.length, ej.length, 1);
          const res = await tx.executeRun(
            `INSERT INTO edge (src, dst, rel, origin, weight, t_created)
             SELECT ?, ?, 'RELATES_TO', 'inferred', ?, ?
             WHERE NOT EXISTS (SELECT 1 FROM edge WHERE src = ? AND dst = ? AND rel = 'RELATES_TO' AND t_expired IS NULL)`,
            [ri, rj, w, now, ri, rj],
          );
          if (res.rowsAffected > 0) {
            edgesInserted++;
            cap.set(ri, (cap.get(ri) ?? 0) + 1);
            cap.set(rj, (cap.get(rj) ?? 0) + 1);
          }
        }
      }
    });
  }
  return edgesInserted;
}

// ── deterministic fixture ───────────────────────────────────────────────────
function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface Shape { episodes: number; entities: number; perEp: [number, number]; preLinked: number; seed: number }

const dirs: string[] = [];
async function build(shape: Shape): Promise<StoreAdapter> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'autolink-63bf8aec-'));
  dirs.push(dir);
  const adapter = await openDb(path.join(dir, 'm.db'));
  const rand = rng(shape.seed);
  const now = new Date().toISOString();
  const epRowids: number[] = [];
  const entRowids: number[] = [];
  await adapter.transaction(async (tx) => {
    for (let i = 0; i < shape.episodes; i++) {
      const r = await tx.executeGet<{ rowid: number }>(
        `INSERT INTO node (uid, kind, content, t_created, t_valid) VALUES (?, 'episode', ?, ?, ?) RETURNING rowid`,
        [`ep${i}`, `episode ${i}`, now, now],
      );
      epRowids.push(r!.rowid);
    }
    for (let i = 0; i < shape.entities; i++) {
      const r = await tx.executeGet<{ rowid: number }>(
        `INSERT INTO node (uid, kind, name, t_created, t_valid) VALUES (?, 'entity', ?, ?, ?) RETURNING rowid`,
        [`ent${i}`, `Entity${i}`, now, now],
      );
      entRowids.push(r!.rowid);
    }
    for (const ep of epRowids) {
      const n = shape.perEp[0] + Math.floor(rand() * (shape.perEp[1] - shape.perEp[0] + 1));
      const picked = new Set<number>();
      while (picked.size < Math.min(n, entRowids.length)) picked.add(entRowids[Math.floor(rand() * entRowids.length)]!);
      for (const ent of picked) {
        await tx.executeRun(
          `INSERT INTO edge (src, dst, rel, origin, t_created) VALUES (?, ?, 'MENTIONS', 'user_asserted', ?)`,
          [ep, ent, now],
        );
      }
    }
    for (let k = 0; k < shape.preLinked; k++) {
      const a = epRowids[Math.floor(rand() * epRowids.length)]!;
      const b = epRowids[Math.floor(rand() * epRowids.length)]!;
      if (a >= b) continue;
      await tx.executeRun(
        `INSERT INTO edge (src, dst, rel, origin, weight, t_created)
         SELECT ?, ?, 'RELATES_TO', 'inferred', 0.5, ?
         WHERE NOT EXISTS (SELECT 1 FROM edge WHERE src = ? AND dst = ? AND rel = 'RELATES_TO')`,
        [a, b, now, a, b],
      );
    }
  });
  return adapter;
}

async function relatesTo(adapter: StoreAdapter): Promise<string[]> {
  const r = await adapter.executeAll<{ src: number; dst: number; weight: number }>(
    `SELECT src, dst, weight FROM edge WHERE rel = 'RELATES_TO' AND t_expired IS NULL ORDER BY src, dst`,
  );
  return r.rows.map((x) => `${x.src}>${x.dst}@${Number(x.weight).toFixed(6)}`);
}

afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe('63bf8aec: buildAutoLinks produces the same edge set as the original algorithm', () => {
  it.each([
    { name: 'sparse random', thr: 1.1, shape: { episodes: 120, entities: 60, perEp: [1, 5], preLinked: 0, seed: 11 } as Shape },
    { name: 'sparse random + pre-existing edges', thr: 1.1, shape: { episodes: 120, entities: 60, perEp: [1, 5], preLinked: 400, seed: 12 } as Shape },
    { name: 'cap-saturating dense', thr: 1.1, shape: { episodes: 60, entities: 6, perEp: [3, 4], preLinked: 0, seed: 13 } as Shape },
    { name: 'dense + pre-existing edges', thr: 1.1, shape: { episodes: 60, entities: 8, perEp: [3, 5], preLinked: 300, seed: 14 } as Shape },
    { name: 'stoplist ACTIVE (hub entities dropped)', thr: 0.3, shape: { episodes: 100, entities: 5, perEp: [2, 4], preLinked: 0, seed: 16 } as Shape },
    { name: 'stoplist ACTIVE + pre-existing edges', thr: 0.2, shape: { episodes: 100, entities: 12, perEp: [2, 6], preLinked: 100, seed: 17 } as Shape },
  ])('$name', async ({ shape, thr }) => {
    const a = await build(shape);
    const b = await build(shape);
    const expectedInserted = await oracleAutoLinks(a, thr);
    const got = await buildAutoLinks(b, thr);
    expect(got.edges_inserted).toBe(expectedInserted);
    expect(await relatesTo(b)).toEqual(await relatesTo(a));
    await a.close();
    await b.close();
  }, 60_000);
});

describe('63bf8aec: an already-linked store costs no edge INSERTs', () => {
  /** Wrap an adapter so every executeRun that touches `edge` is counted. */
  function counting(adapter: StoreAdapter): { adapter: StoreAdapter; inserts: () => number } {
    let n = 0;
    const isEdgeInsert = (sql: string): boolean => /INSERT INTO edge/i.test(sql);
    const wrapTx = <T extends { executeRun: (sql: string, p?: unknown[]) => Promise<unknown> }>(tx: T): T =>
      new Proxy(tx, {
        get(t, k, r) {
          if (k === 'executeRun') {
            return (sql: string, p?: unknown[]) => {
              if (isEdgeInsert(sql)) n++;
              return t.executeRun(sql, p);
            };
          }
          return Reflect.get(t, k, r);
        },
      });
    const proxied = new Proxy(adapter, {
      get(t, k, r) {
        if (k === 'transaction') {
          return (fn: (tx: never) => Promise<unknown>) => t.transaction((tx) => fn(wrapTx(tx) as never));
        }
        if (k === 'executeRun') {
          return (sql: string, p?: unknown[]) => {
            if (isEdgeInsert(sql)) n++;
            return t.executeRun(sql, p);
          };
        }
        const v = Reflect.get(t, k, r);
        return typeof v === 'function' ? v.bind(t) : v;
      },
    });
    return { adapter: proxied as StoreAdapter, inserts: () => n };
  }

  it('re-pass issues zero edge INSERTs and leaves the edge set unchanged', async () => {
    const adapter = await build({ episodes: 150, entities: 70, perEp: [2, 5], preLinked: 0, seed: 21 });
    const first = await buildAutoLinks(adapter, 1.1);
    expect(first.edges_inserted).toBeGreaterThan(0);
    const before = await relatesTo(adapter);

    const c = counting(adapter);
    const second = await buildAutoLinks(c.adapter, 1.1);

    expect(second.edges_inserted).toBe(0);
    expect(c.inserts()).toBe(0); // RED pre-fix: one INSERT … WHERE NOT EXISTS per qualifying pair
    expect(await relatesTo(adapter)).toEqual(before);
    await adapter.close();
  }, 60_000);
});
