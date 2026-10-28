/**
 * enrich-tick-child-lost.64250247.spec.ts
 *
 * Failure mode: a full clustering pass whose isolated child was killed on
 * timeout or crashed never ran its own `catch`, so `cluster.last_full_pass`
 * stayed at the previous attempt's `ok` — the tick never told the ledger.
 * Tier: S. The isolated child boundary (`runEnrichIsolatedGated`) is mocked and
 * the mock plays the child-loss by invoking the `onChildLost` hook the tick
 * passed, exactly as enrich-isolation.ts does; real temp sqlite store + ledger.
 * Gap: no real forked child is killed here (that half is covered in
 * memory-core's enrich-isolation-lost-child.64250247.spec.ts).
 * Item: K2 64250247 AC1/AC2/AC3. Risk map: runEnrichPassOnDb hook wiring,
 * enrichChildLostHooks (ledger write, failure tracing).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const { gatedMock } = vi.hoisted(() => ({ gatedMock: vi.fn() }));

vi.mock('@adhd/sox-memory-core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@adhd/sox-memory-core')>();
  return { ...actual, runEnrichIsolatedGated: gatedMock };
});

import {
  clusterStore, closeCachedAdapter, getDb, memoryWrite, readClusterPassLedger,
  type EnrichChildLostInfo, type EnrichIsolationHooks,
} from '@adhd/sox-memory-core';
import type { StoreAdapter } from '@adhd/sox-store-adapter';
import { handleToolCall, runEnrichPassOnDb, enrichChildLostHooks, _resetFullPassDegradedForTest } from './index.js';

const cleanups: Array<() => void> = [];
function tmpStore(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'bl64250247-'));
  cleanups.push(() => fs.rmSync(d, { recursive: true, force: true }));
  return path.join(d, 'store.db');
}
const BASE = {
  communities_upserted: 0, member_of_edges: 0, importance_updated: 0,
  relates_to_edges: 0, topics_backfilled: 0, legacy_nodes_stamped: 0,
  embed_model_backfilled: 0, incremental_joined: 0, cluster_pass_skipped: false,
};

async function seedOkLedger(adapter: StoreAdapter): Promise<void> {
  for (const c of [
    'Alpha widget factory pipeline module orchestration handoff review notes one.',
    'Alpha widget factory pipeline module orchestration handoff review notes two.',
    'Zephyr quokka bagpipe lighthouse tundra marmalade unrelated topic entirely apples.',
  ]) {
    const r = await memoryWrite(adapter, { content: c, project_path: '/test/lost' });
    if ('code' in r) throw new Error(`memoryWrite failed: ${JSON.stringify(r)}`);
  }
  await clusterStore(adapter, { threshold: 0.95 });
}
async function requestFullPass(dbPath: string): Promise<void> {
  await handleToolCall('memory_curate', { db_path: dbPath, op: 'recluster' });
}
const lost = (over: Partial<EnrichChildLostInfo> = {}): EnrichChildLostInfo => ({
  dbPath: 'x', fullPass: true, startedAtMs: Date.now() - 50, cause: 'timeout', detail: 'timeout', ...over,
});

beforeEach(() => { gatedMock.mockReset(); _resetFullPassDegradedForTest(); });
afterEach(() => { for (const c of cleanups.splice(0)) c(); });

describe('64250247 enrich tick wires onChildLost to the cluster ledger', () => {
  it('64250247 AC1: a full pass whose child is lost on timeout leaves a ledger row that is not ok', async () => {
    const dbPath = tmpStore();
    const adapter = await getDb(dbPath);
    await seedOkLedger(adapter);
    expect((await readClusterPassLedger(adapter))?.outcome).toBe('ok');
    await requestFullPass(dbPath);
    let hookDone: Promise<void> = Promise.resolve();
    gatedMock.mockImplementation(async (...args: unknown[]) => {
      const hooks = args[5] as EnrichIsolationHooks | undefined;
      // The tick must hand the isolation boundary a hook; without it the loss is silent.
      expect(hooks?.onChildLost).toBeTypeOf('function');
      hookDone = Promise.resolve(hooks?.onChildLost?.(lost({ dbPath })));
      return { ok: false, error: 'timeout' };
    });
    await runEnrichPassOnDb(adapter, dbPath, { acquireHealSlot: false });
    await hookDone;
    expect(gatedMock.mock.calls[0]![1]).toMatchObject({ incrementalCluster: false });
    const after = await readClusterPassLedger(adapter);
    expect(after?.outcome).not.toBe('ok');
    expect(after?.outcome).toBe('failed');
    expect(after?.detail).toContain('timeout');
    await closeCachedAdapter(dbPath);
  });

  it('64250247 AC2: a normal full pass leaves the ledger untouched by the hook', async () => {
    const dbPath = tmpStore();
    const adapter = await getDb(dbPath);
    await seedOkLedger(adapter);
    const before = await readClusterPassLedger(adapter);
    await requestFullPass(dbPath);
    gatedMock.mockResolvedValue({ ok: true, result: { ...BASE } });
    await runEnrichPassOnDb(adapter, dbPath, { acquireHealSlot: false });
    expect(gatedMock).toHaveBeenCalled();
    expect(await readClusterPassLedger(adapter)).toEqual(before);
    await closeCachedAdapter(dbPath);
  });

  it('64250247 AC2: an incremental child loss does not touch the full-pass ledger', async () => {
    const dbPath = tmpStore();
    const adapter = await getDb(dbPath);
    await seedOkLedger(adapter);
    const before = await readClusterPassLedger(adapter);
    await enrichChildLostHooks(adapter).onChildLost?.(lost({ fullPass: false }));
    expect(await readClusterPassLedger(adapter)).toEqual(before);
    await closeCachedAdapter(dbPath);
  });

  it('64250247 AC3: a failing ledger write is traced and never thrown', async () => {
    const broken = { executeRun: () => { throw new Error('injected: ledger down'); } } as unknown as StoreAdapter;
    const hooks = enrichChildLostHooks(broken);
    await expect(Promise.resolve(hooks.onChildLost?.(lost()))).resolves.toBeUndefined();
  });
});
