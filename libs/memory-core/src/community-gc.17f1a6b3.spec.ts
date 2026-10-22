/**
 * community-gc.17f1a6b3.spec.ts — F1 (backlog 17f1a6b3).
 *
 * Failure mode: `memory_invalidate` closes the member episode and its MEMBER_OF
 * edge but never touches the community node, so `meta.member_count` (which
 * `memory_get_community` reports verbatim) stays at the pre-invalidate value:
 * the live store showed 15 listed members and member_count 16.
 *
 * Tier: S. Real sqlite file via openDb, the real `memoryInvalidate` path (which
 * runs `gcOrphanedCommunityState`), deterministic feature-hash embeddings from
 * vitest.setup.ts. Nothing mocked. Gap statement: the memory-server handler
 * (memory-server/src/index.ts, out of this bucket's scope) is not driven; AC3
 * reads `node.meta` and parses it exactly as that handler does
 * (`JSON.parse(meta).member_count`), so what it asserts is the value the tool
 * returns.
 *
 * Rule the fix documents (community-gc.ts): every live community the episode
 * belonged to has its stored count recomputed from live MEMBER_OF edges; a
 * community left with 1 live member stays live with count 1; one left with 0
 * live members is invalidated (global scope) and reads 0, never negative.
 *
 * Red run (recorded 2026-10-21, worktree k-k2): fault seeded by neutralising the
 * step-1b UPDATE in gcOrphanedCommunityState (restored byte-identical, cmp).
 *   Command: npx nx test memory-core -- libs/memory-core/src/community-gc.17f1a6b3.spec.ts
 *   Exit 1, 4 failed / 1 passed: AC1 `expected 3 to be 2`; AC2 below-2
 *   `expected 3 to be 1`; AC2 all-invalidated `expected 3 to be +0`; AC3
 *   `expected 9 to be 2` (the stale/drifted count survives). The no-community
 *   test stays green by design.
 *
 * Light risk map:
 *  - count equals live edges after invalidate ... AC1
 *  - below-2 and all-invalidated, never negative . AC2 tests 2, 3
 *  - handler-visible count refreshed ............ AC3
 *  - join counter still fires after a refresh ... AC-050 sibling (membercount spec)
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { StoreAdapter } from '@adhd/sox-store-adapter';
import { openDb } from './db.js';
import { memoryWrite, memoryInvalidate } from './write.js';
import { runBatchEnrich } from './enrich-batch.js';

let priorAdapterEnv: string | undefined;
beforeEach(() => {
  priorAdapterEnv = process.env['STORE_ADAPTER'];
  process.env['STORE_ADAPTER'] = 'sqlite';
});
afterEach(() => {
  if (priorAdapterEnv === undefined) delete process.env['STORE_ADAPTER'];
  else process.env['STORE_ADAPTER'] = priorAdapterEnv;
});

const alpha = (w: string): string =>
  `Alpha widget factory pipeline module orchestration handoff review notes ${w}.`;
const SEED = ['one', 'two', 'three'].map(alpha);
const DISTRACTORS = [
  'Zephyr quokka bagpipe lighthouse tundra marmalade unrelated topic entirely apples.',
  'Xylophone crimson velvet asteroid marmot glacier ukulele unrelated content bananas.',
  'Trombone violet asteroid canyon marimba penguin unrelated subject matter cherries.',
  'Yonder crimson bramble otter waffle iguana completely different subject dates.',
];

async function writeAll(adapter: StoreAdapter, contents: string[]): Promise<string[]> {
  const uids: string[] = [];
  for (const content of contents) {
    const r = await memoryWrite(adapter, { content, project_path: '/test/17f1a6b3' });
    if ('code' in r) throw new Error(`memoryWrite failed: ${JSON.stringify(r)}`);
    uids.push(r.episode_uid);
  }
  return uids;
}

async function withStore(fn: (adapter: StoreAdapter) => Promise<void>): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mem-17f1a6b3-'));
  try {
    const adapter = await openDb(path.join(dir, 't.db'));
    try {
      await fn(adapter);
    } finally {
      await adapter.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** Seed community of 3 (+4 distractors), returns the member uids and community rowid. */
async function setup(adapter: StoreAdapter): Promise<{ members: string[]; community: number }> {
  const members = await writeAll(adapter, SEED);
  await writeAll(adapter, DISTRACTORS);
  await runBatchEnrich(adapter, { incrementalCluster: false, storeKey: '17f1a6b3-store' });
  const c = await adapter.executeGet<{ rowid: number }>(
    `SELECT n.rowid AS rowid FROM node n
      WHERE n.kind = 'community' AND n.t_invalid IS NULL
        AND (SELECT COUNT(*) FROM edge e
              WHERE e.dst = n.rowid AND e.rel = 'MEMBER_OF' AND e.t_invalid IS NULL) = ?`,
    [SEED.length],
  );
  if (!c) throw new Error('setup: seed community not materialized');
  return { members, community: c.rowid };
}

interface CommunityState {
  stored: number | null;
  live: number;
  invalidated: boolean;
}

async function state(adapter: StoreAdapter, community: number): Promise<CommunityState> {
  const row = await adapter.executeGet<{ meta: string | null; t_invalid: string | null }>(
    `SELECT meta, t_invalid FROM node WHERE rowid = ?`,
    [community],
  );
  const live = await adapter.executeGet<{ cnt: number }>(
    `SELECT COUNT(*) AS cnt FROM edge WHERE dst = ? AND rel = 'MEMBER_OF' AND t_invalid IS NULL`,
    [community],
  );
  // Parsed exactly as memory-server's memory_get_community handler does.
  const meta = row?.meta ? (JSON.parse(row.meta) as { member_count?: number }) : {};
  return {
    stored: typeof meta.member_count === 'number' ? meta.member_count : null,
    live: live?.cnt ?? 0,
    invalidated: row?.t_invalid != null,
  };
}

async function invalidate(adapter: StoreAdapter, uid: string): Promise<void> {
  const r = await memoryInvalidate(adapter, { claim_uid: uid, reason: '17f1a6b3 test' });
  if ('code' in r) throw new Error(`memoryInvalidate failed: ${JSON.stringify(r)}`);
}

describe('17f1a6b3 memory_invalidate refreshes the stored member_count of the communities the episode belonged to', () => {
  it('17f1a6b3 AC1: invalidating a member leaves member_count equal to the live MEMBER_OF edge count', async () => {
    await withStore(async (adapter) => {
      const { members, community } = await setup(adapter);
      expect((await state(adapter, community)).stored).toBe(SEED.length);

      await invalidate(adapter, members[0]!);

      const after = await state(adapter, community);
      expect(after.live).toBe(SEED.length - 1);
      // Pre-fix this stayed at SEED.length (stale); see the red run in the header.
      expect(after.stored).toBe(after.live);
      expect(after.invalidated).toBe(false);
    });
  });

  it('17f1a6b3 AC2: a community that falls below 2 live members stays live with its true count (1), never stale or negative', async () => {
    await withStore(async (adapter) => {
      const { members, community } = await setup(adapter);
      await invalidate(adapter, members[0]!);
      await invalidate(adapter, members[1]!);

      const after = await state(adapter, community);
      expect(after.live).toBe(1);
      expect(after.stored).toBe(1);
      expect(after.stored).toBeGreaterThanOrEqual(0);
      expect(after.invalidated).toBe(false);
    });
  });

  it('17f1a6b3 AC2: a community whose members are all invalidated is invalidated and reads 0, never negative', async () => {
    await withStore(async (adapter) => {
      const { members, community } = await setup(adapter);
      for (const uid of members) await invalidate(adapter, uid);

      const after = await state(adapter, community);
      expect(after.live).toBe(0);
      expect(after.stored).toBe(0);
      expect(after.invalidated).toBe(true);
    });
  });

  it('17f1a6b3 AC3: the count the get_community handler reads is the refreshed live count, and drift from before converges', async () => {
    await withStore(async (adapter) => {
      const { members, community } = await setup(adapter);
      // Reproduce the live-store drift (count 16, 15 listed): stored count ahead of live.
      await adapter.executeRun(
        `UPDATE node SET meta = json_set(COALESCE(meta, '{}'), '$.member_count', 9) WHERE rowid = ?`,
        [community],
      );
      await invalidate(adapter, members[2]!);

      const after = await state(adapter, community);
      expect(after.stored).toBe(SEED.length - 1);
      expect(after.stored).toBe(after.live);
    });
  });

  it('17f1a6b3 AC1: invalidating an episode with no community leaves every community count untouched', async () => {
    await withStore(async (adapter) => {
      const { community } = await setup(adapter);
      const [loner] = await writeAll(adapter, [
        'Quasar nimbus harpsichord tessellate fjord obsidian wholly orthogonal subject kumquats.',
      ]);
      await invalidate(adapter, loner!);
      const after = await state(adapter, community);
      expect(after.stored).toBe(SEED.length);
      expect(after.live).toBe(SEED.length);
    });
  });
});
