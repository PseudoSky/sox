/**
 * 4b8aa1eb AC2 (second adoption site) — `withConnectionClosedForRepair` also opens a
 * throwaway `fresh` adapter and adopts its connection (`this.db = fresh.db`). It
 * never cancelled `fresh`'s self-armed idle-flush, so `idle_window_ms` after a
 * repair the discarded instance released the connection `this` was serving from.
 *
 * Failure mode guarded: a repair reopen whose discarded `fresh` adapter closes the
 * adopted connection (-> `connection N is closed` -> `connection.poisoned`).
 * Tier S (real adapter and driver, temp store). Gap: none.
 * Red evidence: see the report (recorded against a1ca7d8a before the fix).
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { log } from '@adhd/sox-telemetry';
import { TursoAdapterImpl } from '../turso-adapter.js';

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
type OpenReal = (...args: unknown[]) => Promise<TursoAdapterImpl>;

let tmpDir: string;
beforeAll(() => {
  tmpDir = mkdtempSync(join(tmpdir(), '4b8aa1eb-repair-'));
});
afterAll(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});
afterEach(() => {
  vi.restoreAllMocks();
});

tursoDescribe('4b8aa1eb AC2 — the repair reopen\'s discarded `fresh` adapter is inert', () => {
  it('4b8aa1eb AC2: the connection adopted by withConnectionClosedForRepair survives past the idle window', async () => {
    const dbPath = join(tmpDir, `repair-${Date.now()}.db`);
    const a = await TursoAdapterImpl.connect({ dbPath, idleFlushMs: IDLE_MS });
    await a.exec('CREATE TABLE t (id INTEGER PRIMARY KEY)');
    const freshes: TursoAdapterImpl[] = [];
    const statics = TursoAdapterImpl as unknown as { _openReal: OpenReal };
    const realOpen = statics._openReal.bind(TursoAdapterImpl);
    vi.spyOn(statics, '_openReal').mockImplementation(async (...args: unknown[]) => {
      const fresh = await realOpen(...args);
      freshes.push(fresh);
      return fresh;
    });
    const errors = vi.spyOn(log, 'error');

    await a.withConnectionClosedForRepair(async () => undefined);
    expect(freshes).toHaveLength(1);

    // Keep the survivor busy past several idle windows so ITS idle flush can
    // never mask a foreign release of its connection.
    const failures: string[] = [];
    const deadline = Date.now() + IDLE_MS * 5;
    while (Date.now() < deadline) {
      try {
        await a.executeGet('SELECT 1 AS x');
      } catch (err) {
        failures.push(err instanceof Error ? err.message : String(err));
      }
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(failures).toEqual([]);
    expect(errors.mock.calls.filter(([e]) => e === 'store_adapter.turso.connection.poisoned')).toEqual([]);
    expect(a.connectionHealth).toBe('healthy');
    await a.close();
  }, 30_000);
});
