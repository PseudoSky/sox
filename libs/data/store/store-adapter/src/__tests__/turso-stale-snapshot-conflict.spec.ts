/**
 * A deferred transaction that reads, loses the race to another connection's
 * commit, then writes gets "Database snapshot is stale. You must rollback and
 * retry the whole transaction." That is SQLite's BUSY_SNAPSHOT: callers that
 * retry concurrent conflicts must recognise it, or the write is reported as a
 * permanent I/O failure.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { isBusyError, isConcurrentConflict } from '../errors.js';
import { TursoAdapterImpl } from '../turso-adapter.js';

describe('a stale snapshot from the real driver', () => {
  it('is a concurrent conflict, not a plain busy', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'stale-snapshot-'));
    const db = join(dir, 's.db');
    const a = await TursoAdapterImpl.connect({ dbPath: db });
    const b = await TursoAdapterImpl.connect({ dbPath: db });
    try {
      await a.executeRun('CREATE TABLE t (id INTEGER PRIMARY KEY, v INTEGER)');
      await a.executeRun('INSERT INTO t (id, v) VALUES (1, 0)');
      const error = await a
        .transaction(async (tx) => {
          await tx.executeGet('SELECT v FROM t WHERE id = 1');
          await b.executeRun('UPDATE t SET v = 10 WHERE id = 1');
          await tx.executeRun('UPDATE t SET v = 1 WHERE id = 1');
        })
        .then(
          () => undefined,
          (e: unknown) => e,
        );
      expect(String((error as Error | undefined)?.message)).toContain('snapshot is stale');
      expect(isConcurrentConflict(error)).toBe(true);
      expect(isBusyError(error)).toBe(false);
    } finally {
      await a.close();
      await b.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
