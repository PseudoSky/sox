/**
 * d5fc83c8 AC3 — `warnIfStaleSidecar` swallowed every stat/report error in an
 * empty `catch {}`, violating the repo rule that every catch is traced.
 *
 * Failure mode guarded: the probe fails (absent sidecar, unreadable path, throwing
 * sink) and leaves no trace anywhere. Tier S (real fs, real function; only the
 * telemetry `log` is spied). Gap: none. Behavior kept: it never throws.
 * RED run (recorded; integrity.ts restored to HEAD~ with the empty catch):
 *   both tests: AssertionError: expected undefined to match object { db_path, code }
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { log } from '@adhd/sox-telemetry';
import { warnIfStaleSidecar } from '../integrity.js';

let tmpDir: string;
beforeAll(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'd5fc83c8-sidecar-'));
});
afterAll(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe('d5fc83c8 AC3 — warnIfStaleSidecar traces its catch', () => {
  it('d5fc83c8 AC3: an absent -wal is traced at debug (expected case) and never throws', () => {
    const debug = vi.spyOn(log, 'debug');
    const warn = vi.spyOn(log, 'warn');
    const dbPath = join(tmpDir, 'absent.db');
    expect(() => warnIfStaleSidecar(dbPath)).not.toThrow();
    const hit = debug.mock.calls.find(([e]) => e === 'store_adapter.integrity.stale_sidecar_probe_absent');
    expect(hit?.[1]).toMatchObject({ db_path: dbPath, code: 'ENOENT' });
    expect(warn.mock.calls.filter(([e]) => e === 'store_adapter.integrity.stale_sidecar_probe_failed')).toEqual([]);
  });

  it('d5fc83c8 AC3: a non-ENOENT stat failure is traced at warn and never throws', () => {
    const warn = vi.spyOn(log, 'warn');
    const notADir = join(tmpDir, 'plain-file');
    writeFileSync(notADir, 'x');
    const dbPath = join(notADir, 'store.db'); // `<file>/store.db-wal` -> ENOTDIR
    expect(() => warnIfStaleSidecar(dbPath)).not.toThrow();
    const hit = warn.mock.calls.find(([e]) => e === 'store_adapter.integrity.stale_sidecar_probe_failed');
    expect(hit?.[1]).toMatchObject({ db_path: dbPath, code: 'ENOTDIR' });
  });
});
