/**
 * BL-97994b45 — a failed table must fail the migration.
 *
 * Before: per-table errors were recorded as `{ errored: true }` and the run still stamped
 * `_adapter_meta` on the partial target; `MigrationResult` had no verdict, so a caller (and the
 * migrate-store-to-turso.mjs CLI, which only looked at totalRows) saw success whenever any other
 * table copied rows.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { SqliteAdapterImpl } from '../sqlite-adapter.js';
import { migrateStore } from '../migration.js';

let tmpDir: string;
beforeAll(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'bl-97994b45-'));
});
afterAll(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});

async function seed(name: string) {
  const source = new SqliteAdapterImpl(join(tmpDir, `${name}-src.db`));
  const target = new SqliteAdapterImpl(join(tmpDir, `${name}-tgt.db`));
  await source.exec('CREATE TABLE good (id INTEGER PRIMARY KEY, v TEXT)');
  await source.exec('CREATE TABLE bad (id INTEGER PRIMARY KEY, v TEXT)');
  await source.executeRun('INSERT INTO good (v) VALUES (?)', ['a']);
  await source.executeRun('INSERT INTO bad (v) VALUES (?)', ['b']);
  return { source, target };
}

describe('BL-97994b45: migrateStore verdict', () => {
  it('[BL-97994b45] one errored table makes result.ok false and names it in failedTables', async () => {
    const { source, target } = await seed('fail');
    try {
      const result = await migrateStore(source, target, {
        columnTransforms: {
          bad: {
            v: () => {
              throw new Error('boom');
            },
          },
        },
      });
      expect(result.tables['bad']?.errored).toBe(true);
      expect(result.totalRows).toBeGreaterThan(0); // another table DID copy rows
      expect(result.ok).toBe(false);
      expect(result.failedTables).toEqual(['bad']);
    } finally {
      await source.close();
      await target.close();
    }
  });

  it('[BL-97994b45] a partial target is not stamped as migrated', async () => {
    const { source, target } = await seed('nostamp');
    try {
      await migrateStore(source, target, {
        columnTransforms: { bad: { v: () => { throw new Error('boom'); } } },
      });
      const stamp = await target.executeAll(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='_adapter_meta'",
      );
      if (stamp.rows.length > 0) {
        const rows = await target.executeAll("SELECT key FROM _adapter_meta WHERE key LIKE 'migrated_from%'");
        expect(rows.rows).toEqual([]);
      }
    } finally {
      await source.close();
      await target.close();
    }
  });

  it('[BL-97994b45] a clean migration is ok with no failedTables', async () => {
    const { source, target } = await seed('clean');
    try {
      const result = await migrateStore(source, target);
      expect(result.ok).toBe(true);
      expect(result.failedTables).toEqual([]);
    } finally {
      await source.close();
      await target.close();
    }
  });
});
