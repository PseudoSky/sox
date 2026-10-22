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
 * RED evidence: see the commit message / report (recorded against @73766855).
 */
import { mkdtempSync, rmSync } from 'node:fs';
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
import { readIntegrityResult } from '../integrity.js';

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
  _effectiveWalCapBytes(): number;
  db: unknown;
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
 * An OWNER adapter that has voluntarily released its (healthy) connection with a
 * deep verify owed, and a recorder for every throwaway `fresh` adapter the
 * reconnect opens.
 */
async function releasedOwnerWithDeepOwed(label: string): Promise<{ a: TursoAdapterImpl; freshes: TursoAdapterImpl[] }> {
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
    return fresh;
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
    // The survivor is busy (the memory-server shape): it never idles, so its OWN
    // idle flush never masks a foreign close of its connection.
    const ping = setInterval(() => {
      a.executeGet('SELECT 1 AS x').catch((err: unknown) => {
        pingErrors.push(err instanceof Error ? err.message : String(err));
      });
    }, 20);
    try {
      // First ping reconnects (release path) and schedules the owed deep verify.
      await waitUntil(() => harness.forks > 0, 5_000, 'deep verifier forked');
      expect(freshes.length).toBeGreaterThan(0);
      // Run for several idle windows, past the fake verifier's result.
      await waitUntil(async () => (await readDeepVerifyState(a))?.status === 'ok', 8_000, 'deep verify recorded ok');
      await _activeDeepVerifyForTest(a.config.dbPath ?? '')?.done;
    } finally {
      clearInterval(ping);
    }

    expect(pingErrors).toEqual([]);
    const poisonEvents = errors.mock.calls.filter(([event]) => event === 'store_adapter.turso.connection.poisoned');
    expect(poisonEvents).toEqual([]);
    expect(a.connectionHealth).toBe('healthy');
    // AC3: the integrity result persisted after the deep pass is the deep one.
    const persisted = await readIntegrityResult(a);
    expect(persisted?.result.verify.depth).toBe('deep');
    expect((await readDeepVerifyState(a))?.status).toBe('ok');
    await a.close();
  }, 30_000);

  it('4b8aa1eb AC2: after adoption `fresh` can neither arm a timer nor release the shared connection', async () => {
    const { a, freshes } = await releasedOwnerWithDeepOwed('ac2');
    try {
      await a.executeGet('SELECT 1 AS x'); // reconnect -> adopts `fresh`
      expect(freshes.length).toBeGreaterThan(0);
      const fresh = freshes[freshes.length - 1]!;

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

      await f._performIdleFlushBody();
      await f._performWalOwnershipHeartbeat();
      await f._checkWalCapAndFlush();
      expect(touches).toBe(0);
      expect(internals(fresh)._idleFlushTimer).toBeNull();
      expect(internals(fresh)._walOwnershipHeartbeatTimer).toBeNull();
      expect((await a.executeGet<{ x: number }>('SELECT 1 AS x'))?.x).toBe(1);
    } finally {
      await a.close();
    }
  }, 30_000);
});
