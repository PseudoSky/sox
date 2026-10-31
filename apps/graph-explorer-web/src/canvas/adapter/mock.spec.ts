/**
 * Tier: unit + shared contract (MockRendererAdapter against the adapter contract).
 * Failure mode guarded: the mock drifting from the RendererAdapter contract, which would make every jsdom component spec pass against behaviour the real adapter does not have.
 * Fidelity gap: the mock is a model of sigma: the same contract runs against real sigma in the tier-P script (contract-sigma.json).
 */
import { describe, expect, it, vi } from 'vitest';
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

  describe('pointer routing through pickNode (7aa7ca41 AC-UI54, backlog f67d20a8)', () => {
    const n = (id: string, x: number, y: number, over: Record<string, unknown> = {}) => ({ id, x, y, size: 2, colorSlot: 0, shape: 'circle' as const, label: null, meta: false, state: 'default' as const, expired: false, pinned: false, ...over });
    const setup = () => {
      const a = new MockRendererAdapter();
      const seen: string[] = [];
      a.mount(
        document.createElement('div'),
        {
          ...noopEvents(),
          onNodeHover: (id, x, y) => seen.push(`hover:${id}@${x},${y}`),
          onNodeClick: (id, m) => seen.push(`click:${id}${m.shift ? ':shift' : ''}`),
          onNodeDoubleClick: (id) => seen.push(`dblclick:${id}`),
          onStageClick: () => seen.push('stage'),
        },
        CONTRACT_THEME,
      );
      a.apply({ addNodes: [n('dot', 100, 100), n('meta', 200, 100, { size: 14, meta: true })] });
      return { a, seen };
    };

    it('f67d20a8 AC-UI54 hover, click, double-click, drag-start and context menu each call pickNode and use its answer', () => {
      const { a, seen } = setup();
      const picked = vi.spyOn(a, 'pickNode');
      a.pointer.move(104, 100, 304, 150);
      a.pointer.click(97, 102, { shift: true });
      a.pointer.doubleClick(205, 100);
      expect(a.pointer.down(100, 105)).toBe('dot');
      expect(a.dragTarget).toBe('dot');
      expect(a.pointer.contextMenu(210, 100)).toBe('meta');
      a.pointer.click(500, 500);
      expect(picked).toHaveBeenCalledTimes(6);
      expect(seen).toEqual(['hover:dot@304,150', 'click:dot:shift', 'dblclick:meta', 'stage']);
    });

    it('f67d20a8 AC-UI54 hover fires on a change of picked node only, and leave clears it once', () => {
      const { a, seen } = setup();
      a.pointer.move(100, 100);
      a.pointer.move(103, 100);
      a.pointer.move(150, 100);
      a.pointer.move(150, 100);
      a.pointer.move(200, 100);
      a.pointer.leave();
      a.pointer.leave();
      expect(seen).toEqual(['hover:dot@100,100', 'hover:null@150,100', 'hover:meta@200,100', 'hover:null@0,0']);
    });

    it('f67d20a8 AC-UI54 with a viewport the mock projects through the camera, so a pick follows the pan', () => {
      const a = new MockRendererAdapter({ viewport: { width: 800, height: 600 } });
      a.mount(document.createElement('div'), noopEvents(), CONTRACT_THEME);
      a.apply({ addNodes: [n('dot', 0.5, 0.5)] });
      a.setCamera({ x: 0.5, y: 0.5, ratio: 1 }, { animate: false });
      expect(a.pickNode(400, 300)).toBe('dot');
      a.setCamera({ x: 100.5, y: 0.5 }, { animate: false }); // camera moved 100 units right: the node is 100 px left of centre
      expect(a.pickNode(400, 300)).toBeNull();
      expect(a.pickNode(300, 300)).toBe('dot');
    });

    it('f67d20a8 AC-UI54 pickNode answers null before mount and after destroy', () => {
      const a = new MockRendererAdapter();
      expect(a.pickNode(0, 0)).toBeNull();
      a.mount(document.createElement('div'), noopEvents(), CONTRACT_THEME);
      a.apply({ addNodes: [n('dot', 0, 0)] });
      expect(a.pickNode(0, 0)).toBe('dot');
      a.destroy();
      expect(a.pickNode(0, 0)).toBeNull();
    });
  });
});
