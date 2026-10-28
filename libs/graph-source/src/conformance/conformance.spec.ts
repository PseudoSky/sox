/**
 * Failure mode guarded: the conformance suite stops asserting part of the behavioural contract (a case is dropped,
 * weakened or never registered) so adapters pass without meeting API-CONTRACT.md B.
 * Tier: S (in-process reference source; no process, store or network).
 * Gap statement: P/H/X - none; the reference source is an in-memory fake of a boundary we own, which is the
 * lowest tier that can run the suite end to end.
 * Cites: item 404cb35a, AC-G7.
 * Red run (assertion-level, seeded fault reverted after the run; unbroken tree exit 0): fixture constant edgeCount 523
 *   (stale): `npx nx test graph-source` exit 1, "case 9: no method issues a write ... - AssertionError: schema().edgeCount differs from the fixture".
 *   Also: module-load red before implementation (errors.spec.ts header).
 *
 * Light risk map:
 *   AC-G7 -> a behavioural-contract case 1..14 missing from CONFORMANCE_CASES; the suite failing on the reference;
 *            the reference fixture drifting from "200 nodes, 3 kinds, 6 communities".
 */
import { describe, expect, it } from 'vitest';
import { CONFORMANCE_CASES, runGraphSourceConformance } from './index';
import { makeInMemoryHarness } from './in-memory-source';

describe('404cb35a AC-G7: the case table covers behavioural-contract cases 1-14', () => {
  it('404cb35a AC-G7: case numbers are exactly 1..14, each with a title', () => {
    expect(CONFORMANCE_CASES.map((c) => c.number)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14]);
    for (const c of CONFORMANCE_CASES) expect(c.title.length, `case ${c.number}`).toBeGreaterThan(10);
  });

  it('404cb35a AC-G7: the reference fixture is 200 nodes, 3 kinds, 6 communities', async () => {
    const h = await makeInMemoryHarness();
    try {
      const schema = await h.source.schema(new AbortController().signal);
      expect(schema.nodeCount).toBe(200);
      expect(h.fixture.nodeCount).toBe(200);
      expect(schema.kinds).toHaveLength(3);
      const overview = await h.source.overview({ limit: 50, signal: new AbortController().signal });
      expect(overview.nodes.filter((n) => n.meta !== undefined)).toHaveLength(6);
      expect(h.fixture.hasCommunities).toBe(true);
    } finally {
      await h.dispose();
    }
  });
});

// AC-G7: the exported suite, run against the in-memory reference source (registers one test per case).
runGraphSourceConformance(makeInMemoryHarness, '404cb35a AC-G7: in-memory reference source');
