/**
 * cluster-pass-ledger.64250247.spec.ts — K2 (backlog 64250247, plan ee6640de).
 *
 * Failure mode: a full pass calibrates tau and then forgets it. With no
 * calibration context the incremental path resolves the floor constant (0.87),
 * so the partition and the joins that extend it run at different taus, and
 * nothing a second process (or the K6 scheduler) can read says what the last
 * full pass did. Fix: the full pass persists `cluster.last_full_pass` in
 * `sox_store_meta`; `incrementalJoin` admits at max(ledger tau, floor).
 *
 * Tier: S. Real sqlite files via openDb (deterministic feature-hash embeddings
 * from vitest.setup.ts), no process spawn or network, nothing mocked. The
 * "second process" is a FRESH adapter on the same file after the first closed
 * (the restart the ledger must survive); an OS-level second process is not
 * spawned. Owner rulings: singletons stay suppressed; the first-minted uid is
 * stable; tau never goes below the 0.87 floor; typed config only (ADR-0013).
 *
 * Red runs (recorded 2026-10-21, worktree k-k2). Each fault was seeded in
 * cluster.ts, the spec run, and the file restored byte-identical (cmp):
 *   Command: npx nx test memory-core -- libs/memory-core/src/cluster-pass-ledger.64250247.spec.ts
 *   - Fault 1, incrementalJoin keeps the constant instead of the ledger tau
 *     (the pre-fix behaviour). Exit 1, 3 failed / 7 passed: AC-L.2 test 3
 *     `expected 0.87 to be 0.99`; AC-L.2 test 4 `expected 0.87 to be 0.999`;
 *     AC-L.3 `expected 0.87 to be 0.99`.
 *   - Fault 2, the ledger is never written (the pre-fix behaviour). Exit 1,
 *     7 failed: AC-L.1 `expected null not to be null`, `expected undefined to be
 *     0.99`; AC-L.2, AC-L.3 and all three AC-L.4 tests on the missing row.
 *   - Fault 3, a degraded/failed attempt nulls the last good tau. Exit 1,
 *     3 failed (all AC-L.4): `expected null to be 0.95`.
 *   The floor-clamp, no-ledger and singleton tests stay green by design (they
 *   pin pre-existing behaviour the fix must not break). Surviving mutant: the
 *   `attempt.outcome === 'ok'` gate in recordClusterPassLedger is redundant with
 *   callers only passing `good` on ok (equivalent mutant, defence in depth).
 *
 * Light risk map:
 *  - ledger row after a full pass .............. AC-L.1 tests 1, 2
 *  - incremental uses ledger tau, floor-clamped . AC-L.2 tests 3, 4, 5, 6 (corrupt row)
 *  - survives restart, second reader ............ AC-L.3 test 6
 *  - degraded/failed keep last good tau ......... AC-L.4 tests 7, 8, 9
 *  - singletons stay suppressed ................. test 10
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { AdapterTransaction, StoreAdapter } from '@adhd/sox-store-adapter';
import { openDb } from './db.js';
import { memoryWrite } from './write.js';
import { runBatchEnrich } from './enrich-batch.js';
import {
  clusterStore,
  readClusterPassLedger,
  CLUSTER_LAST_FULL_PASS_KEY,
  CLUSTER_THRESHOLD_FLOOR,
} from './cluster.js';
import { _resetClusterMetricsForTest } from './cluster-metrics.js';

let priorAdapterEnv: string | undefined;
beforeEach(() => {
  priorAdapterEnv = process.env['STORE_ADAPTER'];
  process.env['STORE_ADAPTER'] = 'sqlite';
  _resetClusterMetricsForTest();
});
afterEach(() => {
  if (priorAdapterEnv === undefined) delete process.env['STORE_ADAPTER'];
  else process.env['STORE_ADAPTER'] = priorAdapterEnv;
});

const STORE_KEY = '64250247-store';
const alpha = (w: string): string =>
  `Alpha widget factory pipeline module orchestration handoff review notes ${w}.`;
const SEED = ['one', 'two', 'three'].map(alpha);
const DISTRACTORS = [
  'Zephyr quokka bagpipe lighthouse tundra marmalade unrelated topic entirely apples.',
  'Xylophone crimson velvet asteroid marmot glacier ukulele unrelated content bananas.',
  'Trombone violet asteroid canyon marimba penguin unrelated subject matter cherries.',
  'Yonder crimson bramble otter waffle iguana completely different subject dates.',
];

async function writeAll(adapter: StoreAdapter, contents: string[]): Promise<void> {
  for (const content of contents) {
    const r = await memoryWrite(adapter, { content, project_path: '/test/64250247' });
    if ('code' in r) throw new Error(`memoryWrite failed: ${JSON.stringify(r)}`);
  }
}

async function seedStore(adapter: StoreAdapter): Promise<void> {
  await writeAll(adapter, SEED);
  await writeAll(adapter, DISTRACTORS);
}

async function withDir(fn: (dbPath: string) => Promise<void>): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mem-64250247-'));
  try {
    await fn(path.join(dir, 't.db'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function withStore(fn: (adapter: StoreAdapter) => Promise<void>): Promise<void> {
  await withDir(async (dbPath) => {
    const adapter = await openDb(dbPath);
    try {
      await fn(adapter);
    } finally {
      await adapter.close();
    }
  });
}

async function putLedgerRaw(adapter: StoreAdapter, value: unknown): Promise<void> {
  await adapter.executeRun(
    `INSERT INTO sox_store_meta (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    [CLUSTER_LAST_FULL_PASS_KEY, JSON.stringify(value)],
  );
}

const goodLedger = (tau: number): Record<string, unknown> => ({
  at: '2026-10-21T00:00:00.000Z',
  duration_ms: 5,
  outcome: 'ok',
  detail: null,
  n: 7,
  tau,
  calibration_reason: 'target-degree',
  largest_ratio: 0.2,
  last_good_at: '2026-10-21T00:00:00.000Z',
});

describe('64250247 K2 cluster-pass-ledger: persist cluster.last_full_pass and read it on the incremental path', () => {
  it('64250247 AC-L.1: after a calibrated full pass the ledger row exists with tau equal to result.effective_threshold', async () => {
    await withStore(async (adapter) => {
      await seedStore(adapter);
      const full = await runBatchEnrich(adapter, { incrementalCluster: false, storeKey: STORE_KEY });
      expect(full.cluster_effective_threshold).toBeDefined();

      const row = await adapter.executeGet<{ value: string }>(
        `SELECT value FROM sox_store_meta WHERE key = ?`,
        [CLUSTER_LAST_FULL_PASS_KEY],
      );
      expect(row).not.toBeNull();
      const ledger = await readClusterPassLedger(adapter);
      expect(ledger).not.toBeNull();
      expect(ledger?.outcome).toBe('ok');
      expect(ledger?.tau).toBe(full.cluster_effective_threshold);
      expect(ledger?.n).toBe(SEED.length + DISTRACTORS.length);
      expect(ledger?.calibration_reason).toBe('floor');
      expect(ledger?.largest_ratio).toBeGreaterThan(0);
      expect(ledger?.largest_ratio).toBeLessThanOrEqual(0.5);
      expect(ledger?.duration_ms).toBeGreaterThanOrEqual(0);
      expect(Date.parse(ledger!.at)).not.toBeNaN();
      expect(ledger?.last_good_at).toBe(ledger?.at);
    });
  });

  it('64250247 AC-L.1: the ledger tau tracks a raised effective_threshold (explicit tau 0.99), not the floor', async () => {
    await withStore(async (adapter) => {
      await seedStore(adapter);
      const r = await clusterStore(adapter, { threshold: 0.99, storeKey: STORE_KEY });
      expect(r.full_pass).toBe(true);
      expect(r.effective_threshold).toBe(0.99);
      const ledger = await readClusterPassLedger(adapter);
      expect(ledger?.tau).toBe(r.effective_threshold);
      expect(ledger?.calibration_reason).toBe('explicit');
    });
  });

  it('64250247 AC-L.2: the next incremental pass reports threshold == ledger tau (not 0.87)', async () => {
    await withStore(async (adapter) => {
      await seedStore(adapter);
      // A real community first (explicit floor), then a re-partition at an
      // explicit 0.99: no pair clears 0.99, so nothing is rewritten and the seed
      // community stays a live join target while the ledger holds tau 0.99.
      await clusterStore(adapter, { threshold: CLUSTER_THRESHOLD_FLOOR, storeKey: STORE_KEY });
      await clusterStore(adapter, { threshold: 0.99, storeKey: STORE_KEY });
      const ledger = await readClusterPassLedger(adapter);
      expect(ledger?.tau).toBe(0.99);

      await writeAll(adapter, [alpha('four')]);
      const inc = await runBatchEnrich(adapter, { incrementalCluster: true, storeKey: STORE_KEY });
      expect(inc.cluster_admission).toBeDefined();
      expect(inc.cluster_admission?.threshold).toBe(ledger?.tau);
      expect(inc.cluster_admission?.threshold).not.toBe(CLUSTER_THRESHOLD_FLOOR);
      expect(inc.cluster_admission?.community_targets).toBeGreaterThan(0);
    });
  });

  it('64250247 AC-L.2: a candidate below the ledger tau is rejected where the 0.87 floor would have joined it', async () => {
    await withStore(async (adapter) => {
      await seedStore(adapter);
      await runBatchEnrich(adapter, { incrementalCluster: false, storeKey: STORE_KEY });
      // A tau no near-duplicate sentence can reach: the ledger must make the
      // incremental path strict. (Hand-written row: the only way to pin an
      // exact tau without a corpus large enough to calibrate above the floor.)
      await putLedgerRaw(adapter, goodLedger(0.999));
      await writeAll(adapter, [alpha('four')]);
      const strict = await runBatchEnrich(adapter, { incrementalCluster: true, storeKey: STORE_KEY });
      expect(strict.cluster_admission?.threshold).toBe(0.999);
      expect(strict.incremental_joined).toBe(0);
      expect(strict.cluster_admission?.rejected_below_threshold).toBeGreaterThanOrEqual(1);

      // Same candidate, ledger back at the floor: it joins.
      await putLedgerRaw(adapter, goodLedger(CLUSTER_THRESHOLD_FLOOR));
      const loose = await runBatchEnrich(adapter, { incrementalCluster: true, storeKey: STORE_KEY });
      expect(loose.cluster_admission?.threshold).toBe(CLUSTER_THRESHOLD_FLOOR);
      expect(loose.incremental_joined).toBe(1);
    });
  });

  it('64250247 AC-L.2: a ledger tau below the floor is clamped to 0.87; no ledger at all also yields 0.87', async () => {
    await withStore(async (adapter) => {
      await seedStore(adapter);
      await runBatchEnrich(adapter, { incrementalCluster: false, storeKey: STORE_KEY });
      await putLedgerRaw(adapter, goodLedger(0.5));
      await writeAll(adapter, [alpha('four')]);
      const clamped = await runBatchEnrich(adapter, { incrementalCluster: true, storeKey: STORE_KEY });
      expect(clamped.cluster_admission?.threshold).toBe(CLUSTER_THRESHOLD_FLOOR);

      await adapter.executeRun(`DELETE FROM sox_store_meta WHERE key = ?`, [CLUSTER_LAST_FULL_PASS_KEY]);
      await writeAll(adapter, [alpha('five')]);
      const none = await runBatchEnrich(adapter, { incrementalCluster: true, storeKey: STORE_KEY });
      expect(none.cluster_admission?.threshold).toBe(CLUSTER_THRESHOLD_FLOOR);
    });
  });

  it('64250247 AC-L.2: a corrupt ledger row is ignored (traced) and the incremental path falls back to the floor', async () => {
    await withStore(async (adapter) => {
      await seedStore(adapter);
      await runBatchEnrich(adapter, { incrementalCluster: false, storeKey: STORE_KEY });
      await adapter.executeRun(`UPDATE sox_store_meta SET value = ? WHERE key = ?`, [
        '{not json',
        CLUSTER_LAST_FULL_PASS_KEY,
      ]);
      expect(await readClusterPassLedger(adapter)).toBeNull();
      await writeAll(adapter, [alpha('four')]);
      const inc = await runBatchEnrich(adapter, { incrementalCluster: true, storeKey: STORE_KEY });
      expect(inc.cluster_admission?.threshold).toBe(CLUSTER_THRESHOLD_FLOOR);
      expect(inc.incremental_joined).toBe(1);
    });
  });

  it('64250247 AC-L.3: the ledger survives a restart and a fresh adapter sees it and the incremental path uses it', async () => {
    await withDir(async (dbPath) => {
      let written: Awaited<ReturnType<typeof readClusterPassLedger>> = null;
      const first = await openDb(dbPath);
      try {
        await seedStore(first);
        await clusterStore(first, { threshold: 0.99, storeKey: STORE_KEY });
        written = await readClusterPassLedger(first);
        expect(written?.tau).toBe(0.99);
      } finally {
        await first.close();
      }

      const second = await openDb(dbPath);
      try {
        const seen = await readClusterPassLedger(second);
        expect(seen).toEqual(written);
        await writeAll(second, [alpha('four')]);
        const inc = await clusterStore(second, { incrementalOnly: true, storeKey: STORE_KEY });
        expect(inc.admission?.threshold).toBe(0.99);
      } finally {
        await second.close();
      }
    });
  });

  it('64250247 AC-L.4: a budget-degraded full pass records outcome degraded and keeps the last good tau', async () => {
    await withStore(async (adapter) => {
      await seedStore(adapter);
      await clusterStore(adapter, { threshold: 0.95, storeKey: STORE_KEY });
      const good = await readClusterPassLedger(adapter);
      expect(good?.tau).toBe(0.95);

      // budgetMs < 0 makes the pre-run budget check fire: nothing is written,
      // the pass reports degraded 'budget'.
      const r = await clusterStore(adapter, { budgetMs: -1, storeKey: STORE_KEY });
      expect(r.degraded?.reason).toBe('budget');
      const after = await readClusterPassLedger(adapter);
      expect(after?.outcome).toBe('degraded');
      expect(after?.detail).toBe('budget');
      expect(after?.tau).toBe(good?.tau);
      expect(after?.n).toBe(good?.n);
      expect(after?.last_good_at).toBe(good?.last_good_at);
    });
  });

  it('64250247 AC-L.4: a nodeCap-refused full pass records outcome degraded and keeps the last good tau', async () => {
    await withStore(async (adapter) => {
      await seedStore(adapter);
      await clusterStore(adapter, { threshold: 0.95, storeKey: STORE_KEY });
      const good = await readClusterPassLedger(adapter);

      const r = await clusterStore(adapter, { nodeCap: 1, storeKey: STORE_KEY });
      expect(r.degraded?.reason).toBe('nodeCap');
      const after = await readClusterPassLedger(adapter);
      expect(after?.outcome).toBe('degraded');
      expect(after?.detail).toBe('nodeCap');
      expect(after?.tau).toBe(good?.tau);
      expect(after?.last_good_at).toBe(good?.last_good_at);
    });
  });

  it('64250247 AC-L.4: a failed full pass records outcome failed with the error, keeps the last good tau, and rethrows', async () => {
    await withStore(async (adapter) => {
      await seedStore(adapter);
      await clusterStore(adapter, { threshold: 0.95, storeKey: STORE_KEY });
      const good = await readClusterPassLedger(adapter);

      // The materialize transaction is the first transaction a clustering pass
      // opens; fail exactly that one (the ledger write that follows must work).
      let armed = true;
      const faulty = new Proxy(adapter, {
        get(target, prop) {
          if (prop === 'transaction') {
            return (fn: (tx: AdapterTransaction) => unknown, opts?: unknown) => {
              if (armed) {
                armed = false;
                return Promise.reject(new Error('injected: materialize failed'));
              }
              return (target.transaction as (f: (t: AdapterTransaction) => unknown, o?: unknown) => Promise<unknown>)
                .call(target, fn, opts);
            };
          }
          const v = Reflect.get(target, prop, target) as unknown;
          return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
        },
      });

      await expect(clusterStore(faulty, { threshold: CLUSTER_THRESHOLD_FLOOR, storeKey: STORE_KEY })).rejects.toThrow(
        'injected: materialize failed',
      );
      const after = await readClusterPassLedger(adapter);
      expect(after?.outcome).toBe('failed');
      expect(after?.detail).toBe('injected: materialize failed');
      expect(after?.tau).toBe(good?.tau);
      expect(after?.tau).toBe(0.95);
    });
  });

  it('64250247 K0 singleton ruling: a full pass that records the ledger still suppresses singletons', async () => {
    await withStore(async (adapter) => {
      await seedStore(adapter);
      await runBatchEnrich(adapter, { incrementalCluster: false, storeKey: STORE_KEY });
      const orphans = await adapter.executeGet<{ cnt: number }>(
        `SELECT COUNT(*) AS cnt FROM node c
          WHERE c.kind = 'community' AND c.t_invalid IS NULL
            AND (SELECT COUNT(*) FROM edge e
                  WHERE e.dst = c.rowid AND e.rel = 'MEMBER_OF' AND e.t_invalid IS NULL) < 2`,
      );
      expect(orphans?.cnt ?? 0).toBe(0);
    });
  });
});
