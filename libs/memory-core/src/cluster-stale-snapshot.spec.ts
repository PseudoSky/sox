/**
 * A full pass materialises its partition in one transaction that reads before it
 * writes. If that transaction is deferred and another connection commits between
 * the read and the first write, Turso fails the write with "Database snapshot is
 * stale" and the whole pass is lost. The transaction must hold the write lock
 * from the start, so the other writer is the one that waits or retries.
 *
 * Tier: S. Real turso files, two real connections, deterministic embeddings.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { StoreAdapter } from '@adhd/sox-store-adapter';
import { clusterStore, clusterSubset } from './cluster.js';
import { openDb } from './db.js';
import { memoryWrite } from './write.js';

let dir: string;
let priorAdapterEnv: string | undefined;
beforeEach(() => {
  priorAdapterEnv = process.env['STORE_ADAPTER'];
  process.env['STORE_ADAPTER'] = 'turso';
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cluster-stale-'));
});
afterEach(() => {
  if (priorAdapterEnv === undefined) delete process.env['STORE_ADAPTER'];
  else process.env['STORE_ADAPTER'] = priorAdapterEnv;
  fs.rmSync(dir, { recursive: true, force: true });
});

const alpha = (w: string): string =>
  `Alpha widget factory pipeline module orchestration handoff review notes ${w}.`;

/** Unrelated episodes, so the three alike ones form one cluster among others. */
const DISTRACTORS = [
  'Zephyr quokka bagpipe lighthouse tundra marmalade unrelated topic entirely apples.',
  'Xylophone crimson velvet asteroid marmot glacier ukulele unrelated content bananas.',
  'Trombone violet asteroid canyon marimba penguin unrelated subject matter cherries.',
  'Yonder crimson bramble otter waffle iguana completely different subject dates.',
];

/**
 * Seed a real turso store, run `pass` against it, and commit from a second
 * connection right after the pass's first community lookup.
 */
async function raceAgainstCommitter(
  pass: (adapter: StoreAdapter) => Promise<{ clusters: unknown[] }>,
): Promise<void> {
  const dbPath = path.join(dir, 't.db');
  const { TursoAdapterImpl, isConcurrentConflict } = await import('@adhd/sox-store-adapter');
  const adapter = await openDb(dbPath);
  const other = await TursoAdapterImpl.connect({ dbPath });
  try {
    for (const content of [...['one', 'two', 'three'].map(alpha), ...DISTRACTORS]) {
      const written = await memoryWrite(adapter, {
        content,
        project_path: '/test/stale-snapshot',
      });
      if ('code' in written) throw new Error(`memoryWrite failed: ${JSON.stringify(written)}`);
    }
    await other.executeRun('CREATE TABLE concurrent_writer (n INTEGER)');

    let attempted = false;
    let rejected: unknown;
    // Delegates everything to the real adapter; the one addition is the commit.
    const racing: StoreAdapter = new Proxy(adapter, {
      get(target, prop) {
        if (prop === 'executeGet') {
          return async (sql: string, args?: unknown[]) => {
            const row = await target.executeGet(sql, args);
            if (!attempted && sql.startsWith('SELECT rowid FROM node WHERE uid')) {
              attempted = true;
              await other
                .executeRun('INSERT INTO concurrent_writer (n) VALUES (1)')
                .catch((err: unknown) => {
                  rejected = err;
                });
            }
            return row;
          };
        }
        const value = Reflect.get(target, prop, target) as unknown;
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });

    const result = await pass(racing);

    expect(attempted, 'the second writer never ran, so nothing was raced').toBe(true);
    expect(result.clusters.length).toBeGreaterThan(0);
    const communities = await adapter.executeGet<{ cnt: number }>(
      `SELECT COUNT(*) AS cnt FROM node WHERE kind = 'community' AND t_invalid IS NULL`,
    );
    expect(communities?.cnt).toBe(result.clusters.length);
    // The loser is the other writer, with an error its retry loop recognises.
    expect(isConcurrentConflict(rejected)).toBe(true);
  } finally {
    await other.close();
    await adapter.close();
  }
}

describe('community materialisation against a concurrent committer', () => {
  it('clusterStore writes the global partition', async () => {
    await raceAgainstCommitter((adapter) => clusterStore(adapter, { threshold: 0.87 }));
  });

  it('clusterSubset writes a persisted lens', async () => {
    await raceAgainstCommitter((adapter) =>
      clusterSubset(adapter, {
        restrict: { sql: " AND n.kind = 'episode'", params: [] },
        threshold: 0.87,
        persist: true,
      }),
    );
  });
});
