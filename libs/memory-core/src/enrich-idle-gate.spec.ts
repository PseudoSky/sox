/**
 * e85abe84 / BL-465121ca — idle-tick gate. Pure decision logic: a tick skips
 * forking an enrich child only when there is no open trigger, the store
 * fingerprint is unchanged since an idle pass, and the forced-pass cap has not
 * been reached. The cap guarantees a real pass at least every N+1 ticks.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect } from 'vitest';
import {
  IDLE_ENRICH_MAX_CONSECUTIVE_SKIPS,
  advanceIdleEnrichGate,
  createIdleEnrichGate,
  _setEnrichHostForkResolverForTest,
  runEnrichIsolatedGated,
  idleSkipResult,
  isIdleBatchResult,
  shouldSkipIdleEnrichFork,
} from './enrich-isolation.js';

const FP = '42|0';

describe('e85abe84: idle-tick gate decision', () => {
  it('never skips before an idle pass has been recorded', () => {
    const g = createIdleEnrichGate();
    expect(shouldSkipIdleEnrichFork(g, { hasOpenTriggers: false, fingerprint: FP })).toBe(false);
  });

  it('skips after an idle pass when the fingerprint is unchanged and nothing is queued', () => {
    const g = createIdleEnrichGate();
    advanceIdleEnrichGate(g, { kind: 'idle-pass', fingerprint: FP });
    expect(shouldSkipIdleEnrichFork(g, { hasOpenTriggers: false, fingerprint: FP })).toBe(true);
  });

  it('never skips while an enrich trigger is open', () => {
    const g = createIdleEnrichGate();
    advanceIdleEnrichGate(g, { kind: 'idle-pass', fingerprint: FP });
    expect(shouldSkipIdleEnrichFork(g, { hasOpenTriggers: true, fingerprint: FP })).toBe(false);
  });

  it('never skips when the store fingerprint changed (new episode, new vector)', () => {
    const g = createIdleEnrichGate();
    advanceIdleEnrichGate(g, { kind: 'idle-pass', fingerprint: FP });
    expect(shouldSkipIdleEnrichFork(g, { hasOpenTriggers: false, fingerprint: '43|0' })).toBe(false);
  });

  it('forces a real pass once the consecutive-skip cap is reached', () => {
    const g = createIdleEnrichGate();
    advanceIdleEnrichGate(g, { kind: 'idle-pass', fingerprint: FP });
    for (let i = 0; i < IDLE_ENRICH_MAX_CONSECUTIVE_SKIPS; i++) {
      expect(shouldSkipIdleEnrichFork(g, { hasOpenTriggers: false, fingerprint: FP })).toBe(true);
      advanceIdleEnrichGate(g, { kind: 'skipped' });
    }
    expect(shouldSkipIdleEnrichFork(g, { hasOpenTriggers: false, fingerprint: FP })).toBe(false);
  });

  it('a busy pass clears the idle state so the next tick forks', () => {
    const g = createIdleEnrichGate();
    advanceIdleEnrichGate(g, { kind: 'idle-pass', fingerprint: FP });
    advanceIdleEnrichGate(g, { kind: 'busy-pass' });
    expect(shouldSkipIdleEnrichFork(g, { hasOpenTriggers: false, fingerprint: FP })).toBe(false);
  });
});

describe('e85abe84: what counts as an idle pass', () => {
  it('the zero-work result is idle', () => {
    expect(isIdleBatchResult(idleSkipResult())).toBe(true);
  });

  it('any observable work makes the pass busy', () => {
    for (const field of ['communities_upserted', 'member_of_edges', 'incremental_joined', 'importance_updated', 'relates_to_edges'] as const) {
      const r = { ...idleSkipResult(), [field]: 1 };
      expect(isIdleBatchResult(r as ReturnType<typeof idleSkipResult>)).toBe(false);
    }
  });

  it('a degraded cluster step (nodeCap / budget) is not treated as idle', () => {
    expect(
      isIdleBatchResult({
        ...idleSkipResult(),
        cluster_pass_skipped: true,
        cluster_degraded: { reason: 'nodeCap', episodeCount: 9000, nodeCap: 5000 },
      } as ReturnType<typeof idleSkipResult>),
    ).toBe(false);
  });

  it('the mixed-model guard skip is not treated as idle', () => {
    expect(
      isIdleBatchResult({
        ...idleSkipResult(),
        cluster_pass_skipped: true,
        cluster_skip_reason: 'mixed-model guard: null enrich_ver episodes detected; reindex required (D5.3)',
      }),
    ).toBe(false);
  });

  // BL-ENRICH-IDLE-GATE: incremental pass over a standing backlog of episodes that
  // sit below the admission threshold joins nothing and reports
  // cluster_pass_skipped:true (no degraded marker). That is steady state, not
  // pending work; treating it as busy forked a ~67 s full-corpus child every tick.
  it('an incremental join that admits nothing (deferred, not degraded) IS idle', () => {
    expect(
      isIdleBatchResult({
        ...idleSkipResult(),
        cluster_pass_skipped: true,
        cluster_skip_kind: 'incremental_deferred',
        cluster_skip_reason: 'incremental join: no existing community within threshold (deferred to full/subset pass)',
      }),
    ).toBe(true);
  });
});

describe('BL-ENRICH-IDLE-GATE: gated runner skips the fork after a deferred-incremental pass', () => {
  /** Stub child: answers every request with the exact result shape observed live. */
  function makeDeferredChild(dir: string, counter: string): string {
    const modulePath = path.join(dir, 'deferred-child.js');
    fs.writeFileSync(
      modulePath,
      [
        "const fs = require('node:fs');",
        "process.on('message', (req) => {",
        `  fs.appendFileSync(${JSON.stringify(counter)}, 'x');`,
        "  process.send({ id: req.id, result: { communities_upserted: 0, member_of_edges: 0, importance_updated: 0, relates_to_edges: 0, topics_backfilled: 0, legacy_nodes_stamped: 0, embed_model_backfilled: 0, cluster_pass_skipped: true, cluster_skip_kind: 'incremental_deferred', cluster_skip_reason: 'incremental join: no existing community within threshold (deferred to full/subset pass)', incremental_joined: 0 } });",
        '  setImmediate(() => process.exit(0));',
        '});',
      ].join('\n'),
    );
    return modulePath;
  }

  it('forks once, then idle-skips every tick while the fingerprint is unchanged', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'enrich-idle-gate-'));
    const counter = path.join(dir, 'forks');
    fs.writeFileSync(counter, '');
    const modulePath = makeDeferredChild(dir, counter);
    _setEnrichHostForkResolverForTest(() => ({ modulePath, execArgv: [] }));
    try {
      const dbPath = path.join(dir, 'x.db');
      const gate = { hasOpenTriggers: false, fingerprint: '24372|0' };
      const first = await runEnrichIsolatedGated(dbPath, { incrementalCluster: true }, gate, 15_000);
      expect(first.ok).toBe(true);
      expect(first.idle_skip).toBeUndefined();
      for (let i = 0; i < 5; i++) {
        const next = await runEnrichIsolatedGated(dbPath, { incrementalCluster: true }, gate, 15_000);
        expect(next.idle_skip).toBe(true);
      }
      expect(fs.readFileSync(counter, 'utf8').length).toBe(1);
    } finally {
      _setEnrichHostForkResolverForTest(null);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
