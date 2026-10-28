/**
 * Failure mode guarded: search that crashes (E_INTERNAL) on FTS metacharacters, silently drops or repeats hits across
 * pages, ignores the kinds filter, differs between the FTS and the no-FTS fallback, or accepts a cursor minted for a
 * different query; neighbourhood stub paging that skips or repeats neighbours or accepts a cursor from another scope.
 * Tier: S (real sqlite fixture, FTS5 on; the fallback is selected by the recording opener's `fullTextSearch: false`).
 * Gap statement: P/H/X - FTS ranking on Turso (its tokenizer differs) is not exercised; only set-level properties
 *   (no loss, no duplicates, filter respected) are asserted, never score order across engines.
 * Cites: item 934c9ec2, AC-G15 (search/list semantics over the one model), AC-G20 (bounded fallback), contract
 *   behavioural rules on scoped cursors (API-CONTRACT.md B).
 * Red run (seeded fault, reverted after the run; unfaulted tree exit 0): neighbourhood.ts drops the `served` skip (cursor pages re-include earlier neighbours):
 *   `npx nx test graph-source --args="--reporter=default search-and-cursors.spec"` exit 1, "Tests  1 failed | 22 passed (23)":
 *     AssertionError: expected true to be false (a neighbour repeated on a later page)
 *
 * Light risk map:
 *   AC-G15 -> a page boundary losing/duplicating a hit; kinds filter bypassed; short text accepted; cross-query cursor.
 *   AC-G20 -> the fallback scan being unbounded or ignoring invalidated nodes.
 */
import { describe, expect, it } from 'vitest';
import type { GraphSource } from '../../contract/graph-source';
import { SqlRecorder, buildFixture, signal, sourceFor } from './fixture-store';

async function walkSearch(source: GraphSource, text: string, limit: number, kinds?: readonly string[]): Promise<string[]> {
  const ids: string[] = [];
  let cursor: string | undefined;
  for (let guard = 0; guard < 400; guard += 1) {
    const page = await source.search({ text, limit, signal: signal(), ...(kinds ? { kinds } : {}), ...(cursor ? { cursor } : {}) });
    ids.push(...page.hits.map((h) => h.node.id));
    if (page.next === undefined) return ids;
    cursor = page.next;
  }
  throw new Error('search paging did not terminate');
}

describe.each([
  ['FTS', true],
  ['no-FTS fallback', false],
] as const)('934c9ec2 AC-G15: search over the %s path', (_name, fullTextSearch) => {
  it('finds the known term, and every page is disjoint while the walk covers the whole match set', async () => {
    const fx = await buildFixture({});
    const source = sourceFor(fx, new SqlRecorder(), { fullTextSearch });
    try {
      const hit = await source.search({ text: 'quokka', limit: 5, signal: signal() });
      expect(hit.hits.map((h) => h.node.id)).toContain('n042');
      const all = await walkSearch(source, 'Body', 17);
      expect(new Set(all).size).toBe(all.length); // no duplicates across pages
      expect(all.length).toBeGreaterThanOrEqual(150);
      expect(all.some((id) => id.startsWith('community:'))).toBe(false); // community nodes are not in N
      const single = await walkSearch(source, 'Body', 500);
      expect(new Set(single)).toEqual(new Set(all)); // page size does not change the answer
    } finally {
      await source.close();
      fx.dispose();
    }
  });

  it('respects the kinds filter and returns nothing for an unknown kind', async () => {
    const fx = await buildFixture({});
    const source = sourceFor(fx, new SqlRecorder(), { fullTextSearch });
    try {
      const kind = (await source.node('n001', signal())).node.kind;
      const hits = await source.search({ text: 'Body', kinds: [kind], limit: 200, signal: signal() });
      expect(hits.hits.length).toBeGreaterThan(0);
      expect(hits.hits.every((h) => h.node.kind === kind)).toBe(true);
      expect((await source.search({ text: 'Body', kinds: ['no-such-kind'], limit: 10, signal: signal() })).hits).toEqual([]);
    } finally {
      await source.close();
      fx.dispose();
    }
  });

  it('rejects text shorter than 2 characters, and a cursor minted for different text, with E_BAD_REQUEST', async () => {
    const fx = await buildFixture({});
    const source = sourceFor(fx, new SqlRecorder(), { fullTextSearch });
    try {
      await expect((async () => source.search({ text: ' a ', limit: 5, signal: signal() }))()).rejects.toMatchObject({ code: 'E_BAD_REQUEST' });
      const first = await source.search({ text: 'Body', limit: 3, signal: signal() });
      expect(first.next).toBeDefined();
      await expect(source.search({ text: 'quokka', limit: 3, cursor: first.next as string, signal: signal() })).rejects.toMatchObject({ code: 'E_BAD_REQUEST' });
      await expect(source.search({ text: 'Body', limit: 3, cursor: 'not-a-cursor', signal: signal() })).rejects.toMatchObject({ code: 'E_BAD_REQUEST' });
    } finally {
      await source.close();
      fx.dispose();
    }
  });

  it('does not return invalidated nodes', async () => {
    const fx = await buildFixture({});
    const source = sourceFor(fx, new SqlRecorder(), { fullTextSearch });
    try {
      await fx.withWriter((a) => a.executeRun("UPDATE node SET t_invalid = '2026-02-02T00:00:00.000Z' WHERE uid = 'n042'").then(() => undefined));
      const ids = (await source.search({ text: 'quokka', limit: 20, signal: signal() })).hits.map((h) => h.node.id);
      expect(ids).not.toContain('n042');
    } finally {
      await source.close();
      fx.dispose();
    }
  });
});

describe('934c9ec2 AC-G15: search text is data, never FTS syntax that can crash the adapter', () => {
  const nasty = ['foo"bar', 'a AND', '(unbalanced', 'x*', '"', "it's", 'NEAR(', 'col:val', 'a OR OR b', '--', '%_', 'quokka"; DROP TABLE node;--'];
  it.each(nasty)('%s -> hits or E_BAD_REQUEST, never E_INTERNAL', async (text) => {
    const fx = await buildFixture({});
    const source = sourceFor(fx);
    try {
      const outcome = await (async () => source.search({ text, limit: 5, signal: signal() }))().then(
        () => 'ok',
        (error: { code?: string }) => error.code ?? 'unknown',
      );
      expect(['ok', 'E_BAD_REQUEST']).toContain(outcome);
      expect((await source.schema(signal())).nodeCount).toBe(200); // the store is intact afterwards
    } finally {
      await source.close();
      fx.dispose();
    }
  });
});

describe('934c9ec2 AC-G20: the no-FTS fallback is a bounded scan', () => {
  it('issues one rowid-bounded LIKE statement per page, with LIMIT/OFFSET binds, and no statement without a rowid bound', async () => {
    const fx = await buildFixture({});
    const recorder = new SqlRecorder();
    const source = sourceFor(fx, recorder, { fullTextSearch: false });
    try {
      await source.search({ text: 'quokka', limit: 5, signal: signal() });
      const scans = recorder.queries.filter((q) => /LIKE/i.test(q.sql));
      expect(scans).toHaveLength(1);
      expect(scans[0]?.sql).toMatch(/rowid <= \?/);
      expect(scans[0]?.sql).toMatch(/LIMIT \? OFFSET \?/);
    } finally {
      await source.close();
      fx.dispose();
    }
  });
});

describe('934c9ec2 AC-G15: neighbourhood stub paging and scoped cursors', () => {
  const hub = { depth: 1 as const, direction: 'both' as const, maxNodes: 12, maxPerNode: 12 };

  it('the seed stub cursor pages the remaining neighbours with no repeat and no loss', async () => {
    const fx = await buildFixture({});
    const source = sourceFor(fx);
    try {
      const full = await source.neighbourhood('n000', { ...hub, maxNodes: 400, maxPerNode: 400, signal: signal() });
      const everyone = new Set(full.nodes.map((n) => n.id));
      expect(everyone.size).toBeGreaterThan(50);
      const seen = new Set<string>();
      let cursor: string | undefined;
      for (let guard = 0; guard < 60; guard += 1) {
        const win = await source.neighbourhood('n000', { ...hub, signal: signal(), ...(cursor ? { cursor } : {}) });
        for (const n of win.nodes) if (n.id !== 'n000') {
          expect(seen.has(n.id)).toBe(false);
          seen.add(n.id);
        }
        cursor = win.stubs.find((s) => s.anchor === 'n000')?.next;
        if (cursor === undefined) break;
      }
      expect(seen).toEqual(new Set([...everyone].filter((id) => id !== 'n000')));
    } finally {
      await source.close();
      fx.dispose();
    }
  });

  it('a cursor from another seed, another direction or another rel scope, or a tampered one, is E_BAD_REQUEST', async () => {
    const fx = await buildFixture({});
    const source = sourceFor(fx);
    try {
      const first = await source.neighbourhood('n000', { ...hub, signal: signal() });
      const cursor = first.stubs.find((s) => s.anchor === 'n000')?.next;
      expect(cursor).toBeDefined();
      const bad = async (over: Record<string, unknown>, id = 'n000', c: string | undefined = cursor): Promise<unknown> =>
        source.neighbourhood(id, { ...hub, ...over, signal: signal(), ...(c ? { cursor: c } : {}) }).then(() => 'accepted', (e: { code?: string }) => e.code);
      expect(await bad({}, 'n001')).toBe('E_BAD_REQUEST');
      expect(await bad({ direction: 'out' })).toBe('E_BAD_REQUEST');
      expect(await bad({ rels: ['LINKS'] })).toBe('E_BAD_REQUEST');
      expect(await bad({}, 'n000', 'garbage')).toBe('E_BAD_REQUEST');
      expect(await bad({}, 'n000', `${cursor ?? ''}x`)).toBe('E_BAD_REQUEST');
      expect(await bad({})).toBe('accepted');
    } finally {
      await source.close();
      fx.dispose();
    }
  });
});
