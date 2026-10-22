/**
 * cluster-join-batch-event.049aa94e.spec.ts — backlog 049aa94e (F4), plan k-chain.
 *
 * Failure mode: an incremental join batch leaves no structured outcome in any
 * log. `cluster.pass` carries `incremental_joined` but not communities touched or
 * duration, and the live-service log (the substrate sink of the memory-server
 * parent) never sees a `cluster.*` line at all, because clustering runs in a
 * forked enrich child and memory-core's own `log` writes to a separate file.
 * Fix: `cluster.join.batch` is emitted per incremental pass (episodes_joined taken
 * from the existing `incremental_joined`, communities_touched, duration_ms), and the
 * parent re-emits it through the @adhd/sox-telemetry substrate when the child's
 * result arrives, so it lands in the live-service log.
 *
 * Tier: S. Real sqlite files via openDb (deterministic feature-hash embeddings from
 * vitest.setup.ts); the isolation test forks a real stub child process over real
 * IPC and initialises the real substrate sink in a temp dir. Nothing is mocked.
 * Gap: the real memory-server process and its live-service file are not started;
 * the substrate sink under test is the same `initTelemetry({ logSink: 'file' })`
 * path the server uses, pointed at a temp dir.
 *
 * Cited items: 049aa94e AC1 (one structured event per join batch, visible in the
 * live-service log), 049aa94e AC2 (test asserts the event fields on a join).
 *
 * Red run (recorded 2026-10-22, worktree k-f34, against the unmodified cluster.ts,
 * enrich-batch.ts and enrich-isolation.ts):
 *   Command: npx nx test memory-core -- libs/memory-core/src/cluster-join-batch-event.049aa94e.spec.ts
 *   Exit 1; 4 failed / 1 passed. cluster.join.batch is never emitted:
 *   - AC2 test 1: `AssertionError: expected [] to have a length of 1 but got +0`
 *   - AC2 test 2: `expected undefined to be 1` (no event, so no episodes_joined)
 *   - AC1 test 3: `expected [] to have a length of 1 but got +0` (substrate sink empty)
 *   - AC1 test 5: `expected undefined to deeply equal { episodes_joined: 1, ... }`
 *   The no-join-no-event test passes by design (it pins the absence). The duration
 *   test was added after this run with its own seeded fault below.
 * Seeded faults against the fix (cluster.ts restored byte-identical, cmp, each time):
 *   - `communities_touched: joinedThisPass.size` replaced by `0`: exit 1, 2 failed
 *     (AC2 test 1 and AC1 test 5, `expected 0 to be 1`).
 *   - `duration_ms` fixed at 0 is caught by the injected-clock test (`expected 0 to be 40`).
 *
 * Light risk map:
 *  - one event per join batch with the three fields .... 049aa94e AC2 tests 1, 2
 *  - episodes_joined reuses incremental_joined ......... 049aa94e AC2 test 2
 *  - the event reaches the substrate (live) sink ....... 049aa94e AC1 tests 3, 4
 *  - a pass that never ran the join emits nothing ...... 049aa94e AC1 test 5
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { StoreAdapter } from '@adhd/sox-store-adapter';
import { initTelemetry, _resetTelemetryForTest as _resetSubstrateForTest } from '@adhd/sox-telemetry';
import { openDb } from './db.js';
import { memoryWrite } from './write.js';
import { clusterStore } from './cluster.js';
import { runBatchEnrich } from './enrich-batch.js';
import { runEnrichIsolated, _setEnrichHostForkResolverForTest } from './enrich-isolation.js';
import { _resetTelemetryForTest, _flushTelemetryForTest, currentLogFilePath } from './telemetry.js';
import { _resetClusterMetricsForTest } from './cluster-metrics.js';

const priorEnv: Record<string, string | undefined> = {};
const tmpDirs: string[] = [];

function tmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

beforeEach(() => {
  for (const k of ['STORE_ADAPTER', 'SOX_MEMORY_LOG_DIR']) priorEnv[k] = process.env[k];
  process.env['STORE_ADAPTER'] = 'sqlite';
  process.env['SOX_MEMORY_LOG_DIR'] = tmpDir('mem-join-log-');
  _resetTelemetryForTest();
  _resetClusterMetricsForTest();
});

afterEach(() => {
  _setEnrichHostForkResolverForTest(null);
  _resetSubstrateForTest();
  _resetTelemetryForTest();
  for (const [k, v] of Object.entries(priorEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

const GROUP_A = [
  'Alpha widget factory pipeline module orchestration handoff review notes one.',
  'Alpha widget factory pipeline module orchestration handoff review notes two.',
  'Alpha widget factory pipeline module orchestration handoff review notes three.',
];
const GROUP_A_NEW = 'Alpha widget factory pipeline module orchestration handoff review notes four.';
const DISTRACTORS = [
  'Zephyr quokka bagpipe lighthouse tundra marmalade unrelated topic entirely apples.',
  'Xylophone crimson velvet asteroid marmot glacier ukulele unrelated content bananas.',
  'Trombone violet asteroid canyon marimba penguin unrelated subject matter cherries.',
  'Yonder crimson bramble otter waffle iguana completely different subject dates.',
];

async function writeAll(adapter: StoreAdapter, contents: string[]): Promise<void> {
  for (const content of contents) {
    const r = await memoryWrite(adapter, { content, project_path: '/test/join-batch' });
    if ('code' in r) throw new Error(`memoryWrite failed: ${JSON.stringify(r)}`);
  }
}

function readLines(file: string | null): Array<Record<string, unknown>> {
  if (file === null || !fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

async function seedCommunity(adapter: StoreAdapter): Promise<void> {
  await writeAll(adapter, GROUP_A);
  await writeAll(adapter, DISTRACTORS);
  const full = await runBatchEnrich(adapter, { incrementalCluster: false });
  expect(full.communities_upserted).toBeGreaterThanOrEqual(1);
}

describe('049aa94e AC2: one structured join event per incremental batch', () => {
  it('049aa94e AC2: an incremental join over a seeded episode emits exactly one cluster.join.batch with the three fields', async () => {
    const adapter = await openDb(path.join(tmpDir('mem-join-db-'), 't.db'));
    await seedCommunity(adapter);
    await writeAll(adapter, [GROUP_A_NEW]);
    await _flushTelemetryForTest();
    const before = readLines(currentLogFilePath()).filter((l) => l['event'] === 'cluster.join.batch').length;
    expect(before).toBe(0);

    await clusterStore(adapter, { incrementalOnly: true, storeKey: 'join-batch-test' });
    await _flushTelemetryForTest();

    const events = readLines(currentLogFilePath()).filter((l) => l['event'] === 'cluster.join.batch');
    expect(events).toHaveLength(1);
    const ev = events[0]!;
    expect(ev['store_key']).toBe('join-batch-test');
    expect(ev['episodes_joined']).toBe(1);
    expect(ev['communities_touched']).toBe(1);
    expect(typeof ev['duration_ms']).toBe('number');
    expect(ev['duration_ms'] as number).toBeGreaterThanOrEqual(0);
    await adapter.close();
  });

  it('049aa94e AC2: duration_ms is the join wall time on the pass clock', async () => {
    const adapter = await openDb(path.join(tmpDir('mem-join-db-'), 't.db'));
    await seedCommunity(adapter);
    await writeAll(adapter, [GROUP_A_NEW]);
    let t = 1000;
    const result = await clusterStore(adapter, { incrementalOnly: true, now: () => (t += 40) });
    expect(result.incremental_join?.duration_ms).toBe(40);
    await adapter.close();
  });

  it('049aa94e AC2: episodes_joined is the existing incremental_joined, not a second counter', async () => {
    const adapter = await openDb(path.join(tmpDir('mem-join-db-'), 't.db'));
    await seedCommunity(adapter);
    await writeAll(adapter, [GROUP_A_NEW]);

    const result = await clusterStore(adapter, { incrementalOnly: true, storeKey: 'join-batch-test' });
    await _flushTelemetryForTest();
    const lines = readLines(currentLogFilePath());
    const join = lines.find((l) => l['event'] === 'cluster.join.batch');
    // The last cluster.pass is the incremental one; the first is the seeding full pass.
    const pass = lines.filter((l) => l['event'] === 'cluster.pass').at(-1);
    expect(join?.['episodes_joined']).toBe(result.incremental_joined);
    expect(pass?.['incremental_joined']).toBe(result.incremental_joined);
    // cluster.pass keeps the count; the join event must not re-publish it under its old name.
    expect(join).not.toHaveProperty('incremental_joined');
    await adapter.close();
  });
});

/** A stub enrich child that answers one request with a result carrying a join batch. */
function makeJoinChild(dir: string, withBatch: boolean): string {
  const modulePath = path.join(dir, 'join-child.js');
  const batch = withBatch
    ? `cluster_join_batch: { episodes_joined: 3, communities_touched: 2, duration_ms: 17 },`
    : '';
  fs.writeFileSync(
    modulePath,
    [
      "process.on('message', (req) => {",
      `  process.send({ id: req.id, result: { communities_upserted: 0, member_of_edges: 0, importance_updated: 0, relates_to_edges: 0, topics_backfilled: 0, legacy_nodes_stamped: 0, embed_model_backfilled: 0, cluster_pass_skipped: false, incremental_joined: 3, ${batch} } });`,
      '  setImmediate(() => process.exit(0));',
      '});',
    ].join('\n'),
  );
  return modulePath;
}

describe('049aa94e AC1: the event reaches the live-service (substrate) sink', () => {
  it('049aa94e AC1: the parent re-emits the child join batch through the substrate sink with the same fields', async () => {
    const subDir = tmpDir('mem-join-substrate-');
    initTelemetry({ service: 'memory-server', role: 'live-service', logSink: 'file', logDir: subDir });
    const modulePath = makeJoinChild(tmpDir('mem-join-child-'), true);
    _setEnrichHostForkResolverForTest(() => ({ modulePath, execArgv: [] }));

    const out = await runEnrichIsolated(path.join(tmpDir('mem-join-db-'), 'x.db'), { incrementalCluster: true }, 15_000);
    expect(out.ok).toBe(true);

    const files = fs.readdirSync(subDir).filter((f) => f.endsWith('.jsonl') && !f.includes('metrics'));
    const lines = files.flatMap((f) => readLines(path.join(subDir, f)));
    const events = lines.filter((l) => l['event'] === 'cluster.join.batch');
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      service: 'memory-server',
      role: 'live-service',
      episodes_joined: 3,
      communities_touched: 2,
      duration_ms: 17,
    });
  });

  it('049aa94e AC1: a child result with no join batch (the join never ran) emits no join event', async () => {
    const subDir = tmpDir('mem-join-substrate-');
    initTelemetry({ service: 'memory-server', role: 'live-service', logSink: 'file', logDir: subDir });
    const modulePath = makeJoinChild(tmpDir('mem-join-child-'), false);
    _setEnrichHostForkResolverForTest(() => ({ modulePath, execArgv: [] }));

    const out = await runEnrichIsolated(path.join(tmpDir('mem-join-db-'), 'x.db'), { incrementalCluster: true }, 15_000);
    expect(out.ok).toBe(true);

    const files = fs.readdirSync(subDir).filter((f) => f.endsWith('.jsonl') && !f.includes('metrics'));
    const lines = files.flatMap((f) => readLines(path.join(subDir, f)));
    expect(lines.filter((l) => l['event'] === 'cluster.join.batch')).toHaveLength(0);
  });

  it('049aa94e AC1: a real incremental batch carries communities_touched and duration into BatchEnrichResult', async () => {
    const adapter = await openDb(path.join(tmpDir('mem-join-db-'), 't.db'));
    await seedCommunity(adapter);
    await writeAll(adapter, [GROUP_A_NEW]);
    const res = await runBatchEnrich(adapter, { incrementalCluster: true });
    expect(res.incremental_joined).toBe(1);
    expect(res.cluster_join_batch).toEqual({
      episodes_joined: 1,
      communities_touched: 1,
      duration_ms: expect.any(Number),
    });
    await adapter.close();
  });
});
