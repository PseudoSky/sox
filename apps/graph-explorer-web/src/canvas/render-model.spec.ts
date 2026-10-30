/**
 * Tier: unit (pure functions, no DOM, no renderer).
 * Failure mode guarded: the render model decides what is drawn at each LOD (edge visibility, dimming, hull membership, label cap); a wrong rule draws edges that should be hidden or hides the selection's neighbourhood.
 * Fidelity gap: none for the model itself; whether sigma honours the resulting flags is covered by adapter/sigma-mounted.spec.ts and the tier-P run.
 */
/**
 * Seeded fault (red evidence, AC-UI49): `HULL_MIN_MEMBERS = 99` in limits.ts. Every hull spec fails.
 */
import { describe, expect, it } from 'vitest';
import type { GraphSchema } from '@adhd/sox-graph-source/wire';
import { SCHEMA } from '../test/builders';
import type { RenderNode } from './adapter/types';
import { diffRender, emptySnapshot, isEmptyDelta } from './delta';
import { ARROW_MAX_EDGES, DIMMED_ALPHA } from './limits';
import { createStyleBook } from './palette';
import { buildRenderEdges, buildRenderNodes, nodeSize, selectExpiredIds, selectHulls, type RenderContext } from './render-model';
import { visibleGraph, wedge, wmeta, wnode } from './testing';

const styleBook = createStyleBook(SCHEMA);
const NOW = Date.parse('2026-10-14T00:00:00Z');

function ctx(over: Partial<RenderContext> = {}): RenderContext {
  return {
    styleBook,
    lod: 2,
    labels: new Set(),
    positions: new Map(),
    selectedId: null,
    keyboardFocusId: null,
    searchMatchIds: new Set(),
    pinnedIds: new Set(),
    expiredIds: new Set(),
    ...over,
  };
}

describe('hulls (community outlines)', () => {
  const nodes = [
    wnode('a1', { communityId: 'auth' }),
    wnode('a2', { communityId: 'auth' }),
    wnode('a3', { communityId: 'auth' }),
    wnode('s1', { communityId: 'search' }),
    wnode('s2', { communityId: 'search' }),
    wnode('loose'),
  ];

  it('7aa7ca41 AC-UI49 groups by WireNode.communityId over every visible node and draws only communities with >= 3 visible members', () => {
    const hulls = selectHulls(nodes, styleBook);
    expect(hulls.map((h) => h.id)).toEqual(['auth']);
    expect(hulls[0]?.memberIds).toEqual(['a1', 'a2', 'a3']);
  });

  it('7aa7ca41 AC-UI49 a node loaded by search (no members loaded through the community) still joins its hull once the third member is visible', () => {
    const withSearchHit = [...nodes, wnode('s3', { communityId: 'search' })];
    expect(selectHulls(withSearchHit, styleBook).map((h) => h.id)).toEqual(['auth', 'search']);
  });

  it('7aa7ca41 AC-UI49 the caption is "<community> - <count> members" using the meta-node label and member count when known', () => {
    const hulls = selectHulls(nodes, styleBook, (id) => (id === 'auth' ? { label: 'Auth', memberCount: 1204 } : undefined));
    expect(hulls[0]?.label).toBe('Auth - 1,204 members');
    expect(selectHulls(nodes, styleBook)[0]?.label).toBe('auth - 3 members');
  });

  it('7aa7ca41 AC-UI49 the hull slot is fnv1a(communityId) % 12, stable across calls, and labelled so colour is not the only channel', () => {
    const slot = styleBook.hullSlot('auth');
    expect(slot).toBeGreaterThanOrEqual(0);
    expect(slot).toBeLessThan(12);
    expect(selectHulls(nodes, styleBook)[0]?.slot).toBe(slot);
  });
});

describe('expired nodes', () => {
  const past = wnode('old', { validTo: '2026-01-01T00:00:00Z' });
  const future = wnode('new', { validTo: '2027-01-01T00:00:00Z' });
  const none = wnode('forever');
  const bad = wnode('bad', { validTo: 'not a date' });

  it('7aa7ca41 AC-UI49 nodes with a past validTo are expired when the source is temporal; future, absent and unparsable dates are not', () => {
    expect([...selectExpiredIds([past, future, none, bad], true, NOW)]).toEqual(['old']);
  });

  it('7aa7ca41 AC-UI49 a non-temporal source expires nothing', () => {
    expect(selectExpiredIds([past], false, NOW).size).toBe(0);
  });

  it('7aa7ca41 AC-UI49 RenderNode.expired carries the flag to the renderer', () => {
    const g = visibleGraph([past, none]);
    const positions = new Map([['old', { x: 0, y: 0 }], ['forever', { x: 1, y: 1 }]]);
    const out = buildRenderNodes(g, ctx({ positions, expiredIds: new Set(['old']) }));
    expect(out.map((n) => [n.id, n.expired])).toEqual([['old', true], ['forever', false]]);
  });
});

describe('render nodes and edges', () => {
  const g = visibleGraph(
    [wnode('a', { degree: 3, importance: 0.64 }), wnode('b'), wnode('c'), wmeta('m', 1000)],
    [wedge('a', 'b'), wedge('b', 'c', { rel: 'MEMBER_OF' }), wedge('m', 'a', { aggregated: true, weight: 8 })],
  );
  const positions = new Map(['a', 'b', 'c', 'm'].map((id, i) => [id, { x: i, y: i }] as const));

  it('7aa7ca41 AC-UI4 sizes follow the spec formulas: importance 3 + 15*sqrt(i), fixed 6, degree log, meta 10 + 4*log10(count) capped at 28', () => {
    expect(nodeSize(wnode('x', { importance: 0.64 }), 'importance', 2)).toBeCloseTo(3 + 15 * 0.8, 6);
    expect(nodeSize(wnode('x'), 'fixed', 2)).toBe(6);
    expect(nodeSize(wnode('x', { degree: 99 }), 'degree', 2)).toBeCloseTo(3 + 15 * (2 / 3), 6);
    expect(nodeSize(wmeta('m', 1000), 'memberCount', 2)).toBeCloseTo(22, 6);
    expect(nodeSize(wmeta('m', 1e12), 'memberCount', 2)).toBe(28);
    expect(nodeSize(wnode('x'), 'importance', 0)).toBe(2); // overview dots: min radius 2
  });

  it('7aa7ca41 AC-UI4 meta-nodes are always circles with the meta flag; regular nodes keep their kind shape', () => {
    const out = buildRenderNodes(g, ctx({ positions }));
    const meta = out.find((n) => n.id === 'm') as RenderNode;
    expect(meta.meta && meta.shape === 'circle').toBe(true);
    expect(out.find((n) => n.id === 'a')?.meta).toBe(false);
  });

  it('7aa7ca41 AC-UI6 only labelled ids carry a label; the renderer never decides', () => {
    const out = buildRenderNodes(g, ctx({ positions, labels: new Set(['a']) }));
    expect(out.map((n) => [n.id, n.label])).toEqual([['a', 'a'], ['b', null], ['c', null], ['m', null]]);
  });

  it('7aa7ca41 AC-UI4 selection dims everything that is neither selected nor a neighbour; keyboard focus and search matches have their own state', () => {
    const out = buildRenderNodes(g, ctx({ positions, selectedId: 'a', keyboardFocusId: 'c', searchMatchIds: new Set(['b']) }));
    const state = (id: string): string | undefined => out.find((n) => n.id === id)?.state;
    expect(state('a')).toBe('selected');
    expect(state('c')).toBe('focused');
    expect(state('b')).toBe('match');
    expect(state('m')).toBe('neighbor');
    const plain = buildRenderNodes(g, ctx({ positions, selectedId: 'a' }));
    expect(plain.find((n) => n.id === 'b')?.state).toBe('neighbor');
    expect(plain.find((n) => n.id === 'c')?.state).toBe('dimmed');
    void DIMMED_ALPHA;
  });

  it('7aa7ca41 AC-UI4 nodes the layout has not placed yet are not drawn', () => {
    expect(buildRenderNodes(g, ctx({ positions: new Map([['a', { x: 0, y: 0 }]]) })).map((n) => n.id)).toEqual(['a']);
  });

  it('7aa7ca41 AC-UI4 edge width is 1, or 1 + log2(weight) capped at 4 when aggregated; arrows only at LOD >= 2 with fewer than 500 edges', () => {
    const e = buildRenderEdges(g, ctx({ positions }));
    expect(e.find((x) => x.source === 'a')?.width).toBe(1);
    expect(e.find((x) => x.source === 'm')?.width).toBe(4);
    expect(e.every((x) => x.arrow)).toBe(true);
    expect(buildRenderEdges(g, ctx({ positions, lod: 1 })).some((x) => x.arrow)).toBe(false);
    const many = visibleGraph(
      Array.from({ length: 2 }, (_v, i) => wnode(`n${i}`)),
      Array.from({ length: ARROW_MAX_EDGES }, (_v, i) => wedge('n0', 'n1', { rel: `R${i}` })),
    );
    expect(buildRenderEdges(many, ctx({ positions: new Map([['n0', { x: 0, y: 0 }], ['n1', { x: 1, y: 1 }]]) })).some((x) => x.arrow)).toBe(false);
  });

  it('7aa7ca41 AC-UI4 at the overview level only edges incident to the selection are drawn', () => {
    expect(buildRenderEdges(g, ctx({ positions, lod: 0 })).every((x) => x.hidden)).toBe(true);
    const sel = buildRenderEdges(g, ctx({ positions, lod: 0, selectedId: 'b' }));
    expect(sel.filter((x) => !x.hidden).map((x) => x.id).sort()).toEqual([wedge('a', 'b').id, wedge('b', 'c', { rel: 'MEMBER_OF' }).id].sort());
  });

  it('7aa7ca41 AC-UI4 dash and colour come from the style book per rel', () => {
    const schema: GraphSchema = { ...SCHEMA, rels: Array.from({ length: 8 }, (_v, i) => ({ rel: `R${i}`, count: 1, directed: true as const, style: { colorKey: i } })) };
    const book = createStyleBook(schema);
    expect(book.rel('R5').dashed).toBe(false);
    expect(book.rel('R6').dashed).toBe(true);
    expect(book.rel('R7').colorSlot).toBe(7);
  });
});

describe('render diff', () => {
  const g = visibleGraph([wnode('a'), wnode('b')], [wedge('a', 'b')]);
  const positions = new Map([['a', { x: 0, y: 0 }], ['b', { x: 5, y: 5 }]]);

  it('7aa7ca41 AC-UI2 diffing the same render twice yields an empty delta (a no-change render costs the renderer nothing)', () => {
    const nodes = buildRenderNodes(g, ctx({ positions }));
    const edges = buildRenderEdges(g, ctx({ positions }));
    const first = diffRender(emptySnapshot(), nodes, edges);
    expect(first.delta.addNodes).toHaveLength(2);
    expect(first.delta.addEdges).toHaveLength(1);
    const second = diffRender(first.next, nodes, edges);
    expect(isEmptyDelta(second.delta)).toBe(true);
  });

  it('7aa7ca41 AC-UI4 a state change updates only the changed fields; vanished nodes and edges are removed', () => {
    const before = diffRender(emptySnapshot(), buildRenderNodes(g, ctx({ positions })), buildRenderEdges(g, ctx({ positions })));
    const sel = ctx({ positions, selectedId: 'a' });
    const after = diffRender(before.next, buildRenderNodes(g, sel), buildRenderEdges(g, sel));
    expect(after.delta.updateNodes).toEqual([{ id: 'a', state: 'selected' }, { id: 'b', state: 'neighbor' }]);
    const gone = diffRender(after.next, [], []);
    expect(gone.delta.removeNodes?.sort()).toEqual(['a', 'b']);
    expect(gone.delta.removeEdges).toHaveLength(1);
  });
});
