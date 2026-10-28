/**
 * enrich-isolation-lost-child.64250247.spec.ts — K2 (64250247) r2-C, plan k-chain.
 *
 * Failure mode: a full-pass child killed by the parent's budget (SIGTERM on
 * timeout) or crashed never reaches the `catch` in clusterStore that records
 * outcome `failed`, so `cluster.last_full_pass` keeps the PREVIOUS attempt's
 * `outcome` and `at`. Fix: the parent learns the child was lost
 * (`EnrichIsolationHooks.onChildLost`) and records it with
 * `recordClusterPassKilled`.
 *
 * Tier: S. A real forked stub child over real IPC, a real sqlite file for the
 * ledger. Gap: the memory-server tick wiring (extensions/.../memory-server) that
 * passes `onChildLost` is outside this bucket's write scope, so the hook is
 * proven against the library API, not through the server's tick.
 *
 * Red run (recorded 2026-10-28, worktree k-r2): the enrich-isolation.ts hook change
 * reverted (git apply -R, restored byte-identical, cmp).
 *   Command: npx nx test memory-core -- libs/memory-core/src/enrich-isolation-lost-child.64250247.spec.ts
 *   Exit 1; 4 failed / 1 passed: `expected null to match object { fullPass: true, ... }`
 *   (x3, the hook never fires) and, on the ledger test, `expected 'ok' to be
 *   'failed'` (the killed pass left the previous attempt's row). The throwing-hook
 *   test passes by design (it pins the never-rejects contract).
 *
 * Light risk map:
 *  - timeout kill reaches the hook with fullPass:true ........ 'killed on timeout'
 *  - an incremental request is flagged fullPass:false ......... 'incremental'
 *  - a crashed child reaches the hook ......................... 'crash'
 *  - a throwing hook never changes the result ................. 'throwing hook'
 *  - ledger records failed, keeps the last good tau ........... 'killed on timeout'
 */
import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { openDb } from './db.js';
import { memoryWrite } from './write.js';
import { clusterStore, readClusterPassLedger, recordClusterPassKilled } from './cluster.js';
import {
  runEnrichIsolated,
  _setEnrichHostForkResolverForTest,
  type EnrichChildLostInfo,
} from './enrich-isolation.js';

const dirs: string[] = [];
function tmp(prefix: string): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(d);
  return d;
}
afterEach(() => {
  _setEnrichHostForkResolverForTest(null);
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function stubChild(body: string): string {
  const modulePath = path.join(tmp('mem-lost-child-'), 'child.js');
  fs.writeFileSync(modulePath, body);
  return modulePath;
}
const SILENT = "process.on('message', () => {}); setInterval(() => {}, 1000);";
const CRASH = "process.on('message', () => { process.exit(3); });";

async function lost(modulePath: string, incremental: boolean): Promise<{ info: EnrichChildLostInfo | null; ok: boolean }> {
  _setEnrichHostForkResolverForTest(() => ({ modulePath, execArgv: [] }));
  let info: EnrichChildLostInfo | null = null;
  const out = await runEnrichIsolated(
    path.join(tmp('mem-lost-db-'), 'x.db'),
    { incrementalCluster: incremental },
    300,
    undefined,
    { onChildLost: (i) => { info = i; } },
  );
  await new Promise((r) => setTimeout(r, 20));
  return { info, ok: out.ok };
}

describe('64250247 r2-C: the parent is told when it lost a pass child', () => {
  it('64250247 AC-L.4: a full-pass child killed on timeout reaches onChildLost with fullPass:true', async () => {
    const { info, ok } = await lost(stubChild(SILENT), false);
    expect(ok).toBe(false);
    expect(info).toMatchObject({ fullPass: true, cause: 'timeout', detail: 'timeout' });
  });

  it('64250247 AC-L.4: an incremental request is flagged fullPass:false (the parent must not ledger it)', async () => {
    const { info } = await lost(stubChild(SILENT), true);
    expect(info).toMatchObject({ fullPass: false, cause: 'timeout' });
  });

  it('64250247 AC-L.4: a crashed child (no reported error) reaches onChildLost as crash', async () => {
    const { info } = await lost(stubChild(CRASH), false);
    expect(info).toMatchObject({ fullPass: true, cause: 'crash', detail: 'exit:3' });
  });

  it('64250247 AC-L.4: a throwing hook never changes the result (still resolves, never rejects)', async () => {
    _setEnrichHostForkResolverForTest(() => ({ modulePath: stubChild(SILENT), execArgv: [] }));
    const out = await runEnrichIsolated(
      path.join(tmp('mem-lost-db-'), 'x.db'),
      { incrementalCluster: false },
      300,
      undefined,
      { onChildLost: () => { throw new Error('injected: hook failed'); } },
    );
    expect(out).toEqual({ ok: false, error: 'timeout' });
  });

  it('64250247 AC-L.4: killed on timeout, the ledger records outcome failed with the detail and keeps the last good tau', async () => {
    const dbPath = path.join(tmp('mem-lost-ledger-'), 't.db');
    const adapter = await openDb(dbPath);
    try {
      for (const c of [
        'Alpha widget factory pipeline module orchestration handoff review notes one.',
        'Alpha widget factory pipeline module orchestration handoff review notes two.',
        'Zephyr quokka bagpipe lighthouse tundra marmalade unrelated topic entirely apples.',
      ]) {
        const r = await memoryWrite(adapter, { content: c, project_path: '/test/lost' });
        if ('code' in r) throw new Error(`memoryWrite failed: ${JSON.stringify(r)}`);
      }
      await clusterStore(adapter, { threshold: 0.95 });
      const good = await readClusterPassLedger(adapter);
      expect(good?.outcome).toBe('ok');

      _setEnrichHostForkResolverForTest(() => ({ modulePath: stubChild(SILENT), execArgv: [] }));
      let recorded: Promise<void> = Promise.resolve();
      await runEnrichIsolated(dbPath, { incrementalCluster: false }, 300, undefined, {
        onChildLost: (i) => {
          if (i.fullPass) recorded = recordClusterPassKilled(adapter, { startedAtMs: i.startedAtMs, detail: `killed:${i.detail}` });
        },
      });
      await new Promise((r) => setTimeout(r, 20));
      await recorded;

      const after = await readClusterPassLedger(adapter);
      expect(after?.outcome).toBe('failed');
      expect(after?.detail).toBe('killed:timeout');
      expect(after?.tau).toBe(good?.tau);
      expect(after?.last_good_at).toBe(good?.last_good_at);
    } finally {
      await adapter.close();
    }
  });
});
