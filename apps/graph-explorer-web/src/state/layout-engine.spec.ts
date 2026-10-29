import type { WireEdge, WireNode } from '@adhd/sox-graph-source/wire';
import { describe, expect, it, vi } from 'vitest';
import { NoopLayoutEngine, type LayoutEngine, type XY } from './layout-engine';

const n = (id: string, over: Partial<WireNode> = {}): WireNode => ({ id, kind: 'entity', label: id, ...over });

describe('LayoutEngine interface file', () => {
  it('9ff9ba0e AC-G82 exports a NoopLayoutEngine that implements the LayoutEngine interface', async () => {
    const engine: LayoutEngine = new NoopLayoutEngine();
    const signal = new AbortController().signal;
    const placed = await engine.place({ incoming: [n('a', { x: 1, y: 2 }), n('b')], edges: [], pinned: new Map(), signal, budgetMs: 100, animate: false });
    expect(placed.get('a')).toEqual({ x: 1, y: 2 });
    expect(placed.get('b')).toEqual({ x: 0, y: 0 });
    const all = await engine.layoutAll({ nodes: [n('a'), n('c', { x: 5, y: 6 })], edges: [], signal });
    expect([...all.keys()]).toEqual(['a', 'c']);
    expect(all.get('c')).toEqual({ x: 5, y: 6 });
  });

  it('9ff9ba0e AC-G82 place seeds unplaced nodes at the anchor and never mutates its input', async () => {
    const engine = new NoopLayoutEngine();
    const incoming = [n('a')];
    const anchor: XY = { x: 9, y: 9 };
    const placed = await engine.place({ incoming, edges: [], pinned: new Map(), anchor, signal: new AbortController().signal, budgetMs: 1, animate: true });
    expect(placed.get('a')).toEqual({ x: 9, y: 9 });
    expect(placed.get('a')).not.toBe(anchor);
    expect(incoming).toEqual([n('a')]);
  });

  it('9ff9ba0e AC-G82 a spy implementing the interface type-checks, so G-10 can inject one without G-8', async () => {
    const edges: readonly WireEdge[] = [];
    const spy: LayoutEngine = {
      place: vi.fn(async () => new Map<string, XY>()),
      layoutAll: vi.fn(async () => new Map<string, XY>()),
    };
    await spy.place({ incoming: [], edges, pinned: new Map(), signal: new AbortController().signal, budgetMs: 1, animate: false });
    expect(spy.place).toHaveBeenCalledTimes(1);
    expect(spy.layoutAll).not.toHaveBeenCalled();
  });
});
