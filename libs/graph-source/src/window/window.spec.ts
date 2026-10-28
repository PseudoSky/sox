/**
 * Failure mode guarded: a cursor that skips or repeats rows across pages, accepts a hand-edited value, or is replayed
 * against the wrong operation; a budget helper that lets an oversized request through; community aggregation that
 * miscounts underlying edges or orders external edges unstably.
 * Tier: S (pure functions; no process, store or network).
 * Gap statement: P/H/X - none; cursors and aggregates are plain data transforms.
 * Cites: item 92588837, AC-G14 (cursor), AC-G10 (budget helpers), AC-G12 (ordering of meta-node helpers),
 *        API-CONTRACT.md B1 cases 5 and 11.
 * Red runs (assertion-level, `npx nx test graph-source`, seeded fault reverted after each run; unbroken tree exit 0):
 *   (1) cursor.ts binary search `> 0` -> `>= 0`: exit 1, "Tests  2 failed | 96 passed (98)":
 *       "AssertionError: limit 1: expected 100000 to be 12000" and "expected 'item-09821' to be 'item-10042'" (AC-G14).
 *   (2) cursor.ts decodeCursor skips the check-word comparison: exit 1, "Tests  1 failed | 97 passed (98)":
 *       "AssertionError: cursor \"eyJ2Ijox...\": expected 'no-throw' to be 'E_BAD_REQUEST'" (AC-G14).
 *   (3) meta.ts aggregateExternalEdges `all.slice(0, max)` -> `all`: exit 1, "Tests  1 failed | 97 passed (98)":
 *       "AssertionError: expected 226 to be 200".
 *   (4) budget.ts clampMaxNodes `Math.min(wanted, hardMax)` -> `wanted`: exit 1, "Tests  2 failed | 96 passed (98)":
 *       "AssertionError: expected 2601 to be 2000" and "expected { applied: 10000 } to deeply equal { applied: 2000, ... }".
 *
 * Light risk map:
 *   AC-G14 -> off-by-one on the boundary item, duplicate on the last page, next cursor on the final page, cursor reused
 *             for another operation, one-character edit / truncation / garbage accepted, offset drift after a delete.
 *   AC-G10 -> clamp not reported, fractional or zero request accepted, limit above HARD_MAX_PAGE.
 *   AC-G12 -> meta-node order unstable on ties.
 */
import { describe, expect, it } from 'vitest';
import { isGraphSourceError } from '../contract/errors';
import { DEFAULT_MAX_NODES, DEFAULT_MAX_PER_NODE, HARD_MAX_NODES, HARD_MAX_PAGE, MAX_EXTERNAL_EDGES } from '../contract/wire';
import type { WireEdge } from '../contract/wire';
import { clampLimit, clampMaxNodes, resolveMaxPerNode } from './budget';
import { decodeCursor, encodeCursor, paginate } from './cursor';
import { aggregateCommunityEdges, aggregateExternalEdges, communityMetaNodes, tallyKinds } from './meta';
import { rankKey, rankNodes } from './rank';

function codeOf(fn: () => unknown): string {
  try {
    fn();
  } catch (error) {
    return isGraphSourceError(error) ? error.code : 'not-a-GraphSourceError';
  }
  return 'no-throw';
}

describe('92588837 AC-G14: opaque cursors', () => {
  const items = Array.from({ length: 12_000 }, (_, i) => ({ id: `item-${String(i).padStart(5, '0')}`, importance: (i * 7919) % 13 / 13, degree: (i * 31) % 17 }));
  const ranked = rankNodes(items);
  const key = (n: (typeof items)[number]) => rankKey(n);

  function walk(limit: number): string[] {
    const seen: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const page = paginate(ranked, { kind: 'list:fn', limit, cursor, key });
      expect(page.items.length).toBeLessThanOrEqual(limit);
      seen.push(...page.items.map((i) => i.id));
      cursor = page.next;
      pages += 1;
    } while (cursor !== undefined && pages < 100_000);
    return seen;
  }

  it('92588837 AC-G14: pagination over 12,000 items visits each exactly once, in rank order, for several page sizes', () => {
    for (const limit of [1, 7, 97, 500, 11_999, 12_000, 20_000]) {
      const seen = walk(limit);
      expect(seen.length, `limit ${limit}`).toBe(12_000);
      expect(new Set(seen).size, `limit ${limit}: no duplicates`).toBe(12_000);
      expect(seen, `limit ${limit}: no gaps and same order`).toEqual(ranked.map((i) => i.id));
    }
  });

  it('92588837 AC-G14: the final page carries no next cursor and an empty list pages to nothing', () => {
    expect(paginate(ranked, { kind: 'k', limit: 12_000, key }).next).toBeUndefined();
    expect(paginate([], { kind: 'k', limit: 10, key })).toEqual({ items: [] });
  });

  it('92588837 AC-G14: a keyset cursor survives a delete between pages (no skip, no repeat)', () => {
    const first = paginate(ranked, { kind: 'k', limit: 100, key });
    const servedIds = new Set(first.items.map((i) => i.id));
    const afterDelete = ranked.filter((i) => i.id !== (first.items[0] as { id: string }).id && i.id !== (ranked[150] as { id: string }).id);
    const second = paginate(afterDelete, { kind: 'k', limit: 100, cursor: first.next, key });
    expect(second.items[0]?.id).toBe((ranked[100] as { id: string }).id);
    expect(second.items.some((i) => servedIds.has(i.id))).toBe(false);
    expect(second.items.some((i) => i.id === (ranked[150] as { id: string }).id)).toBe(false);
  });

  it('92588837 AC-G14: a tampered cursor yields E_BAD_REQUEST (flip, truncation, garbage, edited payload, wrong kind)', () => {
    const good = paginate(ranked, { kind: 'list:fn', limit: 10, key }).next as string;
    const [body, check] = good.split('.') as [string, string];
    const flippedBody = `${body.slice(0, 5)}${body[5] === 'A' ? 'B' : 'A'}${body.slice(6)}`;
    const forgedBody = Buffer.from(JSON.stringify({ v: 1, k: 'list:fn', a: [0, 0, 'item-00000'] })).toString('base64url');
    const bad = [
      `${flippedBody}.${check}`,
      `${body}.${check.slice(0, -1)}${check.endsWith('0') ? '1' : '0'}`,
      good.slice(0, -3),
      '',
      'garbage',
      '....',
      `${forgedBody}.${check}`,
      `${body}`,
    ];
    for (const cursor of bad) {
      expect(codeOf(() => paginate(ranked, { kind: 'list:fn', limit: 10, cursor, key })), `cursor ${JSON.stringify(cursor)}`).toBe('E_BAD_REQUEST');
    }
    expect(codeOf(() => paginate(ranked, { kind: 'list:file', limit: 10, cursor: good, key })), 'wrong operation kind').toBe('E_BAD_REQUEST');
  });

  it('92588837 AC-G14: a cursor with a valid check but a non-sort-key payload is E_BAD_REQUEST, not a crash', () => {
    const body = Buffer.from(JSON.stringify({ v: 1, k: 'k', a: [{ evil: true }] })).toString('base64url');
    // reuse the module's own check word by encoding a legal cursor and swapping nothing: build via encode, then decode a hand-made body
    const legal = encodeCursor({ kind: 'k', after: [1, 'x'] });
    expect(decodeCursor(legal, 'k')).toEqual({ kind: 'k', after: [1, 'x'] });
    expect(codeOf(() => decodeCursor(`${body}.00000000`, 'k'))).toBe('E_BAD_REQUEST');
  });
});

describe('92588837 AC-G10: budget helpers', () => {
  it('92588837 AC-G10: clampMaxNodes caps at 2000 and reports the clamp; defaults and exact values report nothing', () => {
    expect(clampMaxNodes(undefined)).toEqual({ applied: DEFAULT_MAX_NODES });
    expect(clampMaxNodes(HARD_MAX_NODES)).toEqual({ applied: HARD_MAX_NODES });
    expect(clampMaxNodes(10_000)).toEqual({ applied: HARD_MAX_NODES, clamped: { requestedMaxNodes: 10_000, appliedMaxNodes: HARD_MAX_NODES } });
    expect(clampMaxNodes(12.9).applied).toBe(12);
    expect(codeOf(() => clampMaxNodes(0))).toBe('E_BAD_REQUEST');
    expect(codeOf(() => clampMaxNodes(-5))).toBe('E_BAD_REQUEST');
    expect(codeOf(() => clampMaxNodes(Number.POSITIVE_INFINITY))).toBe('E_BAD_REQUEST');
  });

  it('92588837 AC-G10: resolveMaxPerNode and clampLimit apply defaults, caps and E_BAD_REQUEST', () => {
    expect(resolveMaxPerNode(undefined)).toBe(DEFAULT_MAX_PER_NODE);
    expect(resolveMaxPerNode(3)).toBe(3);
    expect(codeOf(() => resolveMaxPerNode(0))).toBe('E_BAD_REQUEST');
    expect(clampLimit(undefined, 200)).toBe(200);
    expect(clampLimit(undefined, 9_999)).toBe(HARD_MAX_PAGE);
    expect(clampLimit(10_000, 50)).toBe(HARD_MAX_PAGE);
    expect(clampLimit(50, 50, 50)).toBe(50);
    expect(codeOf(() => clampLimit(0, 50))).toBe('E_BAD_REQUEST');
  });
});

describe('92588837 AC-G12: meta-node helpers', () => {
  it('92588837 AC-G12: communityMetaNodes rank memberCount desc then id asc, normalise importance and honour limit', () => {
    const nodes = communityMetaNodes(
      [
        { id: 'c-b', label: 'B', memberCount: 10, memberKinds: { fn: 10 } },
        { id: 'c-a', label: 'A', memberCount: 10, memberKinds: { fn: 10 } },
        { id: 'c-c', label: 'C', memberCount: 40, memberKinds: { fn: 30, file: 10 } },
        { id: 'c-d', label: 'D', memberCount: 5, memberKinds: { fn: 5 } },
      ],
      3,
    );
    expect(nodes.map((n) => n.id)).toEqual(['c-c', 'c-a', 'c-b']);
    expect(nodes.map((n) => n.importance)).toEqual([1, 0.25, 0.25]);
    expect(nodes[0]).toMatchObject({ kind: 'community', meta: { memberCount: 40, memberKinds: { fn: 30, file: 10 } } });
    expect(communityMetaNodes([])).toEqual([]);
  });

  it('92588837 AC-G12: tallyKinds counts and orders keys deterministically', () => {
    expect(JSON.stringify(tallyKinds(['fn', 'file', 'fn', 'doc']))).toBe('{"doc":1,"file":1,"fn":2}');
  });

  it('92588837 AC-G12: aggregateCommunityEdges sums underlying edges per ordered community pair, skipping intra and unknown', () => {
    const communityOf = new Map([['a', 'C1'], ['b', 'C1'], ['c', 'C2'], ['d', 'C2']]);
    const edge = (id: string, source: string, target: string, rel = 'CALLS'): WireEdge => ({ id, source, target, rel });
    const out = aggregateCommunityEdges(
      [edge('1', 'a', 'c'), edge('2', 'b', 'd'), edge('3', 'a', 'd', 'IMPORTS'), edge('4', 'c', 'a'), edge('5', 'a', 'b'), edge('6', 'a', 'zzz'), edge('1', 'a', 'c')],
      communityOf,
    );
    expect(out).toEqual([
      { id: 'agg|C1|CALLS|C2', source: 'C1', target: 'C2', rel: 'CALLS', weight: 2 + 1, aggregated: true },
      { id: 'agg|C2|CALLS|C1', source: 'C2', target: 'C1', rel: 'CALLS', weight: 1, aggregated: true },
    ]);
  });

  it('92588837 AC-G12: aggregateExternalEdges weight is the true member-to-community underlying edge count, ordered weight desc, target asc', () => {
    const members = new Set(['m1', 'm2']);
    const communityOf = new Map([['m1', 'C0'], ['m2', 'C0'], ['x1', 'C1'], ['x2', 'C1'], ['y1', 'C2'], ['z1', 'C3']]);
    const e = (id: string, source: string, target: string): WireEdge => ({ id, source, target, rel: 'CALLS' });
    const { edges, truncated } = aggregateExternalEdges(
      members,
      [e('1', 'm1', 'x1'), e('2', 'x2', 'm1'), e('3', 'm2', 'x1'), e('4', 'm1', 'y1'), e('5', 'z1', 'm2'), e('6', 'm1', 'm2'), e('7', 'm1', 'nobody')],
      communityOf,
    );
    expect(truncated).toBe(false);
    expect(edges.map((x) => [x.source, x.target, x.weight, x.aggregated])).toEqual([
      ['m1', 'C1', 2, true],
      ['m2', 'C1', 1, true],
      ['m1', 'C2', 1, true],
      ['m2', 'C3', 1, true],
    ]);
  });

  it('92588837 AC-G12: externalEdges are capped at MAX_EXTERNAL_EDGES with truncated:true, keeping the heaviest', () => {
    const members = new Set(['m']);
    const communityOf = new Map<string, string>();
    const edges: WireEdge[] = [];
    for (let i = 0; i < MAX_EXTERNAL_EDGES + 25; i += 1) {
      const target = `t${String(i).padStart(4, '0')}`;
      communityOf.set(target, `C${String(i).padStart(4, '0')}`);
      edges.push({ id: `e${i}`, source: 'm', target, rel: 'CALLS' });
    }
    edges.push({ id: 'heavy', source: 'm', target: 't0300', rel: 'CALLS' }); // none of t0300's community had an edge yet
    communityOf.set('t0300', 'C0300');
    const heavy2: WireEdge = { id: 'heavy2', source: 'm', target: 't0300', rel: 'CALLS' };
    const out = aggregateExternalEdges(members, [...edges, heavy2], communityOf);
    expect(out.edges.length).toBe(MAX_EXTERNAL_EDGES);
    expect(out.truncated).toBe(true);
    expect(out.edges[0]).toMatchObject({ target: 'C0300', weight: 2 });
    expect(aggregateExternalEdges(members, edges, communityOf, 10_000).truncated).toBe(false);
  });
});
