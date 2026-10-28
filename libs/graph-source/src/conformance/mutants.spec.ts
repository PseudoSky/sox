/**
 * Failure mode guarded: a conformance case that cannot fail (vacuous assertion, skipped branch, conditional that
 * silently passes) - the BL-167 trap. Each of the 14 cases is run against a deliberately broken source and MUST
 * reject; the unbroken reference MUST pass the same call.
 * Tier: S (in-process).
 * Gap statement: P/H/X - none; mutants are wrappers around the in-memory reference, an object we own.
 * Cites: item 404cb35a, AC-G7 (teeth of "implements behavioural-contract cases 1-14").
 * Red runs (assertion-level, seeded faults reverted after each run; unbroken tree exit 0):
 *   (1) case 9 judging only the interface members (own-method scan removed): `npx nx test graph-source` exit 1,
 *       "Tests  2 failed | 72 passed (74)": "case 9: passes on the reference and rejects its mutant - AssertionError: promise resolved "undefined" instead of rejecting".
 *   (2) the case-2 truncated checks removed from cases.ts: exit 1, "Tests  1 failed | 73 passed (74)":
 *       "case 2: a window with stubs that reports truncated:false is rejected - AssertionError: promise resolved "undefined" instead of rejecting".
 *   Also: module-load red before implementation (errors.spec.ts header).
 *
 * Light risk map (one mutant per case):
 *   1 oversize window | 2 stub undercount | 3 dangling edge | 4 unstable ordering | 5 page overlap | 6 ignores abort
 *   7 info() reopens | 8 frozen watermark | 9 write-shaped member | 10 bare Error | 11 wrong external weight
 *   12 truncates instead of rejecting | 13 communityId dropped | 14 kinds changes community results
 */
import { describe, expect, it } from 'vitest';
import type { GraphSource, ConformanceHarness } from '../contract/graph-source';
import { CONFORMANCE_CASES } from './index';
import { makeInMemoryHarness } from './in-memory-source';

function wrap(base: GraphSource, o: Partial<GraphSource>): GraphSource {
  return {
    id: base.id,
    flavor: base.flavor,
    info: base.info.bind(base),
    schema: base.schema.bind(base),
    overview: base.overview.bind(base),
    node: base.node.bind(base),
    neighbourhood: base.neighbourhood.bind(base),
    communityMembers: base.communityMembers.bind(base),
    edgesBetween: base.edgesBetween.bind(base),
    listNodes: base.listNodes.bind(base),
    search: base.search.bind(base),
    watermark: base.watermark.bind(base),
    close: base.close.bind(base),
    ...o,
  };
}

type Mutant = (h: ConformanceHarness) => ConformanceHarness;
const withSource = (h: ConformanceHarness, o: Partial<GraphSource>, extra?: object): ConformanceHarness => ({
  ...h,
  source: Object.assign(wrap(h.source, o), extra ?? {}),
});

const MUTANTS: Record<number, Mutant> = {
  1: (h) => withSource(h, { neighbourhood: (id, q) => h.source.neighbourhood(id, { ...q, maxNodes: q.maxNodes + 3 }) }),
  2: (h) =>
    withSource(h, {
      neighbourhood: async (id, q) => {
        const w = await h.source.neighbourhood(id, q);
        return { ...w, stubs: w.stubs.map((s) => ({ ...s, hiddenCount: s.hiddenCount + 1 })) };
      },
    }),
  3: (h) =>
    withSource(h, {
      neighbourhood: async (id, q) => {
        const w = await h.source.neighbourhood(id, q);
        const first = w.nodes[0];
        return first === undefined ? w : { ...w, edges: [...w.edges, { id: 'ghost', source: first.id, target: 'n-not-in-window', rel: 'LINKS' }] };
      },
    }),
  4: (h) => {
    let calls = 0;
    return withSource(h, {
      neighbourhood: async (id, q) => {
        const w = await h.source.neighbourhood(id, q);
        calls += 1;
        return calls % 2 === 0 ? { ...w, nodes: [...w.nodes].reverse() } : w;
      },
    });
  },
  5: (h) =>
    withSource(h, {
      listNodes: async (q) => {
        const page = await h.source.listNodes(q);
        const first = page.nodes[0];
        return q.cursor !== undefined && first !== undefined ? { ...page, nodes: [...page.nodes, first] } : page;
      },
    }),
  6: (h) => withSource(h, { neighbourhood: (id, q) => h.source.neighbourhood(id, { ...q, signal: new AbortController().signal }) }),
  7: (h) =>
    withSource(h, {
      info: async (s) => {
        const i = await h.source.info(s);
        return { ...i, health: { state: 'ready' } };
      },
    }),
  8: (h) => withSource(h, { watermark: async () => 'frozen' }),
  9: (h) => withSource(h, {}, { writeNode: () => undefined }),
  10: (h) =>
    withSource(h, {
      node: async (id, s) => {
        try {
          return await h.source.node(id, s);
        } catch (e) {
          throw new Error(`plain: ${(e as Error).message}`);
        }
      },
    }),
  11: (h) =>
    withSource(h, {
      communityMembers: async (id, q) => {
        const w = await h.source.communityMembers(id, q);
        return w.externalEdges === undefined ? w : { ...w, externalEdges: w.externalEdges.map((e) => ({ ...e, weight: (e.weight ?? 0) + 1 })) };
      },
    }),
  12: (h) => withSource(h, { edgesBetween: (q) => h.source.edgesBetween({ ...q, fromIds: q.fromIds.slice(0, 200), toIds: q.toIds.slice(0, 200) }) }),
  13: (h) =>
    withSource(h, {
      listNodes: async (q) => {
        const page = await h.source.listNodes(q);
        return { ...page, nodes: page.nodes.map(({ communityId: _drop, ...rest }) => rest) };
      },
    }),
  14: (h) =>
    withSource(h, {
      overview: async (q) => {
        const w = await h.source.overview(q);
        return q.kinds !== undefined ? { ...w, nodes: w.nodes.slice(0, 1) } : w;
      },
    }),
};

/** The assertion each mutant must trip (so a case cannot pass the mutant by failing for an unrelated reason). */
const TRIPS: Record<number, RegExp> = {
  1: /returned \d+ nodes, cap is/,
  2: /stubs report \d+ hidden neighbours/,
  3: /endpoint outside the window/,
  4: /repeated call returned different bytes/,
  5: /repeated an item/,
  6: /pre-aborted signal: expected a rejection/,
  7: /info\(\) after close\(\) must report idle/,
  8: /watermark did not change after a write/,
  9: /write-shaped members: writeNode/,
  10: /not a GraphSourceError/,
  11: /weight \d+ != true underlying edge count/,
  12: /expected a rejection but the call resolved/,
  13: /has communityId undefined/,
  14: /kinds must not change community overview results/,
};

describe('404cb35a AC-G7: every conformance case has teeth', () => {
  for (const c of CONFORMANCE_CASES) {
    it(`404cb35a AC-G7 case ${c.number}: passes on the reference and rejects its mutant`, async () => {
      const good = await makeInMemoryHarness();
      try {
        await c.run(good);
      } finally {
        await good.dispose();
      }
      const base = await makeInMemoryHarness();
      try {
        const mutate = MUTANTS[c.number];
        expect(mutate, `a mutant for case ${c.number}`).toBeDefined();
        await expect(c.run(mutate!(base))).rejects.toThrow(TRIPS[c.number]);
      } finally {
        await base.dispose();
      }
    });
  }

  it('404cb35a AC-G7 case 9: a failing assertNoWrites probe is surfaced', async () => {
    const base = await makeInMemoryHarness();
    try {
      const c = CONFORMANCE_CASES.find((x) => x.number === 9)!;
      await expect(
        c.run({ ...base, probes: { ...base.probes, assertNoWrites: () => { throw new Error('a write was issued'); } } }),
      ).rejects.toThrow(/write was issued/);
    } finally {
      await base.dispose();
    }
  });

  it('404cb35a AC-G7 case 9: only GraphSource members are judged - a non-enumerable write-shaped helper does not fail it', async () => {
    const base = await makeInMemoryHarness();
    try {
      const c = CONFORMANCE_CASES.find((x) => x.number === 9)!;
      const helper = Object.create(base.source, { updateCache: { value: () => undefined, enumerable: false } }) as GraphSource;
      expect('updateCache' in helper).toBe(true);
      await c.run({ ...base, source: helper });
      // ...while the same name as an own, enumerable method is an exposed write-shaped member and fails.
      await expect(c.run({ ...base, source: Object.assign(wrap(base.source, {}), { updateCache: () => undefined }) })).rejects.toThrow(/write-shaped members: updateCache/);
    } finally {
      await base.dispose();
    }
  });

  it('404cb35a AC-G7 case 2: a window with stubs that reports truncated:false is rejected', async () => {
    const base = await makeInMemoryHarness();
    try {
      const c = CONFORMANCE_CASES.find((x) => x.number === 2)!;
      const mutated = withSource(base, {
        neighbourhood: async (id, q) => {
          const w = await base.source.neighbourhood(id, q);
          return { ...w, truncated: false };
        },
      });
      await expect(c.run(mutated)).rejects.toThrow(/truncated is false/);
    } finally {
      await base.dispose();
    }
  });

  it('404cb35a AC-G7 case 6: a source that keeps querying after an abort is caught via the queryCount probe', async () => {
    const base = await makeInMemoryHarness();
    try {
      const c = CONFORMANCE_CASES.find((x) => x.number === 6)!;
      let n = 0;
      const mutated = withSource(base, {
        neighbourhood: (id, q) => {
          setTimeout(() => {
            n += 1;
          }, 5);
          return base.source.neighbourhood(id, q);
        },
      });
      await expect(c.run({ ...mutated, probes: { ...base.probes, queryCount: () => n } })).rejects.toThrow(/after (the )?abort/i);
    } finally {
      await base.dispose();
    }
  });
});
