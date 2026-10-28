/**
 * 4b8aa1eb AC2 (second adoption site) — `withConnectionClosedForRepair` opens a
 * throwaway `fresh` adapter and adopts its connection (`this.db = fresh.db`). It
 * must (a) latch `fresh` inert, (b) keep the survivor's WAL-ownership heartbeat
 * alive (the close ceremony cancelled it; `fresh`'s is latched off) and (c) hand
 * `fresh`'s deep-verify membership to the survivor.
 *
 * Failure modes guarded:
 *  - idle:      a repair reopen whose discarded `fresh` releases the adopted
 *               connection (-> `connection N is closed` -> `connection.poisoned`).
 *  - M1:        after a repair the survivor has NO heartbeat timer (no WAL-identity
 *               check while idle for the rest of the process).
 *  - m4:        after a repair with a deep verify owed, the outcome is persisted
 *               through `fresh` instead of the survivor (membership not transferred).
 *  - M2:        `fresh` serves ops/`unwrap()` from a stale copy of the survivor's handle
 *               after the survivor swaps it (or does not delegate to the survivor at all).
 * Tier S (real adapter and driver, temp store; only `fork` is replaced). Gap: none.
 *
 * Timing: the idle-window test runs on a virtual clock (setTimeout/setInterval/Date faked,
 * installed BEFORE the reopen so `fresh`'s self-armed idle timer is virtual; driver I/O stays
 * real). The m4 test's `waitUntil` polls conditions (fork happened, state 'ok') with generous
 * ceilings and asserts nothing about duration.
 *
 * Seeded-fault records (applied to the current `turso-adapter.ts`, `npx nx test store-adapter --
 * repair-reopen-fresh-inert` exit 1, failing assertion captured, file restored with `git restore`):
 *  - idle: drop the repair path's `fresh._discardAfterAdoption(this)`:
 *      AssertionError: expected [ 'connection 2 is closed' ] to deeply equal []
 *      and M2: AssertionError: expected null to be TursoAdapterImpl{ …(52) } // Object.is equality
 *  - M1: drop the repair path's `this._armWalOwnershipHeartbeat()`:
 *      AssertionError: expected null not to be null   (`_walOwnershipHeartbeatTimer`)
 *  - m4: drop the repair path's `transferDeepVerifyMembership(fresh, this)`:
 *      AssertionError: expected 0 to be greater than 0   (survivor upserts; the write went through `fresh`)
 *  - M2: `db` back to a one-shot copy:
 *      AssertionError: expected DriverConnectionImpl{ …(4) } to be DriverConnectionImpl{ …(4) } // Object.is equality
 *  - M2: `_discardAfterAdoption` stops setting `_survivor`:
 *      AssertionError: expected null to be TursoAdapterImpl{ …(52) } // Object.is equality
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { log } from '@adhd/sox-telemetry';

const harness = vi.hoisted(() => ({ resultDelayMs: 500, forks: 0 }));

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  const { EventEmitter: Emitter } = await import('node:events');
  const fakeFork = (): unknown => {
    harness.forks++;
    const child = new Emitter() as InstanceType<typeof Emitter> & Record<string, unknown>;
    child.pid = 999_998;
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
import { markDeepVerifyOwed, readDeepVerifyState } from '../deep-verify.js';
import { INTEGRITY_META_KEY } from '../integrity.js';

const require = createRequire(import.meta.url);
const hasTurso = (() => {
  try {
    require.resolve('@tursodatabase/database');
    return true;
  } catch (err) {
    process.stderr.write(`[4b8aa1eb repair test] turso driver unavailable: ${String(err)}\n`);
    return false;
  }
})();
const tursoDescribe = hasTurso ? describe : describe.skip;

const IDLE_MS = 100;
const realSetTimeout = globalThis.setTimeout;
const FAKE_CLOCK: NonNullable<Parameters<typeof vi.useFakeTimers>[0]> = {
  toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'],
};
const VERIFIER_ENTRY = fileURLToPath(import.meta.url);
type OpenReal = (...args: unknown[]) => Promise<TursoAdapterImpl>;
interface Internals {
  db: unknown;
  _poisoned: boolean;
  _survivor: TursoAdapterImpl | null;
  _walOwnershipHeartbeatEnabled: boolean;
  _walOwnershipHeartbeatTimer: ReturnType<typeof setTimeout> | null;
}
const internals = (a: TursoAdapterImpl): Internals => a as unknown as Internals;

let tmpDir: string;
beforeAll(() => {
  tmpDir = mkdtempSync(join(tmpdir(), '4b8aa1eb-repair-'));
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

/** Records every `fresh` the repair reopen creates and counts integrity upserts per adapter. */
function recordFreshes(a: TursoAdapterImpl): { freshes: TursoAdapterImpl[]; upserts: { fresh: number; survivor: number } } {
  const freshes: TursoAdapterImpl[] = [];
  const upserts = { fresh: 0, survivor: 0 };
  const statics = TursoAdapterImpl as unknown as { _openReal: OpenReal };
  const realOpen = statics._openReal.bind(TursoAdapterImpl);
  vi.spyOn(statics, '_openReal').mockImplementation(async (...args: unknown[]) => {
    const fresh = await realOpen(...args);
    freshes.push(fresh);
    const real = fresh.executeRun.bind(fresh);
    vi.spyOn(fresh, 'executeRun').mockImplementation(async (sql: string, runArgs?: unknown[]) => {
      if (runArgs?.[0] === INTEGRITY_META_KEY) upserts.fresh++;
      return real(sql, runArgs);
    });
    return fresh;
  });
  const realA = a.executeRun.bind(a);
  vi.spyOn(a, 'executeRun').mockImplementation(async (sql: string, runArgs?: unknown[]) => {
    if (runArgs?.[0] === INTEGRITY_META_KEY) upserts.survivor++;
    return realA(sql, runArgs);
  });
  return { freshes, upserts };
}

tursoDescribe('4b8aa1eb AC2 — the repair reopen\'s discarded `fresh` adapter', () => {
  it('4b8aa1eb AC2: the connection adopted by withConnectionClosedForRepair survives past the idle window', async () => {
    const a = await TursoAdapterImpl.connect({ dbPath: tempDb('idle'), idleFlushMs: IDLE_MS });
    await a.exec('CREATE TABLE t (id INTEGER PRIMARY KEY)');
    const { freshes } = recordFreshes(a);
    const errors = vi.spyOn(log, 'error');

    // The fake clock is installed BEFORE the reopen: the discarded `fresh` self-arms its
    // idle flush inside `_openReal()`, and that timer must live on the virtual clock for
    // the idle window below to be measured in virtual time. Real time is only yielded so
    // the driver I/O can settle, so host load cannot shrink or stretch the window.
    vi.useFakeTimers(FAKE_CLOCK);
    const failures: string[] = [];
    try {
      let repaired = false;
      const repair = a.withConnectionClosedForRepair(async () => undefined).finally(() => {
        repaired = true;
      });
      while (!repaired) {
        await vi.advanceTimersByTimeAsync(5);
        await new Promise<void>((r) => realSetTimeout(r, 2));
      }
      await repair;
      expect(freshes).toHaveLength(1);

      // Keep the survivor busy past several idle windows so ITS idle flush can never
      // mask a foreign release of its connection.
      for (let virtual = 0; virtual < IDLE_MS * 5; virtual += 15) {
        try {
          await a.executeGet('SELECT 1 AS x');
        } catch (err) {
          failures.push(err instanceof Error ? err.message : String(err));
        }
        await vi.advanceTimersByTimeAsync(15);
        await new Promise<void>((r) => realSetTimeout(r, 2));
      }
    } finally {
      vi.useRealTimers();
    }
    expect(failures).toEqual([]);
    expect(errors.mock.calls.filter(([e]) => e === 'store_adapter.turso.connection.poisoned')).toEqual([]);
    expect(a.connectionHealth).toBe('healthy');
    await a.close();
  }, 30_000);

  it('4b8aa1eb AC2 (M1): after a repair reopen the survivor has its own live WAL-ownership heartbeat', async () => {
    const a = await TursoAdapterImpl.connect({ dbPath: tempDb('m1') });
    try {
      await a.exec('CREATE TABLE t (id INTEGER PRIMARY KEY)');
      // Precondition (m6): the heartbeat is eligible on this store, so a null timer is a real loss.
      expect(internals(a)._walOwnershipHeartbeatEnabled).toBe(true);
      expect(internals(a)._walOwnershipHeartbeatTimer).not.toBeNull();

      await a.withConnectionClosedForRepair(async () => undefined);
      expect(internals(a)._walOwnershipHeartbeatTimer).not.toBeNull();
    } finally {
      await a.close();
    }
  }, 30_000);

  it('4b8aa1eb AC2 (m4): a deep verify owed across a repair reopen is persisted through the survivor', async () => {
    harness.forks = 0;
    const a = await TursoAdapterImpl.connect({
      dbPath: tempDb('m4'),
      deepVerify: { schedule: 'owner', timeoutMs: 30_000, verifier: { path: VERIFIER_ENTRY } },
    });
    try {
      await a.exec('CREATE TABLE t (id INTEGER PRIMARY KEY)');
      await markDeepVerifyOwed(a, 'unclean_shutdown');
      const { freshes, upserts } = recordFreshes(a);

      await a.withConnectionClosedForRepair(async () => undefined);
      expect(freshes).toHaveLength(1);
      await waitUntil(() => harness.forks > 0, 5_000, 'deep verifier forked by the repair reopen');
      await waitUntil(async () => (await readDeepVerifyState(a))?.status === 'ok', 8_000, 'deep verify recorded ok');

      // The deep outcome's integrity upsert is the one write that goes through the run's
      // member; it must be the survivor, not the adapter the repair discarded.
      expect(upserts.survivor).toBeGreaterThan(0);
      expect(upserts.fresh).toBe(0);
    } finally {
      await a.close();
    }
  }, 30_000);

  it('4b8aa1eb AC2 (M2): after a repair reopen, ops/handle/unwrap on the discarded `fresh` are the survivor\'s, across a later handle swap', async () => {
    const a = await TursoAdapterImpl.connect({ dbPath: tempDb('m2-repair') });
    try {
      await a.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)');
      const { freshes } = recordFreshes(a);
      await a.withConnectionClosedForRepair(async () => undefined);
      expect(freshes).toHaveLength(1);
      const fresh = freshes[0]!;

      // The repair path latched `fresh` onto the survivor.
      expect(internals(fresh)._survivor).toBe(a);
      expect(internals(fresh).db).toBe(internals(a).db);
      expect(fresh.unwrap()).toBe(a.unwrap());

      // An op issued on `fresh` is served on the survivor's handle.
      await fresh.executeRun('INSERT INTO t (v) VALUES (?)', ['via-fresh']);
      expect((await a.executeGet<{ v: string }>('SELECT v FROM t'))?.v).toBe('via-fresh');

      // A later survivor handle swap is followed by `fresh` (forwarding, not a copy).
      const before = internals(a).db;
      internals(a)._poisoned = true;
      await a.executeGet('SELECT 1 AS x');
      expect(internals(a).db).not.toBe(before);
      expect(internals(fresh).db).toBe(internals(a).db);
      expect(fresh.unwrap()).toBe(a.unwrap());
      await fresh.executeRun('INSERT INTO t (v) VALUES (?)', ['after-swap']);

      // Neither a release nor a close of `fresh` may touch the shared handle.
      expect(await fresh.releaseIdleConnection()).toBe(false);
      await fresh.close();
      const { rows } = await a.executeAll<{ v: string }>('SELECT v FROM t ORDER BY v');
      expect(rows.map((r) => r.v)).toEqual(['after-swap', 'via-fresh']);
      expect(a.connectionHealth).toBe('healthy');
    } finally {
      await a.close();
    }
  }, 30_000);
});
