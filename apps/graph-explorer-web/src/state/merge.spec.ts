import type { GraphWindow } from '@adhd/sox-graph-source/wire';
import { describe, expect, it } from 'vitest';
import { edge, meta, node, permutations, seeded, win } from '../test/builders';
import {
  collapseData,
  emptyGraphData,
  membersRootKey,
  mergeEdgesData,
  mergeWindowData,
  reconcileData,
  withExpansion,
} from './merge';
import { computeVisibleGraph } from './selectors';
import type { GraphData, RootSpec } from './types';

const OV: RootSpec = { key: 'overview', kind: 'overview', params: {} };
const nbr = (id: string): RootSpec => ({ key: `nbr:${id}:1:both::`, kind: 'neighbourhood', params: { nodeId: id } });
const mem = (id: string): RootSpec => ({ key: membersRootKey(id), kind: 'members', params: { nodeId: id } });

interface Step {
  win: GraphWindow;
  root: RootSpec;
  seq: number;
}

function apply(steps: readonly Step[], start: GraphData = emptyGraphData()): GraphData {
  return steps.reduce((d, s) => mergeWindowData(d, s.win, s.root, s.seq), start);
}

const visibleOf = (d: GraphData, hiddenKinds: string[] = [], hiddenRels: string[] = []) =>
  computeVisibleGraph({ ...d, hiddenKinds, hiddenRels });

describe('mergeWindow idempotence and order independence', () => {
  const steps: Step[] = [
    { win: win([node('a'), node('b')], [edge('a', 'b')], { stubs: [{ anchor: 'a', hiddenCount: 4, direction: 'out', byRel: { X: 4 }, next: 'c1' }] }), root: nbr('a'), seq: 1 },
    { win: win([node('b', { label: 'B2' }), node('c')], [edge('b', 'c')], { truncated: true, clamped: { requestedMaxNodes: 5000, appliedMaxNodes: 2000 } }), root: nbr('b'), seq: 2 },
    { win: win([node('a', { label: 'A3' }), node('d')], [edge('a', 'd')], { stubs: [] }), root: nbr('a'), seq: 3 },
    { win: win([meta('m1', 3), meta('m2', 9)], [edge('m1', 'm2', { aggregated: true, weight: 4 })]), root: OV, seq: 4 },
  ];

  it('9ff9ba0e AC-G40 merging the same window twice yields deep-equal state', () => {
    for (const s of steps) {
      const once = mergeWindowData(emptyGraphData(), s.win, s.root, s.seq);
      const twice = mergeWindowData(once, s.win, s.root, s.seq);
      expect(twice).toEqual(once);
    }
    const all = apply(steps);
    expect(apply(steps, all)).toEqual(all);
  });

  it('9ff9ba0e AC-UI38 every arrival order of the same (window, seq) set yields deep-equal state', () => {
    const reference = apply(steps);
    const orders = permutations(steps);
    expect(orders).toHaveLength(24);
    for (const order of orders) expect(apply(order)).toEqual(reference);
  });

  it('9ff9ba0e AC-UI38 order independence holds for seeded random window sets with overlapping ids', () => {
    const rnd = seeded(7);
    const ids = ['n1', 'n2', 'n3', 'n4', 'n5', 'n6'];
    for (let trial = 0; trial < 25; trial++) {
      const generated: Step[] = Array.from({ length: 5 }, (_, i) => {
        const picked = ids.filter(() => rnd() < 0.6);
        const nodes = picked.map((id) => node(id, { label: `${id}@${i}`, degree: Math.floor(rnd() * 9) }));
        const edges = picked.slice(1).map((id, k) => edge(picked[k] ?? id, id));
        const stubs = picked.filter(() => rnd() < 0.3).map((anchor) => ({ anchor, hiddenCount: 2, direction: 'out' as const, byRel: {} }));
        return { win: win(nodes, edges, { stubs, truncated: rnd() < 0.5 }), root: nbr(`r${i % 3}`), seq: i + 1 };
      });
      const reference = apply(generated);
      const shuffled = [...generated].sort(() => rnd() - 0.5);
      expect(apply(shuffled)).toEqual(reference);
    }
  });

  it('9ff9ba0e AC-UI38 a stale (lower seq) window never overwrites newer data but still records ownership', () => {
    const d = apply([
      { win: win([node('a', { label: 'new' })]), root: nbr('x'), seq: 5 },
      { win: win([node('a', { label: 'old' })]), root: nbr('y'), seq: 2 },
    ]);
    expect(d.nodes['a']?.label).toBe('new');
    expect(d.nodes['a']?.owners).toEqual([nbr('x').key, nbr('y').key].sort());
    expect(d.nodes['a']?.seq).toBe(5);
  });

  it('9ff9ba0e AC-UI38 stubs are replaced per anchor by the highest seq, whichever arrives first', () => {
    const withStub = { win: win([node('a')], [], { stubs: [{ anchor: 'a', hiddenCount: 9, direction: 'out' as const, byRel: {}, next: 'k' }] }), root: nbr('a'), seq: 1 };
    const cleared = { win: win([node('a')]), root: nbr('a'), seq: 2 };
    expect(Object.keys(apply([withStub, cleared]).stubs)).toEqual([]);
    expect(Object.keys(apply([cleared, withStub]).stubs)).toEqual([]);
    expect(Object.keys(apply([withStub]).stubs)).toEqual(['a|out']);
  });

  it('9ff9ba0e AC-UI38 a members window does not clear stubs set by a neighbourhood window', () => {
    const d = apply([
      { win: win([node('a')], [], { stubs: [{ anchor: 'a', hiddenCount: 3, direction: 'both' as const, byRel: {} }] }), root: nbr('a'), seq: 1 },
      { win: win([node('a'), node('b')]), root: mem('c1'), seq: 2 },
    ]);
    expect(Object.keys(d.stubs)).toEqual(['a|both']);
  });
});

describe('community expansion and external edges', () => {
  const overview = win([meta('c1', 2), meta('c2', 3), node('lone')], [edge('c1', 'c2', { aggregated: true, weight: 5 }), edge('lone', 'c1', { aggregated: true })]);
  const members = win([node('m1', { communityId: 'c1' }), node('m2', { communityId: 'c1' })], [edge('m1', 'm2')], {
    externalEdges: [edge('m1', 'c2', { aggregated: true, weight: 3 })],
  });

  const expanded = (): GraphData => {
    let d = mergeWindowData(emptyGraphData(), overview, OV, 1);
    d = mergeWindowData(d, members, mem('c1'), 2);
    return withExpansion(d, 'c1', members.nodes.map((n) => n.id), undefined, 2);
  };

  it('9ff9ba0e AC-G40 expanding a meta-node drops its aggregated edges from the visible graph and collapse restores them', () => {
    const before = mergeWindowData(emptyGraphData(), overview, OV, 1);
    expect(visibleOf(before).edges.map((e) => e.id).sort()).toEqual([edge('c1', 'c2').id, edge('lone', 'c1').id].sort());
    const d = expanded();
    const ids = visibleOf(d).edges.map((e) => e.id);
    expect(ids).not.toContain(edge('c1', 'c2').id);
    expect(ids).not.toContain(edge('lone', 'c1').id);
    expect(visibleOf(d).nodes.map((n) => n.id)).not.toContain('c1');
    const back = collapseData(d, 'c1', new Set());
    expect(visibleOf(back).edges.map((e) => e.id).sort()).toEqual([edge('c1', 'c2').id, edge('lone', 'c1').id].sort());
    expect(visibleOf(back).nodes.map((n) => n.id)).toEqual(['c1', 'c2', 'lone']);
  });

  it('9ff9ba0e AC-UI47 external edges attach only while the target meta-node is visible, detach on its expansion and re-attach on collapse', () => {
    const extId = edge('m1', 'c2').id;
    const d = expanded();
    expect(visibleOf(d).edges.map((e) => e.id)).toContain(extId);
    const c2members = win([node('k1')]);
    let both = mergeWindowData(d, c2members, mem('c2'), 3);
    both = withExpansion(both, 'c2', ['k1'], undefined, 3);
    expect(visibleOf(both).edges.map((e) => e.id)).not.toContain(extId);
    const reattached = collapseData(both, 'c2', new Set());
    expect(visibleOf(reattached).edges.map((e) => e.id)).toContain(extId);
    const gone = collapseData(reattached, 'c1', new Set());
    expect(visibleOf(gone).edges.map((e) => e.id)).not.toContain(extId);
    expect(gone.externalEdges['c1']).toBeUndefined();
  });

  it('9ff9ba0e AC-UI47 the external edge set is idempotent and order independent across member pages', () => {
    const page2 = win([node('m3')], [], { externalEdges: [edge('m3', 'c2', { aggregated: true })] });
    const a = mergeWindowData(mergeWindowData(emptyGraphData(), members, mem('c1'), 2), page2, mem('c1'), 3);
    const b = mergeWindowData(mergeWindowData(emptyGraphData(), page2, mem('c1'), 3), members, mem('c1'), 2);
    expect(a.externalEdges).toEqual(b.externalEdges);
    expect(a.externalEdges['c1']?.map((e) => e.id)).toEqual([edge('m1', 'c2').id, edge('m3', 'c2').id].sort());
    expect(mergeWindowData(a, members, mem('c1'), 2).externalEdges).toEqual(a.externalEdges);
  });

  it('9ff9ba0e AC-G83 collapse keeps selected, pinned and elsewhere-owned members and removes the rest with their edges', () => {
    const d = mergeWindowData(expanded(), win([node('m2'), node('p')], [edge('m2', 'p')]), nbr('m2'), 4);
    const back = collapseData(d, 'c1', new Set(['m1']));
    expect(Object.keys(back.nodes).sort()).toEqual(['c1', 'c2', 'lone', 'm1', 'm2', 'p']);
    expect(back.nodes['m1']?.owners).toEqual([]);
    expect(back.nodes['m2']?.owners).toEqual([nbr('m2').key]);
    expect(back.edges[edge('m1', 'm2').id]).toBeUndefined();
    expect(back.edges[edge('m2', 'p').id]).toBeDefined();
  });
});

describe('edges-between and reconcile', () => {
  it('9ff9ba0e AC-UI48 edges between loaded nodes merge idempotently by edge id; edges with an unloaded endpoint are dropped', () => {
    const base = mergeWindowData(emptyGraphData(), win([node('a'), node('b')]), OV, 1);
    const e = [edge('a', 'b'), edge('a', 'ghost')];
    const once = mergeEdgesData(base, e, 5, false);
    expect(Object.keys(once.edges)).toEqual([edge('a', 'b').id]);
    expect(mergeEdgesData(once, e, 5, false)).toEqual(once);
    expect(mergeEdgesData(once, [], 6, true).edgesBetweenTruncated).toBe(true);
    expect(mergeEdgesData(mergeEdgesData(once, [], 6, true), [], 7, false).edgesBetweenTruncated).toBe(true);
  });

  it('9ff9ba0e AC-G83 reconcile removes only nodes owned solely by the refetched root and absent from it', () => {
    let d = mergeWindowData(emptyGraphData(), win([node('a'), node('b'), node('c')], [edge('a', 'b'), edge('b', 'c')]), OV, 1);
    d = mergeWindowData(d, win([node('c'), node('d')], [edge('c', 'd')]), nbr('c'), 2);
    const { data, removed } = reconcileData(d, win([node('a'), node('c')], []), OV, 3);
    expect(removed.map((n) => n.id)).toEqual(['b']);
    expect(Object.keys(data.nodes).sort()).toEqual(['a', 'c', 'd']);
    expect(data.nodes['c']?.owners).toEqual([nbr('c').key, OV.key].sort());
    expect(Object.keys(data.edges)).toEqual([edge('c', 'd').id]);
  });

  it('9ff9ba0e AC-G40 a reconcile whose seq is older than the root it targets changes nothing (M3 stale seq)', () => {
    const d = mergeWindowData(emptyGraphData(), win([node('a'), node('b')]), OV, 5);
    const { data, removed } = reconcileData(d, win([node('a')]), OV, 3);
    expect(removed).toEqual([]);
    expect(data).toBe(d);
  });

  it('9ff9ba0e AC-UI38 a refetched first page never removes nodes loaded from later pages (M3 paginated root)', () => {
    let d = mergeWindowData(emptyGraphData(), win([node('a'), node('b')], [edge('a', 'b')], { next: 'p2' }), OV, 1);
    d = mergeWindowData(d, win([node('c'), node('d')], [edge('c', 'd')], { next: 'p3' }), OV, 2);
    const { data, removed } = reconcileData(d, win([node('a'), node('b')], [edge('a', 'b')], { next: 'p2' }), OV, 3);
    expect(removed).toEqual([]);
    expect(Object.keys(data.nodes).sort()).toEqual(['a', 'b', 'c', 'd']);
    expect(Object.keys(data.edges).sort()).toEqual([edge('a', 'b').id, edge('c', 'd').id].sort());
  });

  it('9ff9ba0e AC-UI38 a refetch that was cut off without a cursor cannot prove absence either (M3 truncated)', () => {
    const d = mergeWindowData(emptyGraphData(), win([node('a'), node('b')]), OV, 1);
    const { data, removed } = reconcileData(d, win([node('a')], [], { truncated: true }), OV, 2);
    expect(removed).toEqual([]);
    expect(Object.keys(data.nodes).sort()).toEqual(['a', 'b']);
  });

  it('9ff9ba0e AC-UI38 a complete refetch (no cursor, not truncated) still removes what the root no longer reports (M3 control)', () => {
    const d = mergeWindowData(emptyGraphData(), win([node('a'), node('b')], [], { next: 'p2' }), OV, 1);
    const { data, removed } = reconcileData(d, win([node('a')]), OV, 2);
    expect(removed.map((n) => n.id)).toEqual(['b']);
    expect(Object.keys(data.nodes)).toEqual(['a']);
  });
});
