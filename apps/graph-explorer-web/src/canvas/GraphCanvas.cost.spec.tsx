/**
 * Tier: component integration (jsdom + `MockRendererAdapter`, real `GraphCanvas`).
 * Failure modes guarded: (M9) a selection or keyboard-focus change recomputed every community hull (grouping, sorting,
 * the cache key over all members) although no membership or position changed; (L14) a renderer that forces a label on the
 * hovered node pushed the drawn labels past the level budget / the 150 ceiling; (M6) the layout engine (and the worker it
 * owns) was never told the canvas was gone, so an idle ForceAtlas2 worker lived for the page's lifetime.
 * Fidelity gap: the mock counts calls, it does not measure time; the hull maths and the real overlay costs are covered by
 * adapter/sigma-mounted.spec.ts (fake sigma) and the tier-P run. `forcesHoverLabel` on the mock is a declared capability,
 * not sigma's behaviour; that sigma really forces hover labels is asserted in adapter/sigma-mounted.spec.ts.
 *
 * Seeded faults (red evidence): computing hulls inside `draw()` again (instead of the memo) fails the hull specs; passing
 * `reserve: 0` fails the L14 specs; removing the `dispose` calls from the unmount / engine-change cleanups fails M6.
 */
import { render, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { LayoutEngine } from '../state/layout-engine';
import { MockRendererAdapter } from './adapter/mock';
import { GraphCanvas } from './GraphCanvas';
import { createLayoutEngine, inlineRunner } from './layout/engine';
import { LABEL_BUDGET_L0, LABEL_BUDGET_L1, LABEL_BUDGET_L2, LABEL_BUDGET_L3 } from './limits';
import type { LodLevel } from './lod';
import { canvasProps, visibleGraph, wnode } from './testing';

const members = (c: string, n: number) => Array.from({ length: n }, (_v, i) => wnode(`${c}${i}`, { communityId: c }));
const hullGraph = visibleGraph([...members('c1', 4), ...members('c2', 3)]);

describe('hull recomputation', () => {
  it('7aa7ca41 AC-UI49 a selection-only or keyboard-focus-only change does not recompute the hulls', async () => {
    const community = vi.fn((id: string) => ({ label: `Community ${id}`, memberCount: 10 }));
    const props = canvasProps({ graph: hullGraph, community });
    const ui = render(<GraphCanvas {...props} />);
    const mock = props.renderer;
    await waitFor(() => expect(mock.hulls).toHaveLength(2));
    const computed = community.mock.calls.length;
    expect(computed).toBeGreaterThan(0);
    const setHulls = mock.callsTo('setHulls').length;
    ui.rerender(<GraphCanvas {...props} selection={{ selectedId: 'c10', hoveredId: null, keyboardFocusId: null }} />);
    await waitFor(() => expect(mock.nodes.get('c10')?.state).toBe('selected'));
    ui.rerender(<GraphCanvas {...props} selection={{ selectedId: 'c10', hoveredId: null, keyboardFocusId: 'c21' }} />);
    await waitFor(() => expect(mock.nodes.get('c21')?.state).toBe('focused'));
    ui.rerender(<GraphCanvas {...props} searchMatchIds={new Set(['c11'])} selection={{ selectedId: null, hoveredId: null, keyboardFocusId: null }} />);
    await waitFor(() => expect(mock.nodes.get('c11')?.state).toBe('match'));
    expect(community.mock.calls.length).toBe(computed);
    expect(mock.callsTo('setHulls').length).toBe(setHulls);
  });

  it('7aa7ca41 AC-UI49 a membership change (a node joins a community) does recompute and re-push the hulls', async () => {
    const community = vi.fn((id: string) => ({ label: `Community ${id}`, memberCount: 10 }));
    const props = canvasProps({ graph: hullGraph, community });
    const ui = render(<GraphCanvas {...props} />);
    const mock = props.renderer;
    await waitFor(() => expect(mock.hulls).toHaveLength(2));
    const computed = community.mock.calls.length;
    ui.rerender(<GraphCanvas {...props} graph={visibleGraph([...members('c1', 4), ...members('c2', 4)])} />);
    await waitFor(() => expect(mock.hulls.find((h) => h.id === 'c2')?.memberIds).toHaveLength(4));
    expect(community.mock.calls.length).toBeGreaterThan(computed);
  });
});

describe('labels never exceed the budget when the renderer forces a hover label', () => {
  const big = visibleGraph(Array.from({ length: 400 }, (_v, i) => wnode(`n${String(i).padStart(3, '0')}`, { degree: i })));
  const budgets: Record<LodLevel, number> = { 0: LABEL_BUDGET_L0, 1: LABEL_BUDGET_L1, 2: LABEL_BUDGET_L2, 3: LABEL_BUDGET_L3 };

  it('7aa7ca41 AC-G43 with forcesHoverLabel one slot stays free at every LOD: chosen labels + the forced one <= the level budget (<= 150 / 12)', async () => {
    for (const lod of [0, 1, 2, 3] as LodLevel[]) {
      const renderer = new MockRendererAdapter({ forcesHoverLabel: true });
      const ui = render(<GraphCanvas {...canvasProps({ graph: big, renderer, lod })} />);
      await waitFor(() => expect(renderer.nodes.size).toBe(400));
      const labelled = [...renderer.nodes.values()].filter((n) => n.label !== null).length;
      expect(labelled, `lod ${lod}`).toBe(budgets[lod] - 1);
      expect(labelled + 1).toBeLessThanOrEqual(Math.min(budgets[lod], 150));
      ui.unmount();
    }
  });

  it('7aa7ca41 AC-G43 a renderer that forces nothing still gets the full budget', async () => {
    const renderer = new MockRendererAdapter();
    render(<GraphCanvas {...canvasProps({ graph: big, renderer, lod: 0 })} />);
    await waitFor(() => expect(renderer.nodes.size).toBe(400));
    expect([...renderer.nodes.values()].filter((n) => n.label !== null)).toHaveLength(LABEL_BUDGET_L0);
  });
});

describe('layout engine lifecycle', () => {
  const disposable = (): LayoutEngine & { dispose: ReturnType<typeof vi.fn> } => ({ ...createLayoutEngine(inlineRunner), dispose: vi.fn() });

  it('7aa7ca41 AC-G42 unmounting the canvas disposes the layout engine (its idle worker is terminated)', async () => {
    const layoutEngine = disposable();
    const props = canvasProps({ graph: hullGraph, layoutEngine });
    const ui = render(<GraphCanvas {...props} />);
    await waitFor(() => expect(props.renderer.nodes.size).toBe(7));
    expect(layoutEngine.dispose).not.toHaveBeenCalled();
    ui.unmount();
    expect(layoutEngine.dispose).toHaveBeenCalledTimes(1);
  });

  it('7aa7ca41 AC-G42 replacing the engine disposes the old one and leaves the new one alone', async () => {
    const first = disposable();
    const second = disposable();
    const props = canvasProps({ graph: hullGraph, layoutEngine: first });
    const ui = render(<GraphCanvas {...props} />);
    await waitFor(() => expect(props.renderer.nodes.size).toBe(7));
    ui.rerender(<GraphCanvas {...props} layoutEngine={second} />);
    expect(first.dispose).toHaveBeenCalledTimes(1);
    expect(second.dispose).not.toHaveBeenCalled();
    ui.unmount();
    expect(second.dispose).toHaveBeenCalledTimes(1);
  });

  it('7aa7ca41 AC-G42 an engine without dispose (the store\'s NoopLayoutEngine, a test double) is simply left alone', async () => {
    const plain: LayoutEngine = createLayoutEngine(inlineRunner);
    const stripped: LayoutEngine = { place: plain.place, layoutAll: plain.layoutAll };
    const props = canvasProps({ graph: hullGraph, layoutEngine: stripped });
    const ui = render(<GraphCanvas {...props} />);
    await waitFor(() => expect(props.renderer.nodes.size).toBe(7));
    expect(() => ui.unmount()).not.toThrow();
  });
});
