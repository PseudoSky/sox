/**
 * Tier: unit + shared contract (MockRendererAdapter against the adapter contract).
 * Failure mode guarded: the mock drifting from the RendererAdapter contract, which would make every jsdom component spec pass against behaviour the real adapter does not have.
 * Fidelity gap: the mock is a model of sigma: the same contract runs against real sigma in the tier-P script (contract-sigma.json).
 */
import { describe, expect, it } from 'vitest';
import { runRendererAdapterContract } from './contract';
import { MockRendererAdapter } from './mock';
import { noopEvents, CONTRACT_THEME } from './contract';
import type { RendererAdapter } from './types';

// The shared contract suite, run on the mock (the real sigma adapter runs it in the tier-P browser script).
runRendererAdapterContract((): RendererAdapter => new MockRendererAdapter(), { describe, it, expect });

describe('MockRendererAdapter', () => {
  it('7aa7ca41 AC-UI2 implements RendererAdapter, needs no WebGL, and records every call', () => {
    const a = new MockRendererAdapter();
    a.mount(document.createElement('div'), noopEvents(), CONTRACT_THEME);
    a.setCamera({ ratio: 2 }, { animate: false });
    expect(a.capabilities.id).toBe('mock');
    expect(a.calls.map((c) => c.method)).toEqual(['mount', 'setCamera']);
  });

  it('7aa7ca41 AC-UI2 failMount throws the WEBGL2_UNAVAILABLE UiError a real adapter throws', () => {
    const a = new MockRendererAdapter({ failMount: true });
    expect(() => a.mount(document.createElement('div'), noopEvents(), CONTRACT_THEME)).toThrowError(
      expect.objectContaining({ code: 'E_INTERNAL', message: 'WEBGL2_UNAVAILABLE' }) as Error,
    );
  });

  it('7aa7ca41 AC-UI2 scripted events reach the mounted handlers and stop after destroy', () => {
    const a = new MockRendererAdapter();
    const seen: string[] = [];
    a.mount(document.createElement('div'), { ...noopEvents(), onNodeClick: (id) => seen.push(`click:${id}`), onStageClick: () => seen.push('stage') }, CONTRACT_THEME);
    a.emit.click('n1');
    a.emit.stageClick();
    a.destroy();
    a.emit.click('n2');
    expect(seen).toEqual(['click:n1', 'stage']);
    expect(a.destroyCount).toBe(1);
  });

  it('7aa7ca41 AC-UI2 removing a node removes its edges, and an edge to a missing node is ignored', () => {
    const a = new MockRendererAdapter();
    const n = (id: string, x: number) => ({ id, x, y: 0, size: 4, colorSlot: 0, shape: 'circle' as const, label: null, meta: false, state: 'default' as const, expired: false, pinned: false });
    const e = (id: string, source: string, target: string) => ({ id, source, target, colorSlot: 0, width: 1, dashed: false, arrow: false, hidden: false, dimmed: false });
    a.apply({ addNodes: [n('a', 0), n('b', 1)], addEdges: [e('e1', 'a', 'b'), e('e2', 'a', 'ghost')] });
    expect([...a.edges.keys()]).toEqual(['e1']);
    a.apply({ removeNodes: ['b'] });
    expect(a.edges.size).toBe(0);
  });
});
