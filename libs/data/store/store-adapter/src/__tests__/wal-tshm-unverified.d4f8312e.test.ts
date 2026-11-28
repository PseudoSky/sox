/**
 * (d4f8312e) A mandated `-tshm` coordinator that did not appear after open must
 * fail RETRYABLY and must never leave the adapter refusing every later write.
 *
 * Live incident: `memory_write` failed with `E_IO [BUG-MEMORYCORE-MULTIPROCESS-
 * WAL-NOT-OPTED-IN-001]` / `retryable:false` ("Refusing to proceed unverified")
 * and the caller treated the store as permanently dead.
 *
 * Contract pinned here:
 *  1. `EWalModeUnverified` is marked `retryable: true` with `retry_after_ms: 250`.
 *  2. The open does ONE bounded recovery (an extra wait + re-poll) before it
 *     refuses — a sidecar that is merely late is absorbed, not surfaced.
 *  3. A refused open releases what it opened (driver handle) so a later attempt
 *     starts clean.
 *  4. The refusal does not wedge the adapter: the NEXT op re-attempts a fresh
 *     open, and once `-tshm` appears the write succeeds.
 *
 * RED→GREEN (BL-225): with the fix disabled (no `retryable` on the class, no
 * recovery re-poll, no cleanup of the refused open's handle), tests 1-3 below
 * fail; test 4 pins the reconnect path that already existed and must stay green.
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { TursoAdapterImpl } from '../turso-adapter.js';
import { EWalModeUnverified } from '../concurrency-mode.js';

// Mock the off-thread driver host seam (same seam open-handshake-retry.test.ts
// uses). Unlike that harness, the `-tshm` sidecar is written ONLY when the test
// says so, so an open can genuinely come up without its coordinator.
const mockOpenTursoConnection = vi.fn();
let createTshmOnOpen = true;
/** Optional delay (ms after the open call) before the sidecar appears. */
let createTshmAfterMs: number | null = null;

vi.mock('../turso-driver-host.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../turso-driver-host.js')>();
  return {
    ...actual,
    openTursoConnection: (...args: unknown[]) => {
      const url = args[0];
      if (typeof url === 'string' && !url.includes('://')) {
        if (createTshmOnOpen) {
          writeFileSync(url + '-tshm', '');
        } else if (createTshmAfterMs !== null) {
          const t = setTimeout(() => writeFileSync(url + '-tshm', ''), createTshmAfterMs);
          t.unref?.();
        }
      }
      return mockOpenTursoConnection(...args);
    },
  };
});

function makeFakeDb(closeSpy: ReturnType<typeof vi.fn> = vi.fn(async () => undefined)): any {
  return {
    run: async () => ({ changes: 1, lastInsertRowid: 1 }),
    get: async () => null,
    all: async () => [],
    exec: async () => undefined,
    close: closeSpy,
    pragma: async () => [],
  };
}

let tmpDir: string;
beforeAll(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'store-adapter-tshm-'));
});
beforeEach(() => {
  mockOpenTursoConnection.mockReset();
  createTshmOnOpen = true;
  createTshmAfterMs = null;
});

const openAdapters: TursoAdapterImpl[] = [];
afterEach(async () => {
  while (openAdapters.length > 0) {
    const a = openAdapters.pop()!;
    try {
      await a.close();
    } catch {
      // best-effort on the fake handle
    }
  }
});

function tempPath(label: string): string {
  return join(tmpDir, `${label}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.db`);
}

async function lazyAdapter(dbPath: string): Promise<TursoAdapterImpl> {
  const adapter = await TursoAdapterImpl.connect({ dbPath });
  openAdapters.push(adapter);
  return adapter;
}

describe('d4f8312e — unverified -tshm coordinator fails retryably and recovers', () => {
  it('EWalModeUnverified carries retryable:true and retry_after_ms:250', () => {
    const err = new EWalModeUnverified('/x/y.db');
    expect(err.code).toBe('E_WAL_MODE_UNVERIFIED');
    expect(err.retryable).toBe(true);
    expect(err.retry_after_ms).toBe(250);
  });

  it('a refused open surfaces EWalModeUnverified (retryable) and closes the handle it opened', async () => {
    const dbPath = tempPath('refuse');
    createTshmOnOpen = false;
    const closeSpy = vi.fn(async () => undefined);
    mockOpenTursoConnection.mockResolvedValue(makeFakeDb(closeSpy));

    const adapter = await lazyAdapter(dbPath);
    const thrown = await adapter.executeGet('SELECT 1').then(
      () => undefined,
      (e: unknown) => e,
    );

    expect(thrown).toBeInstanceOf(EWalModeUnverified);
    expect((thrown as EWalModeUnverified).retryable).toBe(true);
    expect((thrown as EWalModeUnverified).retry_after_ms).toBe(250);
    // The refused open must not leak its driver handle.
    expect(closeSpy).toHaveBeenCalledTimes(1);
  }, 15_000);

  it('bounded recovery: a sidecar that appears late (after the first poll window) is absorbed, not refused', async () => {
    const dbPath = tempPath('late');
    createTshmOnOpen = false;
    // First poll window is 5 x 100ms (~400ms of waiting); land the sidecar
    // after that window but inside the recovery re-poll.
    createTshmAfterMs = 700;
    mockOpenTursoConnection.mockResolvedValue(makeFakeDb());

    const adapter = await lazyAdapter(dbPath);
    await expect(adapter.executeGet('SELECT 1')).resolves.toBeDefined();
    expect(existsSync(dbPath + '-tshm')).toBe(true);
    expect(mockOpenTursoConnection).toHaveBeenCalledTimes(1);
  }, 15_000);

  it('a refusal does not wedge the adapter: the next op re-attempts a fresh open and succeeds once -tshm appears', async () => {
    const dbPath = tempPath('later');
    createTshmOnOpen = false;
    mockOpenTursoConnection.mockResolvedValue(makeFakeDb());

    const adapter = await lazyAdapter(dbPath);
    await expect(adapter.executeGet('SELECT 1')).rejects.toBeInstanceOf(EWalModeUnverified);
    expect(mockOpenTursoConnection).toHaveBeenCalledTimes(1);

    // The coordinator is now available (second open writes it).
    createTshmOnOpen = true;
    await expect(
      adapter.executeRun('CREATE TABLE IF NOT EXISTS t (a)'),
    ).resolves.toBeDefined();
    expect(mockOpenTursoConnection).toHaveBeenCalledTimes(2);
    expect(existsSync(dbPath + '-tshm')).toBe(true);

    // And it stays healthy afterwards (no re-open per op).
    await expect(adapter.executeGet('SELECT 1')).resolves.toBeDefined();
    expect(mockOpenTursoConnection).toHaveBeenCalledTimes(2);
  }, 20_000);
});
