/**
 * d5fc83c8 (G-2) — a clean exit must leave no dead-pid open marker behind, or the
 * NEXT opener reads `unclean_shutdown` and owes a full deep verify.
 *
 * Evidence (scratch store, real adapter, one process per case; markers are
 * `<leaseDir>/<token>.openmark`, written by `markStoreOpen`, cleared by `close()`):
 *   case                                 markers after close()   hasUncleanShutdown after exit
 *   open -> write -> close()             none                    false   (AC1: a clean one-shot exit
 *                                                                          closes the adapter and removes its marker)
 *   open -> release -> reconnect -> close()  none                false
 *   open -> POISON reconnect -> close()  1 STRANDED (the discarded    true   <- the defect (AC2)
 *                                         `fresh` adapter's own marker)
 *   open -> exit WITHOUT close()         1 (its own)             true    (a genuine unclean exit; correct)
 * The stranded marker is the reconnect's throwaway `fresh` adapter: `_openReal()`
 * wrote `<fresh token>.openmark`, and the non-released branch of `_reconnectBody`
 * released only fresh's LEASE entry. Poison reconnects are frequent on the
 * service (46 on 2026-10-15), so every clean stop afterwards looked like a crash.
 *
 * Failure mode guarded: AC1 -> a regression that stops close() clearing its marker;
 * AC2 -> a poison/release reconnect that strands the discarded adapter's marker.
 * Tier S (real adapter + real driver on a temp store, in process). Gap: none —
 * marker files and pid liveness are directly observable in process.
 * RED run (recorded; tree @a1ca7d8a, `npx nx test store-adapter -- reconnect-marker-strand`):
 *   d5fc83c8 AC2: AssertionError: expected [ 'e8668a64-2c7a-4560-90c6-18ae8bee907d.openmark' ] to deeply equal []
 * Legacy `-openmark` path: `markStoreOpen(canonicalDb, lease?.token)` can only see an undefined
 * token if `acquireStoreLease` returned null, but `_openReal` acquires the lease whenever
 * `canonicalDb !== undefined` (a failed acquire throws), and `markStoreOpen` itself no-ops
 * without a path — so the legacy shared marker is unreachable from this adapter.
 */
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TursoAdapterImpl } from '../turso-adapter.js';
import { hasUncleanShutdown } from '../preflight.js';
import { leaseDirPath } from '../store-lease.js';

const require = createRequire(import.meta.url);
const hasTurso = (() => {
  try {
    require.resolve('@tursodatabase/database');
    return true;
  } catch (err) {
    process.stderr.write(`[d5fc83c8 test] turso driver unavailable: ${String(err)}\n`);
    return false;
  }
})();
const tursoDescribe = hasTurso ? describe : describe.skip;

let tmpDir: string;
beforeAll(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'd5fc83c8-'));
});
afterAll(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});

function tempDb(label: string): string {
  return join(tmpDir, `${label}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.db`);
}

function markers(dbPath: string): string[] {
  try {
    return readdirSync(leaseDirPath(dbPath)).filter((n) => n.endsWith('.openmark'));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return []; // no lease dir yet = no markers
    throw err;
  }
}

async function openAndWrite(dbPath: string): Promise<TursoAdapterImpl> {
  const a = await TursoAdapterImpl.connect({ dbPath });
  await a.exec('CREATE TABLE t (id INTEGER PRIMARY KEY)');
  await a.executeRun('INSERT INTO t DEFAULT VALUES');
  return a;
}

tursoDescribe('d5fc83c8 — a clean exit leaves no dead-pid open marker', () => {
  it('d5fc83c8 AC1: open -> write -> close() leaves no marker and no unclean-shutdown signal', async () => {
    const dbPath = tempDb('ac1-clean');
    const a = await openAndWrite(dbPath);
    expect(markers(dbPath)).toHaveLength(1); // precondition: the session is marked open
    await a.close();
    expect(markers(dbPath)).toEqual([]);
    expect(hasUncleanShutdown(dbPath)).toBe(false);
  });

  it('d5fc83c8 AC1: open -> release -> reconnect -> close() leaves no marker', async () => {
    const dbPath = tempDb('ac1-release');
    const a = await openAndWrite(dbPath);
    expect(await a.releaseIdleConnection()).toBe(true);
    await a.executeGet('SELECT 1'); // reconnect (release path)
    await a.close();
    expect(markers(dbPath)).toEqual([]);
    expect(hasUncleanShutdown(dbPath)).toBe(false);
  });

  it('d5fc83c8 AC2: open -> POISON reconnect -> close() leaves no stranded marker', async () => {
    const dbPath = tempDb('ac2-poison');
    const a = await openAndWrite(dbPath);
    // The state `_markIfFatal` sets after `connection N is closed`.
    (a as unknown as { _poisoned: boolean })._poisoned = true;
    await a.executeGet('SELECT 1'); // poison reconnect: `fresh` is opened and discarded
    expect(a.connectionHealth).toBe('healthy');
    await a.close();
    expect(markers(dbPath)).toEqual([]);
    expect(hasUncleanShutdown(dbPath)).toBe(false);
  });
});
