/**
 * 4b8aa1eb (G-1) — a reconnect's throwaway `fresh` adapter must be inert once its
 * connection is adopted; otherwise its idle-flush timer closes the handle the
 * long-lived adapter is still using and the next op poisons the connection.
 *
 * Failure mode guarded (Light risk map, one line per criterion):
 *  - AC1  a reconnect on a RELEASED adapter with a deep verify owed, followed by
 *         one idle window of traffic on the survivor, closes the adopted
 *         connection under it (`connection N is closed` ->
 *         `store_adapter.turso.connection.poisoned` -> reconnect reason 'poison').
 *         Mechanism: `fresh` is the deep verifier's `starter`; its `running`
 *         state write goes through `fresh._trackOp`, whose `finally` re-arms
 *         `fresh._idleFlushTimer` AFTER `_reconnectBody` cancelled it once;
 *         `idle_window_ms` later `fresh.releaseIdleConnection()` closes the
 *         shared handle.
 *  - AC2  after adoption nothing on `fresh` (idle timer, heartbeat timer,
 *         releaseIdleConnection) may touch the shared handle.
 *  - AC3  the integrity-result persist after the deep verify lands on the
 *         long-lived adapter.
 *
 * Tier: S (real TursoAdapterImpl and the real turso driver on a temp store, in
 * process). Only `fork` is replaced (it spawns the verifier process; the
 * verifier's own behavior is covered by deep-verify-offthread.bl-fc5ab895).
 *
 * Gap statement (S): none — the race is a same-process timer/handle interaction
 * and is fully observable in process.
 *
 * Timing: the idle-window assertion (AC1) runs on a virtual clock (`vi.useFakeTimers`
 * for setTimeout/setInterval/Date only; driver I/O stays real) via `advanceUntil`, so the
 * idle windows are exact in virtual time and host load cannot shrink them. The remaining
 * real-time waits (`waitUntil`: adapter released, 2 s) poll a CONDITION with a generous
 * ceiling; they assert nothing about duration.
 *
 * Seeded-fault records. Each fault was applied to the current `turso-adapter.ts`, run with
 * `npx nx test store-adapter -- reconnect-fresh-inert` (exit 1), the failing ASSERTION
 * captured, and the file restored with `git restore`:
 *  - drop `fresh._discardAfterAdoption(this)` in `_reconnectBody`:
 *      AC1  AssertionError: expected [ 'connection 3 is closed', …(1) ] to deeply equal []
 *      AC2  AssertionError: expected { Object (_idleTimeout, _idlePrev, ...) } to be null
 *      M2 (op on `fresh`)  ETursoDriverWorkerExited: connection 15 is closed
 *  - drop `transferDeepVerifyMembership(fresh, this)` (m3):
 *      AC1  AssertionError: expected 0 to be greater than 0   (`integrityInserts.survivor`)
 *  - drop the `if (this._discarded) return;` guard in, one at a time:
 *      `_armIdleFlush`                AssertionError: expected { Object (_idleTimeout, _idlePrev, ...) } to be null
 *      `_checkWalCapAndFlush`         AssertionError: expected "executeAll" to not be called at all, but actually been called 1 times
 *      `_armWalOwnershipHeartbeat`    AssertionError: expected { Object (_idleTimeout, _idlePrev, ...) } to be null
 *      `_recoverReplacedWalIfNeeded`  AssertionError: expected true to be false // Object.is equality
 *  - `db` back to a one-shot copy (the pre-forwarding `this.db = survivor.db` in `_trackOp` /
 *    `_ensureHealthy`, and a getter that returns the copy):
 *      mid-op swap   ETursoDriverWorkerExited: connection 15 is closed
 *      unwrap()      AssertionError: expected DriverConnectionImpl{ …(4) } to be DriverConnectionImpl{ …(4) } // Object.is equality
 *  - `_discardAfterAdoption` stops setting `_survivor` (no delegation):
 *      M2 (op on `fresh`)  ETursoDriverWorkerExited: connection 10 is closed
 *      unwrap()            AssertionError: expected DriverConnectionImpl{ …(4) } not to be DriverConnectionImpl{ …(4) } // Object.is equality
 *
 * Not red under the one-shot-copy fault: the `transaction()` test. `_ensureHealthy` re-copied
 * the handle after the survivor's check, so a swap between the check and BEGIN was already
 * followed; that test pins the end-to-end behavior (BEGIN, tx handle, COMMIT and 5 concurrent
 * writers on the post-swap handle; no poison event) and is killed by the two faults above that
 * remove delegation/latching, not by the copy fault. The copy fault is killed by the mid-op test.
 */
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { log } from '@adhd/sox-telemetry';

const harness = vi.hoisted(() => ({
  /** How long the fake verifier child "runs" before reporting ok, ms. */
  resultDelayMs: 700,
  forks: 0,
}));

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  const { EventEmitter: Emitter } = await import('node:events');
  const fakeFork = (): unknown => {
    harness.forks++;
    const child = new Emitter() as InstanceType<typeof Emitter> & Record<string, unknown>;
    child.pid = 999_999;
    child.exitCode = null;
    child.signalCode = null;
    child.stderr = Object.assign(new Emitter(), { unref: () => undefined });
    child.channel = { unref: () => undefined };
    child.unref = () => undefined;
    child.kill = () => true;
    const timer = setTimeout(() => {
      child.emit('message', {
        type: 'result',
        findings: [
          {
            probe: 'pragma_integrity_check',
            object: 'main',
            status: 'ok',
            detail: '',
            repairable: false,
            backlog: 'BL-fc5ab895',
            probeValidated: true,
          },
        ],
      });
      child.exitCode = 0;
      child.emit('exit', 0, null);
    }, harness.resultDelayMs);
    timer.unref();
    return child;
  };
  return { ...actual, fork: fakeFork };
});

import { TursoAdapterImpl } from '../turso-adapter.js';
import { markDeepVerifyOwed, readDeepVerifyState, _activeDeepVerifyForTest } from '../deep-verify.js';
import { INTEGRITY_META_KEY, readIntegrityResult } from '../integrity.js';
import { leaseDirPath } from '../store-lease.js';

const require = createRequire(import.meta.url);
const hasTurso = (() => {
  try {
    require.resolve('@tursodatabase/database');
    return true;
  } catch (err) {
    process.stderr.write(`[4b8aa1eb test] turso driver unavailable: ${String(err)}\n`);
    return false;
  }
})();
const tursoDescribe = hasTurso ? describe : describe.skip;

const IDLE_MS = 120;
/** Real timer functions captured before any fake clock is installed (see `advanceUntil`). */
const realSetTimeout = globalThis.setTimeout;
/** Only the clock sources the adapter's idle logic reads are faked; the driver's I/O stays real. */
const FAKE_CLOCK: NonNullable<Parameters<typeof vi.useFakeTimers>[0]> = {
  toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'],
};
/** Any existing file: deep-verify only `existsSync`s the verifier entry before forking. */
const VERIFIER_ENTRY = fileURLToPath(import.meta.url);

type OpenReal = (...args: unknown[]) => Promise<TursoAdapterImpl>;
interface Internals {
  _released: boolean;
  _idleFlushTimer: ReturnType<typeof setTimeout> | null;
  _walOwnershipHeartbeatTimer: ReturnType<typeof setTimeout> | null;
  _armIdleFlush(): void;
  _armWalOwnershipHeartbeat(): void;
  _performIdleFlushBody(): Promise<void>;
  _performWalOwnershipHeartbeat(): Promise<void>;
  _checkWalCapAndFlush(): Promise<void>;
  _capFlushEnabled: boolean;
  _walOwnershipHeartbeatEnabled: boolean;
  _walOwnershipHeartbeatMs: number;
  _walBaseline: { path: string; present: boolean; dev: number | null; ino: number | null } | null;
  _poisoned: boolean;
  _recoverReplacedWalIfNeeded(): Promise<void>;
  _effectiveWalCapBytes(): number;
  db: unknown;
  _ensureHealthy(): Promise<void>;
  _trackOp<T>(fn: () => Promise<T>, isWrite?: boolean, opLabel?: string): Promise<T>;
}
const internals = (a: TursoAdapterImpl): Internals => a as unknown as Internals;

let tmpDir: string;
beforeAll(() => {
  tmpDir = mkdtempSync(join(tmpdir(), '4b8aa1eb-'));
});
afterAll(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function tempDb(label: string): string {
  return join(tmpDir, `${label}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.db`);
}

async function waitUntil(predicate: () => Promise<boolean> | boolean, timeoutMs: number, label: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error(`timed out after ${timeoutMs}ms waiting for: ${label}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

/**
 * Virtual-clock wait. Advances the fake clock in `stepMs` increments until `predicate`
 * holds; between steps it yields real time so the (real) driver I/O can settle. The
 * bound is VIRTUAL time, so a loaded host cannot turn the idle-window assertions into
 * a race: the adapter's idle timers fire after exactly `idle_window_ms` of virtual time
 * regardless of how slowly the I/O between them progresses.
 */
/** Rejects after `ms` of REAL time, so a wedged driver call cannot hang the suite on a virtual clock. */
function bounded<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = realSetTimeout(() => reject(new Error(`no settle within ${ms}ms real time: ${label}`)), ms);
    promise.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e: unknown) => {
        clearTimeout(t);
        reject(e instanceof Error ? e : new Error(String(e)));
      },
    );
  });
}

async function advanceUntil(
  predicate: () => Promise<boolean> | boolean,
  maxVirtualMs: number,
  label: string,
  stepMs = 20,
): Promise<void> {
  for (let elapsed = 0; !(await bounded(Promise.resolve(predicate()), 5_000, label)); elapsed += stepMs) {
    if (elapsed >= maxVirtualMs) throw new Error(`virtual clock advanced ${maxVirtualMs}ms without: ${label}`);
    await vi.advanceTimersByTimeAsync(stepMs);
    await new Promise<void>((r) => realSetTimeout(r, 2));
  }
}

/**
 * An OWNER adapter that has voluntarily released its (healthy) connection with a
 * deep verify owed, and a recorder for every throwaway `fresh` adapter the
 * reconnect opens.
 */
const integrityInserts = { fresh: 0, survivor: 0 };

async function releasedOwnerWithDeepOwed(label: string): Promise<{ a: TursoAdapterImpl; freshes: TursoAdapterImpl[] }> {
  integrityInserts.fresh = 0;
  integrityInserts.survivor = 0;
  const dbPath = tempDb(label);
  const a = await TursoAdapterImpl.connect({
    dbPath,
    idleFlushMs: IDLE_MS,
    deepVerify: { schedule: 'owner', timeoutMs: 30_000, verifier: { path: VERIFIER_ENTRY } },
  });
  await a.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)');
  await a.executeRun('INSERT INTO t (v) VALUES (?)', ['x']);
  await markDeepVerifyOwed(a, 'unclean_shutdown');
  const freshes: TursoAdapterImpl[] = [];
  const statics = TursoAdapterImpl as unknown as { _openReal: OpenReal };
  const realOpen = statics._openReal.bind(TursoAdapterImpl);
  vi.spyOn(statics, '_openReal').mockImplementation(async (...args: unknown[]) => {
    const fresh = await realOpen(...args);
    freshes.push(fresh);
    const real = fresh.executeRun.bind(fresh);
    vi.spyOn(fresh, 'executeRun').mockImplementation(async (sql: string, runArgs?: unknown[]) => {
      if (runArgs?.[0] === INTEGRITY_META_KEY) integrityInserts.fresh++;
      return real(sql, runArgs);
    });
    return fresh;
  });
  const realA = a.executeRun.bind(a);
  vi.spyOn(a, 'executeRun').mockImplementation(async (sql: string, runArgs?: unknown[]) => {
    if (runArgs?.[0] === INTEGRITY_META_KEY) integrityInserts.survivor++;
    return realA(sql, runArgs);
  });
  // The adapter's own idle flush may win the race to release; either way the
  // instance must be in the released state before the reconnect under test.
  await a.releaseIdleConnection();
  await waitUntil(() => internals(a)._released, 2_000, 'adapter released');
  return { a, freshes };
}

tursoDescribe('4b8aa1eb — a reconnect\'s discarded `fresh` adapter is inert after adoption', () => {
  it('4b8aa1eb AC1 + AC3: the adopted connection survives an idle window and the deep-verify persist lands on the survivor', async () => {
    harness.forks = 0;
    const errors = vi.spyOn(log, 'error');
    const { a, freshes } = await releasedOwnerWithDeepOwed('ac1');
    const pingErrors: string[] = [];
    // Virtual clock from here on: the idle windows, the busy-ping cadence and the fake
    // verifier's result delay all elapse in virtual time (`advanceUntil`), so no
    // wall-clock margin decides the outcome.
    vi.useFakeTimers(FAKE_CLOCK);
    // The survivor is busy (the memory-server shape): it never idles, so its OWN
    // idle flush never masks a foreign close of its connection.
    const ping = setInterval(() => {
      a.executeGet('SELECT 1 AS x').catch((err: unknown) => {
        pingErrors.push(err instanceof Error ? err.message : String(err));
      });
    }, 20);
    // A wait that fails (a poisoned survivor can wedge the verifier) must not mask the
    // diagnostic assertions below: record it, assert on the poison evidence first, then rethrow.
    let waitFailure: Error | undefined;
    try {
      // First ping reconnects (release path) and schedules the owed deep verify.
      await advanceUntil(() => harness.forks > 0, 5_000, 'deep verifier forked');
      expect(freshes.length).toBeGreaterThan(0);
      // Run for several idle windows, past the fake verifier's result.
      await advanceUntil(async () => (await readDeepVerifyState(a))?.status === 'ok', 8_000, 'deep verify recorded ok');
      // Several MORE idle windows of virtual time with the survivor still pinging.
      await vi.advanceTimersByTimeAsync(IDLE_MS * 4);
      await bounded(Promise.resolve(_activeDeepVerifyForTest(a.config.dbPath ?? '')?.done), 5_000, 'deep verify done');
    } catch (err) {
      waitFailure = err instanceof Error ? err : new Error(String(err));
      log.warn('test.reconnect_fresh_inert.wait_failed', { error: waitFailure.message });
    } finally {
      clearInterval(ping);
      vi.useRealTimers();
    }

    expect(pingErrors).toEqual([]);
    const poisonEvents = errors.mock.calls.filter(([event]) => event === 'store_adapter.turso.connection.poisoned');
    expect(poisonEvents).toEqual([]);
    if (waitFailure !== undefined) throw waitFailure;
    expect(a.connectionHealth).toBe('healthy');
    // AC3: the integrity result persisted after the deep pass is the deep one.
    const persisted = await readIntegrityResult(a);
    expect(persisted?.result.verify.depth).toBe('deep');
    expect((await readDeepVerifyState(a))?.status).toBe('ok');
    // m3: WHICH adapter persisted. The integrity-result upsert must go through the
    // long-lived survivor; a call on the discarded `fresh` means the deep verifier's
    // membership was never transferred and the write only worked by sharing a handle.
    expect(integrityInserts.survivor).toBeGreaterThan(0);
    expect(integrityInserts.fresh).toBe(0);
    await a.close();
  }, 30_000);

  it('4b8aa1eb AC2: after adoption `fresh` can neither arm a timer nor release the shared connection', async () => {
    const { a, freshes } = await releasedOwnerWithDeepOwed('ac2');
    try {
      await a.executeGet('SELECT 1 AS x'); // reconnect -> adopts `fresh`
      expect(freshes.length).toBeGreaterThan(0);
      const fresh = freshes[freshes.length - 1]!;

      // Force the heartbeat eligible, or the null assertion below passes vacuously (m6).
      internals(fresh)._walOwnershipHeartbeatEnabled = true;
      internals(fresh)._walOwnershipHeartbeatMs = 1_000;
      expect(internals(fresh)._walOwnershipHeartbeatEnabled).toBe(true);
      // Re-arm attempts, exactly what a late `_trackOp` finally / heartbeat does.
      internals(fresh)._armIdleFlush();
      internals(fresh)._armWalOwnershipHeartbeat();
      expect(internals(fresh)._idleFlushTimer).toBeNull();
      expect(internals(fresh)._walOwnershipHeartbeatTimer).toBeNull();

      // A direct release must be a no-op that leaves the shared handle open.
      expect(await fresh.releaseIdleConnection()).toBe(false);
      const row = await a.executeGet<{ x: number }>('SELECT 1 AS x');
      expect(row?.x).toBe(1);
      expect(a.connectionHealth).toBe('healthy');
    } finally {
      await a.close();
    }
  }, 30_000);

  it('4b8aa1eb AC2: a timer body or write-path check already in flight on `fresh` never touches the shared handle', async () => {
    const { a, freshes } = await releasedOwnerWithDeepOwed('ac2-inflight');
    try {
      await a.executeGet('SELECT 1 AS x'); // reconnect -> adopts `fresh`
      await a.executeRun('INSERT INTO t (v) VALUES (?)', ['wal-frame']); // leave a non-empty -wal
      const fresh = freshes[freshes.length - 1]!;
      const f = internals(fresh);

      // Any use of the handle through `fresh` is counted. The survivor keeps its own reference.
      let touches = 0;
      f.db = new Proxy(
        {},
        {
          get: () => {
            touches++;
            return () => Promise.resolve(undefined);
          },
        },
      );
      // Make every guarded path eligible to act if it were not for the discard latch.
      f._capFlushEnabled = true;
      f._effectiveWalCapBytes = () => 1;

      // m5: take away every OTHER line of defence so only each body's own guard can
      // prevent the touch — `releaseIdleConnection` is stubbed (and counted), the
      // handle is a counting proxy, and the WAL identity is made to read 'replaced'.
      let releases = 0;
      fresh.releaseIdleConnection = async () => {
        releases++;
        return false;
      };
      f._walOwnershipHeartbeatEnabled = true;
      f._walBaseline = { path: `${a.config.dbPath}-wal`, present: true, dev: null, ino: 1 };

      const executeAllOnFresh = vi.spyOn(fresh, 'executeAll');

      await f._performIdleFlushBody();
      await f._performWalOwnershipHeartbeat();
      await f._checkWalCapAndFlush();
      await f._recoverReplacedWalIfNeeded();
      expect(releases).toBe(0);
      expect(executeAllOnFresh).not.toHaveBeenCalled(); // wal-cap flush issues PRAGMA via executeAll
      expect(f._poisoned).toBe(false);
      expect(touches).toBe(0);
      expect(internals(fresh)._idleFlushTimer).toBeNull();
      expect(internals(fresh)._walOwnershipHeartbeatTimer).toBeNull();
      expect((await a.executeGet<{ x: number }>('SELECT 1 AS x'))?.x).toBe(1);
    } finally {
      await a.close();
    }
  }, 30_000);

  it('4b8aa1eb AC2 (M2): an op issued on the discarded `fresh` is served by the survivor and opens no second connection', async () => {
    const { a, freshes } = await releasedOwnerWithDeepOwed('m2');
    const leaseCount = (): number =>
      readdirSync(leaseDirPath(a.config.dbPath ?? '')).filter((n) => !n.startsWith('.') && !n.endsWith('.openmark')).length;
    const markerCount = (): number =>
      readdirSync(leaseDirPath(a.config.dbPath ?? '')).filter((n) => n.endsWith('.openmark')).length;
    try {
      await a.executeGet('SELECT 1 AS x'); // reconnect -> adopts `fresh`
      const fresh = freshes[freshes.length - 1]!;
      // The survivor recycles the shared handle first (idle release), the way the service does.
      expect(await a.releaseIdleConnection()).toBe(true);
      const leasesBefore = leaseCount();
      const markersBefore = markerCount();

      // The deep verifier's starter still holds `fresh`; its next write must neither
      // run on the closed shared handle nor reconnect `fresh` on its own.
      const survivorTrackOp = vi.spyOn(a as unknown as { _trackOp: () => unknown }, '_trackOp');
      const row = await fresh.executeGet<{ x: number }>('SELECT 1 AS x');
      expect(row?.x).toBe(1);
      // The op ran inside the SURVIVOR's tracked window (in-flight accounting), not beside it.
      expect(survivorTrackOp).toHaveBeenCalled();
      expect(a.connectionHealth).toBe('healthy');
      expect(leaseCount()).toBe(leasesBefore + 1); // only the SURVIVOR's reconnect adopted one
      expect(markerCount()).toBe(markersBefore + 1);

      // A direct health check on the discarded instance is the survivor's health check:
      // release the survivor again, and `fresh._ensureHealthy()` must reconnect the
      // SURVIVOR (one lease), never `fresh` itself (a second connection).
      expect(await a.releaseIdleConnection()).toBe(true);
      await (fresh as unknown as { _ensureHealthy(): Promise<void> })._ensureHealthy();
      expect((a as unknown as { _released: boolean })._released).toBe(false);
      expect(leaseCount()).toBe(leasesBefore + 1);
      expect(markerCount()).toBe(markersBefore + 1);

      // close() on the discarded instance must never close the shared handle.
      await fresh.close();
      expect((await a.executeGet<{ x: number }>('SELECT 1 AS x'))?.x).toBe(1);
      expect(leaseCount()).toBe(leasesBefore + 1);
    } finally {
      await a.close();
    }
    expect(leaseCount()).toBe(0);
    expect(markerCount()).toBe(0);
  }, 30_000);

  // ── 4b8aa1eb M2 (forwarding handle) ──────────────────────────────────────────
  // The discarded `fresh`'s `db` must FORWARD to the survivor's current handle on
  // every read. A copy taken when an op starts goes stale the moment the survivor
  // swaps its handle (poison reconnect / repair reopen), and the rest of a
  // multi-statement op then runs on the closed old handle.

  it('4b8aa1eb M2: a survivor handle swap in the middle of an op on `fresh` is followed by the op\'s later statements', async () => {
    const errors = vi.spyOn(log, 'error');
    const { a, freshes } = await releasedOwnerWithDeepOwed('m2-swap-mid-op');
    try {
      await a.executeGet('SELECT 1 AS x'); // reconnect -> adopts `fresh`
      const fresh = freshes[freshes.length - 1]!;
      const oldHandle = internals(a).db;
      let gateOpen!: () => void;
      const gate = new Promise<void>((r) => (gateOpen = r));
      let entered!: () => void;
      const inside = new Promise<void>((r) => (entered = r));

      // A multi-statement op on the DISCARDED instance: statement 1, then a pause
      // (during which the survivor swaps its handle), then statement 2 on `fresh.db`.
      const op = internals(fresh)._trackOp(async () => {
        const first = internals(fresh).db as { exec(sql: string): Promise<void> };
        await first.exec('INSERT INTO t (v) VALUES (\'mid-1\')');
        entered();
        await gate;
        const second = internals(fresh).db as { exec(sql: string): Promise<void> };
        await second.exec('INSERT INTO t (v) VALUES (\'mid-2\')');
        return internals(fresh).db;
      }, true, 'test.multi_statement');

      await inside;
      // The survivor recycles its handle while the op is paused (poison reconnect).
      internals(a)._poisoned = true;
      await a.executeGet('SELECT 1 AS x');
      expect(internals(a).db).not.toBe(oldHandle); // precondition: the handle really swapped

      gateOpen();
      const finalHandle = await op;
      expect(finalHandle).toBe(internals(a).db);
      const { rows } = await a.executeAll<{ v: string }>("SELECT v FROM t WHERE v LIKE 'mid-%' ORDER BY v");
      expect(rows.map((r) => r.v)).toEqual(['mid-1', 'mid-2']);
      expect(errors.mock.calls.filter(([e]) => e === 'store_adapter.turso.connection.poisoned')).toEqual([]);
    } finally {
      await a.close();
    }
  }, 30_000);

  it('4b8aa1eb M2: `transaction()` on `fresh` BEGINs, runs and COMMITs on the survivor\'s current handle when it swaps between health check and BEGIN', async () => {
    const errors = vi.spyOn(log, 'error');
    const { a, freshes } = await releasedOwnerWithDeepOwed('m2-swap-tx');
    try {
      await a.executeGet('SELECT 1 AS x'); // reconnect -> adopts `fresh`
      const fresh = freshes[freshes.length - 1]!;

      // `fresh.transaction()` enters the survivor's tracked window (health check #1),
      // then `_runTransaction` re-checks health (#2) before BEGIN. Swap the survivor's
      // handle right after #2: BEGIN, the tx handle and COMMIT must all use the new one.
      const survivor = internals(a);
      const realEnsure = survivor._ensureHealthy.bind(a);
      let calls = 0;
      let armed = false;
      vi.spyOn(a as unknown as { _ensureHealthy(): Promise<void> }, '_ensureHealthy').mockImplementation(async () => {
        await realEnsure();
        if (!armed) return;
        calls++;
        if (calls === 2) {
          survivor._poisoned = true;
          await realEnsure(); // real poison reconnect: swaps `a.db`, closes the old handle
        }
      });
      const oldHandle = survivor.db;
      armed = true;
      const concurrent = Array.from({ length: 5 }, (_, i) =>
        fresh.executeRun('INSERT INTO t (v) VALUES (?)', [`conc-${i}`]),
      );
      await fresh.transaction(async (tx) => {
        await tx.executeRun('INSERT INTO t (v) VALUES (?)', ['tx-1']);
        await tx.executeRun('INSERT INTO t (v) VALUES (?)', ['tx-2']);
      });
      armed = false;
      await Promise.all(concurrent);
      expect(survivor.db).not.toBe(oldHandle); // precondition: the swap really happened
      expect(internals(fresh).db).toBe(survivor.db);
      const { rows } = await a.executeAll<{ v: string }>("SELECT v FROM t WHERE v LIKE 'tx-%' OR v LIKE 'conc-%' ORDER BY v");
      expect(rows.map((r) => r.v)).toEqual(['conc-0', 'conc-1', 'conc-2', 'conc-3', 'conc-4', 'tx-1', 'tx-2']);
      expect(errors.mock.calls.filter(([e]) => e === 'store_adapter.turso.connection.poisoned')).toEqual([]);
      expect(a.connectionHealth).toBe('healthy');
    } finally {
      await a.close();
    }
  }, 30_000);

  it('4b8aa1eb M2: `unwrap()` on the discarded `fresh` returns the survivor\'s CURRENT handle', async () => {
    const { a, freshes } = await releasedOwnerWithDeepOwed('m2-unwrap');
    try {
      await a.executeGet('SELECT 1 AS x'); // reconnect -> adopts `fresh`
      const fresh = freshes[freshes.length - 1]!;
      expect(fresh.unwrap()).toBe(a.unwrap());
      const before = a.unwrap();
      internals(a)._poisoned = true;
      await a.executeGet('SELECT 1 AS x'); // survivor swaps its handle
      expect(a.unwrap()).not.toBe(before);
      expect(fresh.unwrap()).toBe(a.unwrap());
    } finally {
      await a.close();
    }
  }, 30_000);
});
