/**
 * enrich-batch-skip-kind.579ce183.spec.ts — regression for backlog item 579ce183.
 *
 * `runBatchEnrich` must type a skipped cluster step as idle-eligible
 * (`cluster_skip_kind: 'incremental_deferred'`) ONLY when the incremental join
 * actually ran and admitted nothing. The degenerate-cluster guard (retries
 * exhausted) is unfinished work: it must stay untyped so `isIdleBatchResult`
 * keeps the idle-tick gate disarmed. These tests drive the REAL runBatchEnrich
 * (clusterStore is the only mock) so deleting or mis-scoping the assignment in
 * enrich-batch.ts fails here, not just in the hand-built idle-gate fixtures.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const clusterSpy = vi.hoisted(() => vi.fn());
vi.mock('./cluster.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./cluster.js')>();
  return { ...actual, clusterStore: clusterSpy };
});

import { openDb } from './db.js';
import { runBatchEnrich } from './enrich-batch.js';
import { isIdleBatchResult } from './enrich-isolation.js';
import type { StoreAdapter } from '@adhd/sox-store-adapter';

let dir: string;
let adapter: StoreAdapter;

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'enrich-skip-kind-'));
  adapter = await openDb(path.join(dir, 'm.db'));
  clusterSpy.mockReset();
});
afterEach(async () => {
  await adapter.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('579ce183: cluster_skip_kind is set only for a genuine incremental deferral', () => {
  it('incremental join ran and admitted nothing → typed incremental_deferred, pass is idle', async () => {
    clusterSpy.mockResolvedValue({ clusters: [], full_pass: false, incremental_joined: 0 });
    const r = await runBatchEnrich(adapter, { incrementalCluster: true });
    expect(r.cluster_pass_skipped).toBe(true);
    expect(r.cluster_skip_kind).toBe('incremental_deferred');
    expect(isIdleBatchResult(r)).toBe(true);
  });

  it('degenerate-cluster guard exhausted → NOT typed, pass is busy', async () => {
    // incremental_joined undefined is exactly how the guard-exhausted result differs.
    clusterSpy.mockResolvedValue({ clusters: [], full_pass: false });
    const r = await runBatchEnrich(adapter, { incrementalCluster: false });
    expect(r.cluster_pass_skipped).toBe(true);
    expect(r.cluster_skip_reason).toContain('degenerate-cluster guard');
    expect(r.cluster_skip_kind).toBeUndefined();
    expect(isIdleBatchResult(r)).toBe(false);
  });
});
