/**
 * Failure mode guarded: StoreGraphSource drifts from the behavioural contract (API-CONTRACT.md B cases 1-14) when it
 * runs over a real sqlite graph-store: wrong windows/stubs, non-induced edges, unstable output, broken pagination,
 * missing abort handling, an info() that opens the store, a watermark that does not move, a write, a wrong error code,
 * inexact externalEdges, a missing communityId, or kinds changing community results.
 * Tier: S (a real sqlite fixture file and the real graph-store backend; only the opener is injected - the documented
 *   StoreOpener seam - and the real memory/backlog stores are never opened).
 * Gap statement: P/H/X - the default `store-adapter` opener, the Turso engine and a daemon-held lease are not exercised
 *   here (sqlite fixtures only, OD-1 gate); `createDefaultStoreOpener` has its own spec and the live open is G-11/G-12.
 * Cites: item 934c9ec2, AC-G15 (conformance over a sqlite fixture), AC-G16 (probes.assertNoWrites over the recorded
 *   adapter), AC-G88 (the whole suite also runs over a fixture with `, | & %` in uids, kinds and rels).
 * Red run (seeded fault, reverted after the run; unfaulted tree exit 0): graph-reads.ts node-eligibility SQL loses its
 *   `kind <> 'community'` predicate:
 *   `npx nx test graph-source --args="--reporter=default conformance.spec"` exit 1, "Tests  4 failed | 54 passed (58)":
 *     AssertionError: depth-2 stub on community:c0: reports 26, really omitted 0
 *
 * Light risk map:
 *   AC-G15 -> any of cases 1-14 failing on the store source with communities / without communities / with hostile names.
 *   AC-G16 -> a statement or verb that writes reaching the adapter during the run.
 *   AC-G88 -> an id, kind or rel containing a comma on the wire.
 */
import type { ConformanceHarness } from '../../contract/graph-source';
import { runGraphSourceConformance } from '../../conformance';
import { buildFixture, recordingOpener, SqlRecorder } from './fixture-store';
import type { FixtureOptions } from './fixture-store';
import { createStoreGraphSource } from './index';

function harness(options: FixtureOptions): () => Promise<ConformanceHarness> {
  return async () => {
    const fx = await buildFixture(options);
    const recorder = new SqlRecorder();
    const source = createStoreGraphSource({
      id: 'fixture',
      label: 'Fixture store',
      dbPath: fx.dbPath,
      engine: 'sqlite',
      idleReleaseMs: 60_000,
      queryTimeoutMs: 30_000,
      opener: recordingOpener(recorder),
    });
    return {
      source,
      fixture: fx.expectations,
      probes: { mutate: fx.mutate, queryCount: () => recorder.statementCount, assertNoWrites: () => recorder.assertNoWrites() },
      dispose: async () => {
        await source.close();
        fx.dispose();
      },
    };
  };
}

runGraphSourceConformance(harness({}), '934c9ec2 AC-G15: store source with communities (sqlite fixture)');
runGraphSourceConformance(harness({ communities: false }), '934c9ec2 AC-G15: store source without communities (sqlite fixture)');
runGraphSourceConformance(harness({ hostileNames: true }), '934c9ec2 AC-G15 + AC-G88: store source with `, | & %` in uids, kinds and rels');
