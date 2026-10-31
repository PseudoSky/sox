/**
 * Tier: component integration (jsdom + MockRendererAdapter, real GraphCanvas, inline layout engine).
 * Failure mode guarded: the draw pipeline wiring: what GraphCanvas sends the renderer for a graph, selection, hover and LOD, and that hover/selection/camera never trigger a full redraw.
 * Fidelity gap: jsdom has no WebGL and no layout; the mock renders nothing, so draw cost and picking are only measured by the tier-P script.
 */
/**
 * Seeded faults (red evidence): `renderer.apply({})` inside onNodeHover fails the AC-G44 hover spec; `HULL_MIN_MEMBERS = 99`
 * fails AC-UI49; an uncapped label reducer fails AC-G43/AC-UI6.
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { NodeId } from '@adhd/sox-graph-source/wire';
import type { LayoutEngine, XY } from '../state/layout-engine';
import { MockRendererAdapter } from './adapter/mock';
import { GraphCanvas, type GraphCanvasProps } from './GraphCanvas';
import type { LayoutJob } from './layout/compute';
import { createLayoutEngine, inlineRunner } from './layout/engine';
import { maxDisplacement } from './layout/merge';
import { LABEL_BUDGET_L0, LABEL_BUDGET_L1, LABEL_BUDGET_L2, LABEL_BUDGET_L3, LAYOUT_ALL_BUDGET_MS } from './limits';
import type { LodLevel } from './lod';
import { canvasProps, visibleGraph, wedge, wmeta, wnode, wstub } from './testing';

afterEach(() => {
  vi.useRealTimers();
});

type Props = ReturnType<typeof canvasProps>;

function setup(over: Partial<GraphCanvasProps> & Pick<GraphCanvasProps, 'graph'>): { props: Props; ui: ReturnType<typeof render>; mock: MockRendererAdapter } {
  const props = canvasProps(over);
  const ui = render(<GraphCanvas {...props} />);
  return { props, ui, mock: props.renderer };
}
const again = (ui: ReturnType<typeof render>, props: Props, over: Partial<GraphCanvasProps>): void => ui.rerender(<GraphCanvas {...props} {...over} />);
const positionsOf = (m: MockRendererAdapter): Map<NodeId, XY> => new Map(m.nodePositions());

function spyEngine(): LayoutEngine & { place: ReturnType<typeof vi.fn>; layoutAll: ReturnType<typeof vi.fn> } {
  const real = createLayoutEngine(inlineRunner);
  return { place: vi.fn(real.place.bind(real)), layoutAll: vi.fn(real.layoutAll.bind(real)) };
}

const around = [wnode('p1', { degree: 4 }), wnode('p2', { degree: 3 }), wnode('p3', { degree: 2 }), wnode('p4')];
const aroundEdges = [wedge('p1', 'p2'), wedge('p2', 'p3'), wedge('p3', 'p4'), wedge('m', 'p1', { aggregated: true, weight: 5 })];
const collapsed = visibleGraph([...around, wmeta('m', 40, { degree: 40 })], aroundEdges);
const members = Array.from({ length: 40 }, (_v, i) => wnode(`k${i}`, { communityId: 'm' }));
const memberEdges = members.slice(1).map((n) => wedge('k0', n.id));
const expanded = visibleGraph([...around, ...members], [...aroundEdges.slice(0, 3), ...memberEdges, wedge('k0', 'p1')]);

describe('GraphCanvas mounting (mock renderer)', () => {
  it('7aa7ca41 AC-UI2 mounts the injected renderer, draws the visible graph through it, and destroys it on unmount', async () => {
    const { ui, mock } = setup({ graph: collapsed });
    expect(mock.mounted).toBe(true);
    await waitFor(() => expect(mock.nodes.size).toBe(5));
    expect(mock.edges.size).toBe(4);
    ui.unmount();
    expect(mock.destroyCount).toBe(1);
  });

  it('7aa7ca41 AC-UI2 exposes the canvas as a labelled, focusable group with instructions for assistive technology', async () => {
    setup({ graph: collapsed });
    const group = screen.getByTestId('graph-canvas');
    expect(group).toHaveAttribute('role', 'group');
    expect(group).toHaveAttribute('aria-roledescription', 'graph canvas');
    expect(group).toHaveAttribute('tabindex', '0');
    const described = document.getElementById(group.getAttribute('aria-describedby') ?? '');
    expect(described?.textContent).toMatch(/arrow keys/i);
    expect(group.querySelector('.gx-canvas__stage')).toHaveAttribute('aria-hidden', 'true');
  });

  it('7aa7ca41 AC-UI2 a renderer that cannot start reports WEBGL2_UNAVAILABLE through onRendererError and draws nothing', async () => {
    const onRendererError = vi.fn();
    const renderer = new MockRendererAdapter({ failMount: true });
    setup({ graph: collapsed, renderer, onRendererError });
    expect(onRendererError).toHaveBeenCalledWith(expect.objectContaining({ code: 'E_INTERNAL', message: 'WEBGL2_UNAVAILABLE' }));
    await act(async () => {
      await Promise.resolve();
    });
    expect(renderer.nodes.size).toBe(0);
  });

  it('7aa7ca41 AC-UI2 a lost WebGL context is reported as a renderer error', async () => {
    const onRendererError = vi.fn();
    const { mock } = setup({ graph: collapsed, onRendererError });
    mock.emit.contextLost();
    expect(onRendererError).toHaveBeenCalledWith(expect.objectContaining({ message: 'WEBGL_CONTEXT_LOST' }));
  });
});

describe('expand and collapse (positions)', () => {
  it('7aa7ca41 AC-G42 expanding a meta-node replaces it with its members and every pre-existing node keeps displacement exactly 0', async () => {
    const { ui, props, mock } = setup({ graph: collapsed });
    await waitFor(() => expect(mock.nodes.size).toBe(5));
    const before = positionsOf(mock);
    again(ui, props, { graph: expanded });
    await waitFor(() => expect(mock.nodes.size).toBe(44));
    expect(mock.nodes.has('m')).toBe(false);
    const after = positionsOf(mock);
    const survivors = new Map([...before].filter(([id]) => id !== 'm'));
    expect(survivors.size).toBe(4);
    expect(maxDisplacement(survivors, after)).toBe(0);
    for (const m of members) expect(after.has(m.id)).toBe(true);
  });

  it('7aa7ca41 AC-UI4 the first paint is one layoutAll; the expansion is one place with every existing node pinned and the meta-node position as anchor', async () => {
    const layoutEngine = spyEngine();
    const { ui, props, mock } = setup({ graph: collapsed, layoutEngine });
    await waitFor(() => expect(mock.nodes.size).toBe(5));
    expect(layoutEngine.layoutAll).toHaveBeenCalledTimes(1);
    expect(layoutEngine.place).not.toHaveBeenCalled();
    const metaAt = mock.nodes.get('m') as { x: number; y: number };
    again(ui, props, { graph: expanded });
    await waitFor(() => expect(mock.nodes.size).toBe(44));
    expect(layoutEngine.layoutAll).toHaveBeenCalledTimes(1);
    expect(layoutEngine.place).toHaveBeenCalledTimes(1);
    const req = layoutEngine.place.mock.calls[0]![0] as Parameters<LayoutEngine['place']>[0];
    expect([...req.pinned.keys()].sort()).toEqual(['m', 'p1', 'p2', 'p3', 'p4']);
    expect(req.incoming.map((n) => n.id).sort()).toEqual(members.map((m) => m.id).sort());
    expect(req.anchor).toEqual({ x: metaAt.x, y: metaAt.y });
    expect(req.animate).toBe(true);
    expect(req.budgetMs).toBeLessThanOrEqual(1500);
  });

  it('7aa7ca41 AC-UI4 pinned positions are the book\'s, even if the renderer moved a node: layout never reads renderer coordinates', async () => {
    const layoutEngine = spyEngine();
    const { ui, props, mock } = setup({ graph: collapsed, layoutEngine });
    await waitFor(() => expect(mock.nodes.size).toBe(5));
    const p1 = mock.nodes.get('p1') as { x: number; y: number };
    mock.setPositions(new Map([['p1', { x: p1.x + 999, y: p1.y }]]));
    again(ui, props, { graph: expanded });
    await waitFor(() => expect(mock.nodes.size).toBe(44));
    const req = layoutEngine.place.mock.calls[0]![0] as Parameters<LayoutEngine['place']>[0];
    expect(req.pinned.get('p1')).toEqual({ x: p1.x, y: p1.y });
  });

  it('7aa7ca41 AC-UI5 collapsing removes the members and restores the meta-node at its saved position', async () => {
    const { ui, props, mock } = setup({ graph: collapsed });
    await waitFor(() => expect(mock.nodes.size).toBe(5));
    const metaAt = { ...(mock.nodes.get('m') as { x: number; y: number }) };
    again(ui, props, { graph: expanded });
    await waitFor(() => expect(mock.nodes.has('m')).toBe(false));
    again(ui, props, { graph: collapsed });
    await waitFor(() => expect(mock.nodes.has('m')).toBe(true));
    expect(mock.nodes.size).toBe(5);
    const back = mock.nodes.get('m') as { x: number; y: number };
    expect({ x: back.x, y: back.y }).toEqual({ x: metaAt.x, y: metaAt.y });
    for (const m of members) expect(mock.nodes.has(m.id)).toBe(false);
  });

  it('7aa7ca41 AC-UI5 re-expanding after a collapse puts the members back where they were (the book keeps them) without another layout', async () => {
    const layoutEngine = spyEngine();
    const { ui, props, mock } = setup({ graph: collapsed, layoutEngine });
    await waitFor(() => expect(mock.nodes.size).toBe(5));
    again(ui, props, { graph: expanded });
    await waitFor(() => expect(mock.nodes.size).toBe(44));
    const first = positionsOf(mock);
    again(ui, props, { graph: collapsed });
    await waitFor(() => expect(mock.nodes.size).toBe(5));
    again(ui, props, { graph: expanded });
    await waitFor(() => expect(mock.nodes.size).toBe(44));
    expect(layoutEngine.place).toHaveBeenCalledTimes(1);
    expect(maxDisplacement(new Map([...first].filter(([id]) => id.startsWith('k'))), positionsOf(mock))).toBe(0);
  });

  it('7aa7ca41 AC-UI4 a layout that fails still draws every node (seeded beside the anchor) and logs the failure', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const failing: LayoutEngine = { place: () => Promise.reject(new Error('worker died')), layoutAll: () => Promise.reject(new Error('worker died')) };
    const { mock } = setup({ graph: collapsed, layoutEngine: failing });
    await waitFor(() => expect(mock.nodes.size).toBe(5));
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it('7aa7ca41 AC-UI4 a superseded layout is aborted and never applied: only the latest graph is drawn', async () => {
    const aborted: boolean[] = [];
    let release: (() => void) | undefined;
    const slow: LayoutEngine = {
      layoutAll: (req) =>
        new Promise((resolve, reject) => {
          req.signal.addEventListener('abort', () => {
            aborted.push(true);
            reject(new DOMException('aborted', 'AbortError'));
          });
          release = () => resolve(new Map(req.nodes.map((n, i) => [n.id, { x: i, y: i }] as const)));
        }),
      place: () => Promise.reject(new Error('unused')),
    };
    const { ui, props, mock } = setup({ graph: collapsed, layoutEngine: slow });
    again(ui, props, { graph: visibleGraph([wnode('only')]) });
    await waitFor(() => expect(aborted).toEqual([true]));
    release?.();
    await waitFor(() => expect(mock.nodes.size).toBe(1));
    expect([...mock.nodes.keys()]).toEqual(['only']);
  });
});

describe('labels by LOD', () => {
  const big = visibleGraph(Array.from({ length: 400 }, (_v, i) => wnode(`n${String(i).padStart(3, '0')}`, { degree: i })));
  it('7aa7ca41 AC-G43 the renderer receives at most the level budget of labels at every LOD, and never more than 150', async () => {
    const budgets: Record<LodLevel, number> = { 0: LABEL_BUDGET_L0, 1: LABEL_BUDGET_L1, 2: LABEL_BUDGET_L2, 3: LABEL_BUDGET_L3 };
    for (const lod of [0, 1, 2, 3] as LodLevel[]) {
      const { mock, ui } = setup({ graph: big, lod });
      await waitFor(() => expect(mock.nodes.size).toBe(400));
      const labelled = [...mock.nodes.values()].filter((n) => n.label !== null);
      expect(labelled.length, `lod ${lod}`).toBe(budgets[lod]);
      expect(labelled.length).toBeLessThanOrEqual(150);
      ui.unmount();
    }
  });

  it('7aa7ca41 AC-UI6 changing the LOD relabels through updateNodes without re-placing anything', async () => {
    const layoutEngine = spyEngine();
    const { ui, props, mock } = setup({ graph: big, lod: 1, layoutEngine });
    await waitFor(() => expect(mock.nodes.size).toBe(400));
    again(ui, props, { lod: 3 });
    await waitFor(() => expect([...mock.nodes.values()].filter((n) => n.label !== null).length).toBe(150));
    expect(layoutEngine.layoutAll).toHaveBeenCalledTimes(1);
  });

  it('7aa7ca41 AC-UI6 the selected and the keyboard-focused node are labelled even when they rank last', async () => {
    const { mock } = setup({ graph: big, lod: 0, selection: { selectedId: 'n000', hoveredId: null, keyboardFocusId: 'n001' } });
    await waitFor(() => expect(mock.nodes.size).toBe(400));
    expect(mock.nodes.get('n000')?.label).toBe('n000');
    expect(mock.nodes.get('n001')?.label).toBe('n001');
    expect([...mock.nodes.values()].filter((n) => n.label !== null).length).toBe(LABEL_BUDGET_L0);
  });
});

describe('hover (no re-render of the canvas)', () => {
  it('7aa7ca41 AC-UI7 hover shows the tooltip after 120 ms with zero additional renders of GraphCanvas', async () => {
    const renderProbe = vi.fn();
    const onHover = vi.fn();
    const { mock } = setup({ graph: collapsed, renderProbe, onHover });
    await waitFor(() => expect(mock.nodes.size).toBe(5));
    vi.useFakeTimers();
    const rendersBefore = renderProbe.mock.calls.length;
    expect(rendersBefore).toBeGreaterThan(0);
    act(() => mock.emit.hover('p1', 100, 80));
    expect(screen.queryByTestId('node-tooltip')).toBeNull();
    act(() => {
      vi.advanceTimersByTime(119);
    });
    expect(screen.queryByTestId('node-tooltip')).toBeNull();
    act(() => {
      vi.advanceTimersByTime(1);
    });
    const tip = screen.getByTestId('node-tooltip');
    expect(tip).toHaveTextContent('p1');
    expect(tip).toHaveTextContent('entity, 4 connections');
    expect(tip).toHaveAttribute('role', 'tooltip');
    expect(onHover).toHaveBeenCalledWith('p1');
    expect(renderProbe.mock.calls.length).toBe(rendersBefore);
    act(() => mock.emit.hover(null));
    expect(screen.queryByTestId('node-tooltip')).toBeNull();
    expect(renderProbe.mock.calls.length).toBe(rendersBefore);
  });

  it('7aa7ca41 AC-UI7 AC-UI54 f67d20a8 a pointer moving onto and off nodes (resolved by pickNode) shows the tooltip with zero renders of GraphCanvas and zero applies', async () => {
    const renderProbe = vi.fn();
    const onHover = vi.fn();
    const { mock } = setup({ graph: collapsed, renderProbe, onHover });
    await waitFor(() => expect(mock.nodes.size).toBe(5));
    const p1 = mock.nodes.get('p1') as { x: number; y: number };
    const rendersBefore = renderProbe.mock.calls.length;
    const appliesBefore = mock.callsTo('apply').length;
    const picks = mock.callsTo('pickNode').length;
    vi.useFakeTimers();
    // 4 px off the centre of a size-<=6 node: inside the MIN_HIT_RADIUS_PX = 6 floor
    act(() => void mock.pointer.move(p1.x + 4, p1.y));
    expect(mock.callsTo('pickNode').length).toBeGreaterThan(picks);
    expect(onHover).toHaveBeenLastCalledWith('p1');
    act(() => {
      vi.advanceTimersByTime(120);
    });
    expect(screen.getByTestId('node-tooltip')).toHaveTextContent('p1');
    act(() => void mock.pointer.move(p1.x + 4, p1.y + 1)); // same node: no new hover event
    expect(onHover).toHaveBeenCalledTimes(1);
    act(() => void mock.pointer.move(p1.x + 4000, p1.y)); // empty canvas
    expect(onHover).toHaveBeenLastCalledWith(null);
    expect(screen.queryByTestId('node-tooltip')).toBeNull();
    expect(renderProbe.mock.calls.length).toBe(rendersBefore);
    expect(mock.callsTo('apply').length).toBe(appliesBefore);
  });

  it('7aa7ca41 AC-UI54 f67d20a8 click, double-click and a click on empty canvas are all resolved by pickNode', async () => {
    const onSelect = vi.fn();
    const onExpandRequest = vi.fn();
    const { mock } = setup({ graph: collapsed, onSelect, onExpandRequest });
    await waitFor(() => expect(mock.nodes.size).toBe(5));
    const p2 = mock.nodes.get('p2') as { x: number; y: number };
    const before = mock.callsTo('pickNode').length;
    act(() => void mock.pointer.click(p2.x - 3, p2.y + 3));
    expect(onSelect).toHaveBeenLastCalledWith('p2', 'pointer');
    act(() => void mock.pointer.doubleClick(p2.x + 2, p2.y));
    expect(onExpandRequest).toHaveBeenLastCalledWith('p2');
    act(() => void mock.pointer.click(p2.x + 4000, p2.y));
    expect(onSelect).toHaveBeenLastCalledWith(null, 'pointer');
    expect(mock.callsTo('pickNode').length - before).toBe(3);
    expect(mock.pointer.down(p2.x, p2.y)).toBe('p2');
    expect(mock.dragTarget).toBe('p2');
    expect(mock.pointer.contextMenu(p2.x, p2.y)).toBe('p2');
  });

  it('7aa7ca41 AC-G44 hovering never re-applies the graph to the renderer (the whole graph is not redrawn)', async () => {
    const { mock } = setup({ graph: collapsed });
    await waitFor(() => expect(mock.nodes.size).toBe(5));
    const applies = mock.callsTo('apply').length;
    vi.useFakeTimers();
    act(() => mock.emit.hover('p2', 5, 5));
    act(() => {
      vi.advanceTimersByTime(200);
    });
    act(() => mock.emit.hover('p3', 5, 5));
    act(() => {
      vi.advanceTimersByTime(200);
    });
    expect(screen.getByTestId('node-tooltip')).toHaveTextContent('p3');
    expect(mock.callsTo('apply').length).toBe(applies);
  });

  it('7aa7ca41 AC-UI7 moving off a node before 120 ms cancels the tooltip; a quick move to another node shows only the last', async () => {
    const { mock } = setup({ graph: collapsed });
    await waitFor(() => expect(mock.nodes.size).toBe(5));
    vi.useFakeTimers();
    act(() => mock.emit.hover('p1', 1, 1));
    act(() => {
      vi.advanceTimersByTime(60);
    });
    act(() => mock.emit.hover('p2', 1, 1));
    act(() => {
      vi.advanceTimersByTime(119);
    });
    expect(screen.queryByTestId('node-tooltip')).toBeNull();
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(screen.getByTestId('node-tooltip')).toHaveTextContent('p2');
  });

  it('7aa7ca41 AC-UI7 camera moves never re-render GraphCanvas and are mirrored to onCameraChange at most once per 100 ms', async () => {
    const renderProbe = vi.fn();
    const onCameraChange = vi.fn();
    const { mock } = setup({ graph: collapsed, renderProbe, onCameraChange });
    await waitFor(() => expect(mock.nodes.size).toBe(5));
    const rendersBefore = renderProbe.mock.calls.length;
    vi.useFakeTimers();
    onCameraChange.mockClear();
    act(() => {
      for (let i = 0; i < 20; i++) mock.emit.camera({ x: 0.5 + i / 100, y: 0.5, ratio: 1, angle: 0 });
    });
    expect(onCameraChange.mock.calls.length).toBeLessThanOrEqual(1);
    act(() => {
      vi.advanceTimersByTime(100);
    });
    expect(onCameraChange.mock.calls.length).toBeLessThanOrEqual(2);
    expect(onCameraChange).toHaveBeenLastCalledWith(expect.objectContaining({ x: 0.5 + 19 / 100 }));
    expect(renderProbe.mock.calls.length).toBe(rendersBefore);
  });
});

describe('pointer events', () => {
  it('7aa7ca41 AC-UI45 click selects, stage click clears, double-click requests expansion, drag end pins and updates the book', async () => {
    const onSelect = vi.fn();
    const onExpandRequest = vi.fn();
    const onDragEnd = vi.fn();
    let book: import('./positions').PositionBook | undefined;
    const { mock } = setup({ graph: collapsed, onSelect, onExpandRequest, onDragEnd, onBook: (b) => (book = b) });
    await waitFor(() => expect(mock.nodes.size).toBe(5));
    mock.emit.click('p1');
    expect(onSelect).toHaveBeenLastCalledWith('p1', 'pointer');
    mock.emit.stageClick();
    expect(onSelect).toHaveBeenLastCalledWith(null, 'pointer');
    mock.emit.doubleClick('m');
    expect(onExpandRequest).toHaveBeenCalledWith('m');
    mock.emit.dragEnd('p2', { x: 7, y: 8 });
    expect(onDragEnd).toHaveBeenCalledWith('p2', { x: 7, y: 8 });
    expect(book?.get('p2')).toEqual({ x: 7, y: 8 });
  });

  it('7aa7ca41 AC-UI45 shift- and meta-click pin the node at its current position instead of selecting it', async () => {
    const onSelect = vi.fn();
    const onDragEnd = vi.fn();
    const { mock } = setup({ graph: collapsed, onSelect, onDragEnd });
    await waitFor(() => expect(mock.nodes.size).toBe(5));
    const at = mock.nodes.get('p3') as { x: number; y: number };
    mock.emit.click('p3', { shift: true });
    mock.emit.click('p3', { meta: true });
    expect(onSelect).not.toHaveBeenCalled();
    expect(onDragEnd).toHaveBeenCalledTimes(2);
    expect(onDragEnd).toHaveBeenCalledWith('p3', { x: at.x, y: at.y });
  });
});

describe('frontier stubs', () => {
  const stubbed = visibleGraph([wnode('a', { label: 'Alpha' }), wnode('b')], [wedge('a', 'b')], [wstub('a', 14), wstub('b', 3, { direction: 'out' }), wstub('b', 9, { direction: 'in', next: 'cursor-b-in' })]);

  it('7aa7ca41 AC-G75 each FrontierStub renders a "+N more" control with N = hiddenCount, labelled with its anchor', async () => {
    const { mock } = setup({ graph: stubbed });
    await waitFor(() => expect(mock.nodes.size).toBe(2));
    const a = screen.getByTestId('stub-a');
    expect(a).toHaveTextContent('+14 more');
    expect(a).toHaveAccessibleName('+14 more, neighbours of Alpha');
    expect(screen.getByTestId('stub-b-out')).toHaveTextContent('+3 more');
    expect(screen.getByTestId('stub-b-in')).toHaveTextContent('+9 more');
  });

  it('7aa7ca41 AC-UI8 activating a stub hands that exact stub (with its next cursor) to onStubActivate', async () => {
    const onStubActivate = vi.fn();
    const { mock } = setup({ graph: stubbed, onStubActivate });
    await waitFor(() => expect(mock.nodes.size).toBe(2));
    fireEvent.click(screen.getByTestId('stub-b-in'));
    expect(onStubActivate).toHaveBeenCalledTimes(1);
    expect(onStubActivate.mock.calls[0]![0]).toMatchObject({ anchor: 'b', direction: 'in', hiddenCount: 9, next: 'cursor-b-in' });
  });

  it('7aa7ca41 AC-G75 stubs follow the anchor: they are positioned from graphToClient on camera ticks without a render', async () => {
    const renderer = new MockRendererAdapter({ clientOrigin: { x: 0, y: 0 } });
    const renderProbe = vi.fn();
    const { mock } = setup({ graph: stubbed, renderer, renderProbe });
    await waitFor(() => expect(mock.nodes.size).toBe(2));
    const btn = screen.getByTestId('stub-a');
    const before = btn.style.left;
    const renders = renderProbe.mock.calls.length;
    const spy = vi.spyOn(mock, 'graphToClient').mockImplementation((p) => ({ x: p.x + 500, y: p.y }));
    act(() => mock.emit.camera({ x: 0.1, y: 0.1, ratio: 0.5, angle: 0 }));
    expect(spy).toHaveBeenCalled();
    expect(btn.style.left).not.toBe(before);
    expect(renderProbe.mock.calls.length).toBe(renders);
  });
});

describe('keyboard layer', () => {
  const line = visibleGraph([wnode('a', { degree: 3 }), wnode('b', { degree: 2 }), wmeta('c', 10, { degree: 1 })], [wedge('a', 'b'), wedge('a', 'c')]);
  const placeOnLine = (mock: MockRendererAdapter): void => mock.setPositions(new Map([['a', { x: 0, y: 0 }], ['b', { x: 50, y: 0 }], ['c', { x: 0, y: 50 }]]));
  const key = (k: string, init: Partial<KeyboardEventInit> = {}): void => {
    fireEvent.keyDown(screen.getByTestId('graph-canvas'), { key: k, ...init });
  };

  it('7aa7ca41 AC-UI45 an arrow key asks the renderer for nearestInDirection, moves the focus ring there and announces "label, kind, N connections"', async () => {
    const onFocus = vi.fn();
    const announce = vi.fn();
    const { mock } = setup({ graph: line, onFocus, announce, selection: { selectedId: null, hoveredId: null, keyboardFocusId: 'a' } });
    await waitFor(() => expect(mock.nodes.size).toBe(3));
    placeOnLine(mock);
    key('ArrowRight');
    expect(mock.callsTo('nearestInDirection').at(-1)?.args).toEqual(['a', 'right']);
    expect(onFocus).toHaveBeenCalledWith('b');
    expect(announce).toHaveBeenCalledWith('b, entity, 2 connections');
    key('ArrowDown');
    expect(onFocus).toHaveBeenLastCalledWith('c');
    expect(announce).toHaveBeenLastCalledWith('Community c, community, 1 connections');
  });

  it('7aa7ca41 AC-UI45 the announcement says "selected" when the focused node is the selection', async () => {
    const announce = vi.fn();
    const { mock } = setup({ graph: line, announce, selection: { selectedId: 'b', hoveredId: null, keyboardFocusId: 'a' } });
    await waitFor(() => expect(mock.nodes.size).toBe(3));
    placeOnLine(mock);
    key('ArrowRight');
    expect(announce).toHaveBeenCalledWith('b, entity, 2 connections, selected');
  });

  it('7aa7ca41 AC-UI45 with no focus yet an arrow key starts on the highest-degree node', async () => {
    const onFocus = vi.fn();
    const { mock } = setup({ graph: line, onFocus });
    await waitFor(() => expect(mock.nodes.size).toBe(3));
    key('ArrowLeft');
    expect(onFocus).toHaveBeenCalledWith('a');
  });

  it('7aa7ca41 AC-UI45 the focus ring is the focused render state on exactly the keyboard-focused node', async () => {
    const { mock } = setup({ graph: line, selection: { selectedId: null, hoveredId: null, keyboardFocusId: 'b' } });
    await waitFor(() => expect(mock.nodes.size).toBe(3));
    expect([...mock.nodes.values()].filter((n) => n.state === 'focused').map((n) => n.id)).toEqual(['b']);
  });

  it('7aa7ca41 AC-UI45 Enter and Space select a regular node; Enter on a meta-node expands it', async () => {
    const onSelect = vi.fn();
    const onExpandRequest = vi.fn();
    const { ui, props, mock } = setup({ graph: line, onSelect, onExpandRequest, selection: { selectedId: null, hoveredId: null, keyboardFocusId: 'a' } });
    await waitFor(() => expect(mock.nodes.size).toBe(3));
    key('Enter');
    key(' ');
    expect(onSelect).toHaveBeenCalledTimes(2);
    expect(onSelect).toHaveBeenLastCalledWith('a', 'keyboard');
    again(ui, props, { selection: { selectedId: null, hoveredId: null, keyboardFocusId: 'c' } });
    key('Enter');
    expect(onExpandRequest).toHaveBeenCalledWith('c');
  });

  it('7aa7ca41 AC-UI45 e expands and x collapses the focused node', async () => {
    const onExpandRequest = vi.fn();
    const onCollapseRequest = vi.fn();
    const { mock } = setup({ graph: line, onExpandRequest, onCollapseRequest, selection: { selectedId: null, hoveredId: null, keyboardFocusId: 'b' } });
    await waitFor(() => expect(mock.nodes.size).toBe(3));
    key('e');
    key('x');
    expect(onExpandRequest).toHaveBeenCalledWith('b');
    expect(onCollapseRequest).toHaveBeenCalledWith('b');
  });

  it('7aa7ca41 AC-UI45 n and p walk the selection\'s neighbours in degree order and wrap', async () => {
    const onFocus = vi.fn();
    const { ui, props, mock } = setup({ graph: line, onFocus, selection: { selectedId: 'a', hoveredId: null, keyboardFocusId: null } });
    await waitFor(() => expect(mock.nodes.size).toBe(3));
    key('n');
    expect(onFocus).toHaveBeenLastCalledWith('b'); // neighbours of a by degree: b (2), c (1)
    again(ui, props, { selection: { selectedId: 'a', hoveredId: null, keyboardFocusId: 'b' } });
    key('n');
    expect(onFocus).toHaveBeenLastCalledWith('c');
    key('p');
    expect(onFocus).toHaveBeenLastCalledWith('c'); // from b, backwards wraps to the last neighbour
    again(ui, props, { selection: { selectedId: 'a', hoveredId: null, keyboardFocusId: 'c' } });
    key('n');
    expect(onFocus).toHaveBeenLastCalledWith('b'); // forwards from the last wraps to the first
  });

  it('7aa7ca41 AC-UI45 modifier chords and unrelated keys are ignored', async () => {
    const onFocus = vi.fn();
    const onSelect = vi.fn();
    const { mock } = setup({ graph: line, onFocus, onSelect, selection: { selectedId: null, hoveredId: null, keyboardFocusId: 'a' } });
    await waitFor(() => expect(mock.nodes.size).toBe(3));
    key('ArrowRight', { ctrlKey: true });
    key('Enter', { metaKey: true });
    key('q');
    expect(onFocus).not.toHaveBeenCalled();
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('7aa7ca41 AC-UI45 + - 0 and Shift+arrows move the camera through the renderer', async () => {
    const { mock } = setup({ graph: line, reducedMotion: true });
    await waitFor(() => expect(mock.nodes.size).toBe(3));
    mock.calls.length = 0;
    key('+');
    key('-');
    key('0');
    key('ArrowLeft', { shiftKey: true });
    const cams = mock.callsTo('setCamera').map((c) => c.args[0] as Record<string, number>);
    expect(cams[0]!['ratio']).toBeCloseTo(1 / 1.5, 6);
    expect(cams[1]!['ratio']).toBeCloseTo(1, 6); // back out from the zoomed-in 1 / 1.5
    expect(cams[2]).toEqual({ x: 0.5, y: 0.5, ratio: 1 });
    expect(cams[3]!['x']).toBeLessThan(0.5);
  });
});

describe('reduced motion', () => {
  const line = visibleGraph([wnode('a'), wnode('b')], [wedge('a', 'b')], [wstub('a', 2)]);

  it('7aa7ca41 AC-UI11 with prefers-reduced-motion no camera call uses animate:true and no fade class is applied', async () => {
    const { mock } = setup({ graph: line, reducedMotion: true, selection: { selectedId: null, hoveredId: null, keyboardFocusId: 'a' } });
    await waitFor(() => expect(mock.nodes.size).toBe(2));
    fireEvent.keyDown(screen.getByTestId('graph-canvas'), { key: '+' });
    fireEvent.keyDown(screen.getByTestId('graph-canvas'), { key: '0' });
    const opts = mock.callsTo('setCamera').map((c) => c.args[1] as { animate: boolean });
    expect(opts.length).toBeGreaterThanOrEqual(3); // initial camera + two key presses
    expect(opts.every((o) => o.animate === false)).toBe(true);
    expect(screen.getByTestId('stub-a').className).not.toMatch(/fade/);
    vi.useFakeTimers();
    act(() => mock.emit.hover('a', 1, 1));
    act(() => {
      vi.advanceTimersByTime(130);
    });
    expect(screen.getByTestId('node-tooltip').className).not.toMatch(/fade/);
  });

  it('7aa7ca41 AC-UI11 without it, key zoom animates (250 ms) and the fade classes are present', async () => {
    const { mock } = setup({ graph: line, reducedMotion: false });
    await waitFor(() => expect(mock.nodes.size).toBe(2));
    fireEvent.keyDown(screen.getByTestId('graph-canvas'), { key: '+' });
    const last = mock.callsTo('setCamera').at(-1)?.args[1] as { animate: boolean; durationMs?: number };
    expect(last).toEqual({ animate: true, durationMs: 250 });
    expect(screen.getByTestId('stub-a').className).toMatch(/fade/);
  });

  it('7aa7ca41 AC-UI11 the initial camera is always applied without animation, motion preference or not', async () => {
    const { mock } = setup({ graph: line, reducedMotion: false, camera: { x: 0.2, y: 0.3, ratio: 0.4, angle: 0 } });
    await waitFor(() => expect(mock.nodes.size).toBe(2));
    const first = mock.callsTo('setCamera')[0];
    expect(first?.args).toEqual([{ x: 0.2, y: 0.3, ratio: 0.4, angle: 0 }, { animate: false }]);
  });
});

describe('hulls, expired nodes and theme', () => {
  it('7aa7ca41 AC-UI49 hulls are pushed to the renderer for communities with >= 3 visible members, and only when they change', async () => {
    const g = visibleGraph([wnode('a', { communityId: 'c1' }), wnode('b', { communityId: 'c1' }), wnode('c', { communityId: 'c1' }), wnode('d', { communityId: 'c2' })]);
    const { ui, props, mock } = setup({ graph: g, community: (id) => (id === 'c1' ? { label: 'Auth', memberCount: 1204 } : undefined) });
    await waitFor(() => expect(mock.hulls).toHaveLength(1));
    expect(mock.hulls[0]).toMatchObject({ id: 'c1', label: 'Auth - 1,204 members', memberIds: ['a', 'b', 'c'] });
    const calls = mock.callsTo('setHulls').length;
    again(ui, props, { selection: { selectedId: 'a', hoveredId: null, keyboardFocusId: null } });
    await waitFor(() => expect(mock.nodes.get('a')?.state).toBe('selected'));
    expect(mock.callsTo('setHulls').length).toBe(calls);
  });

  it('7aa7ca41 AC-UI49 a node with a past validTo reaches the renderer as expired on a temporal source, not otherwise', async () => {
    const g = visibleGraph([wnode('old', { validTo: '2026-01-01T00:00:00Z' }), wnode('live')]);
    const now = (): number => Date.parse('2026-10-14T00:00:00Z');
    const { mock } = setup({ graph: g, temporal: true, now });
    await waitFor(() => expect(mock.nodes.size).toBe(2));
    expect(mock.nodes.get('old')?.expired).toBe(true);
    expect(mock.nodes.get('live')?.expired).toBe(false);
    const other = setup({ graph: g, temporal: false, now });
    await waitFor(() => expect(other.mock.nodes.size).toBe(2));
    expect(other.mock.nodes.get('old')?.expired).toBe(false);
  });

  it('7aa7ca41 AC-UI4 a theme change calls setTheme once and neither relayouts nor re-places', async () => {
    const layoutEngine = spyEngine();
    const { ui, props, mock } = setup({ graph: collapsed, layoutEngine });
    await waitFor(() => expect(mock.nodes.size).toBe(5));
    expect(mock.callsTo('setTheme')).toHaveLength(0);
    again(ui, props, { theme: 'dark' });
    expect(mock.callsTo('setTheme')).toHaveLength(1);
    expect((mock.theme as { bg: string }).bg).toBe('#0f1419');
    expect(layoutEngine.layoutAll).toHaveBeenCalledTimes(1);
    expect(layoutEngine.place).not.toHaveBeenCalled();
  });

  it('7aa7ca41 AC-UI4 pinned nodes carry the pinned flag', async () => {
    const { mock } = setup({ graph: collapsed, pinnedIds: new Set(['p1']) });
    await waitFor(() => expect(mock.nodes.size).toBe(5));
    expect(mock.nodes.get('p1')?.pinned).toBe(true);
    expect(mock.nodes.get('p2')?.pinned).toBe(false);
  });
});

describe('5k-node window (computational proxy for AC-G41; NOT a frame-rate measurement)', () => {
  // The measured fps lives in src/canvas/perf/run.mjs (tier-P, real Chrome trace). This is the unit-level proxy for why the
  // frame rate holds: the 5000-node / 12000-edge window is handed to the layout engine once (inside its budget) and to the
  // renderer once, and camera motion afterwards costs the renderer nothing from React (no apply, no hull push, no layout),
  // so a frame is only sigma's own repaint. Every number asserted here is a count or a constant, never a duration.
  it('7aa7ca41 AC-G41 PROXY: a 5000-node window is laid out once within the full-layout budget, applied in one batch, and 200 camera moves cause no further apply, hull push or layout', async () => {
    const nodes = Array.from({ length: 5000 }, (_v, i) => wnode(`n${i}`, { communityId: `c${i % 200}` }));
    const edges = Array.from({ length: 12000 }, (_v, i) => wedge(`n${i % 5000}`, `n${(i * 7 + 1) % 5000}`, { rel: `R${i % 5}` }));
    const jobs: LayoutJob[] = [];
    const grid = (job: LayoutJob) => (job.kind === 'all' ? job.nodes : []).map((n, i): [string, number, number] => [n.id, i % 100, Math.floor(i / 100)]);
    const layoutEngine = createLayoutEngine(async (job) => {
      jobs.push(job);
      return grid(job);
    });
    const placeSpy = vi.spyOn(layoutEngine, 'place');
    const { mock } = setup({ graph: visibleGraph(nodes, edges), layoutEngine, lod: 0 });
    await waitFor(() => expect(mock.nodes.size).toBe(5000));
    expect(jobs).toHaveLength(1);
    const job = jobs[0] as Extract<LayoutJob, { kind: 'all' }>;
    expect(job.kind).toBe('all');
    expect(job.nodes).toHaveLength(5000);
    expect(job.edges).toHaveLength(12000);
    expect(job.budgetMs).toBe(LAYOUT_ALL_BUDGET_MS);
    const applies = mock.callsTo('apply');
    expect(applies).toHaveLength(1);
    const delta = applies[0]!.args[0] as { addNodes?: unknown[]; addEdges?: unknown[]; updateNodes?: unknown[] };
    expect(delta.addNodes).toHaveLength(5000);
    expect(delta.addEdges).toHaveLength(12000);
    expect(delta.updateNodes).toBeUndefined();
    expect(mock.callsTo('setHulls')).toHaveLength(1);
    const hullPushes = mock.callsTo('setHulls').length;
    act(() => {
      for (let i = 0; i < 200; i++) mock.emit.camera({ x: 0.5 + (i % 20) / 100, y: 0.5, ratio: 1 - (i % 10) / 20, angle: 0 });
    });
    expect(mock.callsTo('apply')).toHaveLength(1);
    expect(mock.callsTo('setHulls')).toHaveLength(hullPushes);
    expect(jobs).toHaveLength(1);
    expect(placeSpy).not.toHaveBeenCalled();
  });
});
