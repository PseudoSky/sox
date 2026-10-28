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
 * from vitest.setup.ts), no network, nothing mocked. The "second process" is a
 * FRESH adapter on the same file after the first closed (the restart the ledger
 * must survive). Exactly one test spawns an OS process: the AC-L.3 (r2-H) test
 * forks the real enrich-process-host (up to 90 s budget, 120 s test timeout); it is
 * the intentional forked-child fidelity test and is the only spawn in this file.
 * Owner rulings: singletons stay suppressed; the first-minted uid is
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
 *   pin pre-existing behaviour the fix must not break). The former surviving
 *   mutant (an `attempt.outcome === 'ok'` gate redundant with callers) is gone:
 *   ClusterPassAttempt is a discriminated union, so `good` exists exactly on `ok`
 *   and a bad attempt cannot carry it (r2-H).
 *
 * Correction round r2 (worktree k-r2, red run recorded 2026-10-28 against the
 * unmodified cluster.ts, new tests only):
 *   Command: npx nx test memory-core -- libs/memory-core/src/cluster-pass-ledger.64250247.spec.ts
 *   Exit 1; 8 failed / 15 passed:
 *   - r2-A clamp: `expected 1.5 to be 0.99` and `expected 5 to be 0.99`.
 *   - r2-C failed gate: `expected 'ok' to be 'failed'` (a nodeCap-degraded tick that
 *     threw was not recorded; the success path used requestedFull, the catch did not).
 *   - r2-D: `expected { at... } to deeply equal` (nodeCap refusals restamped `at`)
 *     and `expected [ 'deferred' ] to deeply equal [ 'immediate' ]` (ledger write
 *     was a deferred transaction).
 *   - r2-E: `expected 2 to be 1` (partition and ledger were two transactions).
 *   - r2-F: `expected 0.87 to be 0.99` (a single SQLITE_BUSY dropped the ledger tau
 *     with no retry) and `expected 'warn' to be 'error'`.
 *   Green after the fix: exit 0, 23 passed. The tau>1 clamp changed the earlier
 *   tau-0.999 tests to the ceiling (0.99), the highest tau the incremental path
 *   can now be asked to admit at.
 *   Survivors / not covered: the "no such table" quiet path is exercised by an
 *   injected error, not by dropping the table (the watermark read in the same
 *   pass needs the table, so a store without it cannot reach the ledger read).
 *   A concurrent writer interleaving is pinned by the transaction MODE
 *   (immediate), not by racing two real connections.
 *   Kill/crash of a full-pass child is the parent's to record: see
 *   enrich-isolation-lost-child.64250247.spec.ts. The window between the `ok`
 *   ledger row and the partition is closed (same transaction) whenever the pass
 *   wrote clusters; a pass that found no cluster has no partition write to
 *   race, and writes the ledger on its own.
 *   AC-L.3 'real forked child' forks the real enrich-process-host once
 *   (tsx source path under vitest); the child's embeddings come from the vectors
 *   the test already stored, so the deterministic test provider is not needed there.
 *
 * Light risk map (by test title; positional numbers are not used):
 *  - ledger row after a full pass .............. AC-L.1 tests
 *  - incremental uses ledger tau, floor- and ceiling-clamped . AC-L.2 tests (incl. r2-A, corrupt row, r2-F read failures)
 *  - survives restart, second reader ............ AC-L.3 tests (fresh adapter; real forked child)
 *  - degraded/failed keep last good tau ......... AC-L.4 tests (incl. r2-C, r2-D)
 *  - one-transaction ok write, immediate mode .... r2-E, r2-D tests
 *  - singletons stay suppressed ................. K0 singleton test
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
  CLUSTER_THRESHOLD_CEILING,
} from './cluster.js';
import { _resetClusterMetricsForTest } from './cluster-metrics.js';
import { runEnrichIsolated } from './enrich-isolation.js';
import { _resetTelemetryForTest, _flushTelemetryForTest, currentLogFilePath } from './telemetry.js';

let priorAdapterEnv: string | undefined;
let priorLogDirEnv: string | undefined;
let logDir: string;
beforeEach(() => {
  priorAdapterEnv = process.env['STORE_ADAPTER'];
  priorLogDirEnv = process.env['SOX_MEMORY_LOG_DIR'];
  process.env['STORE_ADAPTER'] = 'sqlite';
  logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mem-64250247-log-'));
  process.env['SOX_MEMORY_LOG_DIR'] = logDir;
  _resetTelemetryForTest();
  _resetClusterMetricsForTest();
});
afterEach(() => {
  if (priorAdapterEnv === undefined) delete process.env['STORE_ADAPTER'];
  else process.env['STORE_ADAPTER'] = priorAdapterEnv;
  if (priorLogDirEnv === undefined) delete process.env['SOX_MEMORY_LOG_DIR'];
  else process.env['SOX_MEMORY_LOG_DIR'] = priorLogDirEnv;
  _resetTelemetryForTest();
  fs.rmSync(logDir, { recursive: true, force: true });
});

/** Every structured event memory-core logged so far, parsed. */
async function loggedEvents(): Promise<Array<Record<string, unknown>>> {
  await _flushTelemetryForTest();
  const file = currentLogFilePath();
  if (file === null || !fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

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


/**
 * Wrap an adapter so selected calls can be observed or failed. Everything else
 * is delegated (bound) to the real adapter, so the store under test is real.
 */
function instrument(
  adapter: StoreAdapter,
  hooks: {
    onTransaction?: (opts: unknown) => Error | null;
    onExecuteGet?: (sql: string, args: unknown[] | undefined) => Error | null;
  },
): StoreAdapter {
  return new Proxy(adapter, {
    get(target, prop) {
      if (prop === 'transaction') {
        return (fn: (tx: AdapterTransaction) => unknown, opts?: unknown) => {
          const fail = hooks.onTransaction?.(opts) ?? null;
          if (fail) return Promise.reject(fail);
          return (target.transaction as (f: (t: AdapterTransaction) => unknown, o?: unknown) => Promise<unknown>)
            .call(target, fn, opts);
        };
      }
      if (prop === 'executeGet') {
        return (sql: string, args?: unknown[]) => {
          const fail = hooks.onExecuteGet?.(sql, args) ?? null;
          if (fail) return Promise.reject(fail);
          return (target.executeGet as (s: string, a?: unknown[]) => Promise<unknown>).call(target, sql, args);
        };
      }
      const v = Reflect.get(target, prop, target) as unknown;
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
    },
  });
}

const isLedgerRead = (sql: string, args: unknown[] | undefined): boolean =>
  sql.includes('sox_store_meta') && sql.trimStart().startsWith('SELECT') && args?.[0] === CLUSTER_LAST_FULL_PASS_KEY;

const busyError = (): Error => Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' });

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
      expect(typeof ledger?.calibration_reason).toBe('string');
      expect(ledger?.calibration_reason).not.toBe('');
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
      await putLedgerRaw(adapter, goodLedger(CLUSTER_THRESHOLD_CEILING));
      await writeAll(adapter, [alpha('four')]);
      const strict = await runBatchEnrich(adapter, { incrementalCluster: true, storeKey: STORE_KEY });
      expect(strict.cluster_admission?.threshold).toBe(CLUSTER_THRESHOLD_CEILING);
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

  // ── r2 correction round ────────────────────────────────────────────────────

  it('64250247 AC-L.2 (r2-A): a hand-written ledger tau above 1 is clamped to the ceiling, never admitted as-is', async () => {
    await withStore(async (adapter) => {
      await seedStore(adapter);
      await runBatchEnrich(adapter, { incrementalCluster: false, storeKey: STORE_KEY });
      await putLedgerRaw(adapter, goodLedger(1.5));
      await writeAll(adapter, [alpha('four')]);
      const inc = await runBatchEnrich(adapter, { incrementalCluster: true, storeKey: STORE_KEY });
      expect(inc.cluster_admission?.threshold).toBe(CLUSTER_THRESHOLD_CEILING);
      expect(inc.cluster_admission?.threshold).toBeLessThanOrEqual(1);
    });
  });

  it('64250247 AC-L.2 (r2-A): an explicit full-pass threshold of 5 does not make the incremental join sticky-dead', async () => {
    await withStore(async (adapter) => {
      await seedStore(adapter);
      await clusterStore(adapter, { threshold: CLUSTER_THRESHOLD_FLOOR, storeKey: STORE_KEY });
      await clusterStore(adapter, { threshold: 5, storeKey: STORE_KEY });
      expect((await readClusterPassLedger(adapter))?.tau).toBe(5);
      await writeAll(adapter, [alpha('four')]);
      const inc = await clusterStore(adapter, { incrementalOnly: true, storeKey: STORE_KEY });
      expect(inc.admission?.threshold).toBe(CLUSTER_THRESHOLD_CEILING);
    });
  });

  it('64250247 AC-L.4 (r2-C): a nodeCap-degraded tick that throws records outcome failed (same gate as the success path) and keeps the last good tau', async () => {
    await withStore(async (adapter) => {
      await seedStore(adapter);
      await clusterStore(adapter, { threshold: CLUSTER_THRESHOLD_FLOOR, storeKey: STORE_KEY });
      await writeAll(adapter, [alpha('four')]);
      // The incremental join's write transaction is the first one this tick
      // opens; fail it. The ledger write that follows must work.
      let armed = true;
      const faulty = instrument(adapter, {
        onTransaction: () => {
          if (!armed) return null;
          armed = false;
          return new Error('injected: join failed');
        },
      });
      await expect(clusterStore(faulty, { nodeCap: 1, storeKey: STORE_KEY })).rejects.toThrow('injected: join failed');
      const after = await readClusterPassLedger(adapter);
      expect(after?.outcome).toBe('failed');
      expect(after?.detail).toBe('injected: join failed');
      expect(after?.tau).toBe(CLUSTER_THRESHOLD_FLOOR);
    });
  });

  it('64250247 AC-L.4 (r2-D): repeated nodeCap refusals leave `at` on the first refusal instead of becoming a latest-tick stamp', async () => {
    await withStore(async (adapter) => {
      await seedStore(adapter);
      await clusterStore(adapter, { threshold: 0.95, storeKey: STORE_KEY });
      await clusterStore(adapter, { nodeCap: 1, storeKey: STORE_KEY });
      const first = await readClusterPassLedger(adapter);
      expect(first?.outcome).toBe('degraded');
      expect(first?.detail).toBe('nodeCap');
      await new Promise((r) => setTimeout(r, 15));
      await clusterStore(adapter, { nodeCap: 1, storeKey: STORE_KEY });
      const second = await readClusterPassLedger(adapter);
      expect(second).toEqual(first);
    });
  });

  it('64250247 AC-L.4 (r2-D): a nodeCap refusal after a different outcome IS recorded, and a later good pass replaces it', async () => {
    await withStore(async (adapter) => {
      await seedStore(adapter);
      await clusterStore(adapter, { threshold: 0.95, storeKey: STORE_KEY });
      const good = await readClusterPassLedger(adapter);
      await clusterStore(adapter, { budgetMs: -1, storeKey: STORE_KEY });
      expect((await readClusterPassLedger(adapter))?.detail).toBe('budget');
      await clusterStore(adapter, { nodeCap: 1, storeKey: STORE_KEY });
      const refused = await readClusterPassLedger(adapter);
      expect(refused?.outcome).toBe('degraded');
      expect(refused?.detail).toBe('nodeCap');
      expect(refused?.tau).toBe(good?.tau);
      await clusterStore(adapter, { threshold: 0.96, storeKey: STORE_KEY });
      const healed = await readClusterPassLedger(adapter);
      expect(healed?.outcome).toBe('ok');
      expect(healed?.detail).toBeNull();
      expect(healed?.tau).toBe(0.96);
    });
  });

  it('64250247 AC-L.1 (r2-D): the ledger read-merge-write takes the write lock up front (BEGIN IMMEDIATE), so a concurrent writer cannot interleave', async () => {
    await withStore(async (adapter) => {
      await seedStore(adapter);
      await clusterStore(adapter, { threshold: 0.95, storeKey: STORE_KEY });
      const modes: unknown[] = [];
      const spy = instrument(adapter, {
        onTransaction: (opts) => {
          modes.push((opts as { mode?: string } | undefined)?.mode ?? 'deferred');
          return null;
        },
      });
      // Nothing new to join, so the ledger write is the only transaction opened.
      await clusterStore(spy, { nodeCap: 1, storeKey: STORE_KEY });
      expect(modes).toEqual(['immediate']);
    });
  });

  it('64250247 AC-L.1 (r2-E): a good full pass writes the partition and the ledger in ONE transaction (no crash window between them)', async () => {
    await withStore(async (adapter) => {
      await seedStore(adapter);
      let transactions = 0;
      const spy = instrument(adapter, {
        onTransaction: () => {
          transactions++;
          return null;
        },
      });
      const r = await clusterStore(spy, { threshold: CLUSTER_THRESHOLD_FLOOR, storeKey: STORE_KEY });
      expect(r.clusters.length).toBeGreaterThan(0);
      expect(transactions).toBe(1);
      const ledger = await readClusterPassLedger(adapter);
      expect(ledger?.outcome).toBe('ok');
      expect(ledger?.tau).toBe(r.effective_threshold);
    });
  });

  it('64250247 AC-L.1 (r2-E): when the ledger row cannot be written inside the pass transaction, the partition still commits and the failure is traced', async () => {
    await withStore(async (adapter) => {
      await seedStore(adapter);
      // A store whose ledger table is gone: the ledger statement fails, the
      // partition must not be lost with it.
      await adapter.executeRun(`DROP TABLE sox_store_meta`);
      const r = await clusterStore(adapter, { threshold: CLUSTER_THRESHOLD_FLOOR, storeKey: STORE_KEY });
      expect(r.clusters.length).toBeGreaterThan(0);
      const live = await adapter.executeGet<{ cnt: number }>(
        `SELECT COUNT(*) AS cnt FROM node WHERE kind = 'community' AND t_invalid IS NULL`,
      );
      expect(live?.cnt).toBe(r.clusters.length);
      const traced = (await loggedEvents()).filter((e) => e['event'] === 'cluster.ledger.write_failed');
      expect(traced.length).toBeGreaterThanOrEqual(1);
      expect(traced[0]?.['level']).toBe('error');
    });
  });

  it('64250247 AC-L.2 (r2-F): a transient SQLITE_BUSY on the ledger read is retried once and the ledger tau is still honoured', async () => {
    await withStore(async (adapter) => {
      await seedStore(adapter);
      await runBatchEnrich(adapter, { incrementalCluster: false, storeKey: STORE_KEY });
      await putLedgerRaw(adapter, goodLedger(CLUSTER_THRESHOLD_CEILING));
      await writeAll(adapter, [alpha('four')]);
      let busyLeft = 1;
      const flaky = instrument(adapter, {
        onExecuteGet: (sql, args) => {
          if (busyLeft > 0 && isLedgerRead(sql, args)) {
            busyLeft--;
            return busyError();
          }
          return null;
        },
      });
      const inc = await clusterStore(flaky, { incrementalOnly: true, storeKey: STORE_KEY });
      expect(busyLeft).toBe(0);
      expect(inc.admission?.threshold).toBe(CLUSTER_THRESHOLD_CEILING);
    });
  });

  it('64250247 AC-L.2 (r2-F): a persistent SQLITE_BUSY falls back to the default and is traced at ERROR with the fallback tau, never silently', async () => {
    await withStore(async (adapter) => {
      await seedStore(adapter);
      await runBatchEnrich(adapter, { incrementalCluster: false, storeKey: STORE_KEY });
      await writeAll(adapter, [alpha('four')]);
      const wedged = instrument(adapter, {
        onExecuteGet: (sql, args) => (isLedgerRead(sql, args) ? busyError() : null),
      });
      const inc = await clusterStore(wedged, { incrementalOnly: true, storeKey: STORE_KEY });
      expect(inc.admission?.threshold).toBe(CLUSTER_THRESHOLD_FLOOR);
      const traced = (await loggedEvents()).filter((e) => e['event'] === 'cluster.ledger.read_failed');
      expect(traced).toHaveLength(1);
      expect(traced[0]?.['level']).toBe('error');
      expect(traced[0]?.['fallback_tau']).toBe(CLUSTER_THRESHOLD_FLOOR);
      expect(String(traced[0]?.['error'])).toContain('database is locked');
    });
  });

  it('64250247 AC-L.2 (r2-F): a ledger read that fails with "no such table" falls back quietly (no error-level trace)', async () => {
    await withStore(async (adapter) => {
      await seedStore(adapter);
      await runBatchEnrich(adapter, { incrementalCluster: false, storeKey: STORE_KEY });
      await writeAll(adapter, [alpha('four')]);
      const noTable = instrument(adapter, {
        onExecuteGet: (sql, args) =>
          isLedgerRead(sql, args) ? new Error('no such table: sox_store_meta') : null,
      });
      const inc = await clusterStore(noTable, { incrementalOnly: true, storeKey: STORE_KEY });
      expect(inc.admission?.threshold).toBe(CLUSTER_THRESHOLD_FLOOR);
      const errors = (await loggedEvents()).filter(
        (e) => e['level'] === 'error' && String(e['event']).startsWith('cluster.ledger.'),
      );
      expect(errors).toEqual([]);
    });
  });

  it('64250247 AC-L.3 (r2-H): a ledger written by a REAL forked enrich child is read by the parent and drives its incremental join', async () => {
    await withDir(async (dbPath) => {
      const parent = await openDb(dbPath);
      try {
        await seedStore(parent);
        const out = await runEnrichIsolated(dbPath, { incrementalCluster: false, storeKey: STORE_KEY }, 90_000);
        expect(out.ok).toBe(true);
        if (!out.ok) return;
        const ledger = await readClusterPassLedger(parent);
        expect(ledger?.outcome).toBe('ok');
        expect(ledger?.tau).toBe(out.result.cluster_effective_threshold);
        // The parent never ran the pass; its incremental path adopts the child's tau.
        await putLedgerRaw(parent, { ...ledger, tau: 0.99 });
        await writeAll(parent, [alpha('four')]);
        const inc = await clusterStore(parent, { incrementalOnly: true, storeKey: STORE_KEY });
        expect(inc.admission?.threshold).toBe(0.99);
      } finally {
        await parent.close();
      }
    });
  }, 120_000);

  it('64250247 AC-L.1 (K0 singleton ruling): a full pass that records the ledger still suppresses singletons', async () => {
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
