/**
 * Tier: unit (real SigmaRendererAdapter, never mounted, no WebGL).
 * Failure mode guarded: graph bookkeeping bugs in apply / nodePositions / removeNodes that need no GL context.
 * Fidelity gap: anything that needs a GL context or a mounted sigma (picking, camera, hulls, overlay) is NOT covered here; see sigma-mounted.spec.ts (fake sigma) and the tier-P script.
 */
/**
 * The sigma adapter's graph bookkeeping, exercised without WebGL (`apply` and `nodePositions` need no mounted renderer).
 * Everything that needs a real GL context is in the tier-P script src/canvas/perf/run.mjs.
 *
 * Seeded fault (red evidence): `multi: false` in the adapter's Graph options. The first spec then throws
 * `UsageGraphError: ... an edge linking "a" to "b" already exists` (found by the tier-P trace on a 12000-edge window).
 */
import { describe, expect, it, vi } from 'vitest';
import type { createSigmaAdapter as CreateSigmaAdapter } from './sigma';
import type { RenderEdge, RenderNode } from './types';

const node = (id: string, x: number, y: number): RenderNode => ({
  id, x, y, size: 6, colorSlot: 0, shape: 'circle', label: null, meta: false, state: 'default', expired: false, pinned: false,
});
const edge = (id: string, source: string, target: string): RenderEdge => ({
  id, source, target, colorSlot: 1, width: 1, dashed: false, arrow: false, hidden: false, dimmed: false,
});

// sigma reads WebGL globals when its module loads; jsdom has none, so give it inert constructors before it is imported.
const { createSigmaAdapter } = await vi.hoisted(async () => {
  const g = globalThis as Record<string, unknown>;
  for (const name of ['WebGLRenderingContext', 'WebGL2RenderingContext']) g[name] ??= class {};
  return import('./sigma') as Promise<{ createSigmaAdapter: typeof CreateSigmaAdapter }>;
});

describe('createSigmaAdapter graph bookkeeping', () => {
  it('7aa7ca41 AC-UI3 two relations between the same pair of nodes are both kept (the wire allows parallel edges)', () => {
    const a = createSigmaAdapter();
    expect(() =>
      a.apply({ addNodes: [node('a', 0, 0), node('b', 10, 0)], addEdges: [edge('a|CALLS|b', 'a', 'b'), edge('a|IMPORTS|b', 'a', 'b'), edge('b|CALLS|a', 'b', 'a')] }),
    ).not.toThrow();
    expect(a.nodePositions().size).toBe(2);
    a.apply({ removeEdges: ['a|CALLS|b'] });
    expect(() => a.apply({ addEdges: [edge('a|CALLS|b', 'a', 'b')] })).not.toThrow();
  });

  it('7aa7ca41 AC-UI3 a self loop or an edge to an unknown node is skipped, not thrown', () => {
    const a = createSigmaAdapter();
    expect(() => a.apply({ addNodes: [node('a', 0, 0)], addEdges: [edge('l', 'a', 'a'), edge('g', 'a', 'ghost')] })).not.toThrow();
  });
});
