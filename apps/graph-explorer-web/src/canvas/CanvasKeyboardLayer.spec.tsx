/**
 * Tier: component integration (jsdom + `MockRendererAdapter`, real `GraphCanvas` + `CanvasKeyboardLayer`).
 * Failure modes guarded: (1) key events that bubble up from a focused "+N more" stub button into the canvas group and
 * act on the virtual cursor (Enter selecting the focused node instead of paging the stub); (2) arrow / n / p moving
 * the keyboard focus to a node that is off-screen with nothing panning; (3) the advertised `t` shortcut having no handler.
 * Fidelity gap: jsdom does not synthesise a click from Enter on a `<button>`, so the spec fires keydown and click
 * separately; the mock's `ensureVisible` is a flat 2D projection, not sigma's framed-graph maths (the real adapter's
 * pan is covered by the adapter contract in the tier-P run and by adapter/sigma-mounted.spec.ts with a fake sigma).
 *
 * Seeded faults (red evidence): removing the `e.target !== e.currentTarget` guard fails the stub specs; dropping the
 * `ensureVisible` call in `moveFocus` fails the pan specs; removing the `t` case fails the table-toggle spec.
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { MockRendererAdapter } from './adapter/mock';
import { GraphCanvas, type GraphCanvasProps } from './GraphCanvas';
import { CANVAS_INSTRUCTIONS } from './CanvasKeyboardLayer';
import { canvasProps, visibleGraph, wedge, wnode, wstub } from './testing';
import type { LayoutEngine } from '../state/layout-engine';

function setup(over: Partial<GraphCanvasProps> & Pick<GraphCanvasProps, 'graph'>) {
  const props = canvasProps(over);
  const ui = render(<GraphCanvas {...props} />);
  return { props, ui, mock: props.renderer };
}
const group = (): HTMLElement => screen.getByTestId('graph-canvas');

describe('keys that bubble from a stub button', () => {
  const graph = visibleGraph([wnode('a', { label: 'Alpha', degree: 3 }), wnode('b', { degree: 2 })], [wedge('a', 'b')], [wstub('a', 14)]);
  const focused = { selectedId: null, hoveredId: null, keyboardFocusId: 'a' } as const;

  it('7aa7ca41 AC-G75 Enter on a focused stub does not select or expand the keyboard-focused node; activating the stub pages it', async () => {
    const onSelect = vi.fn();
    const onExpandRequest = vi.fn();
    const onStubActivate = vi.fn();
    const { mock } = setup({ graph, onSelect, onExpandRequest, onStubActivate, selection: focused });
    await waitFor(() => expect(mock.nodes.size).toBe(2));
    const stub = screen.getByTestId('stub-a');
    fireEvent.keyDown(stub, { key: 'Enter' });
    fireEvent.keyDown(stub, { key: ' ' });
    expect(onSelect).not.toHaveBeenCalled();
    expect(onExpandRequest).not.toHaveBeenCalled();
    fireEvent.click(stub); // what the browser does for Enter / Space on a button
    expect(onStubActivate).toHaveBeenCalledTimes(1);
    expect(onStubActivate.mock.calls[0]![0]).toMatchObject({ anchor: 'a', hiddenCount: 14 });
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('7aa7ca41 AC-UI45 e, x, +, -, 0, n, p and arrows typed on a stub button do not drive the canvas', async () => {
    const onExpandRequest = vi.fn();
    const onCollapseRequest = vi.fn();
    const onFocus = vi.fn();
    const { mock } = setup({ graph, onExpandRequest, onCollapseRequest, onFocus, selection: { selectedId: 'a', hoveredId: null, keyboardFocusId: 'a' } });
    await waitFor(() => expect(mock.nodes.size).toBe(2));
    const cameraCalls = mock.callsTo('setCamera').length;
    const stub = screen.getByTestId('stub-a');
    for (const key of ['e', 'x', '+', '=', '-', '0', 'n', 'p', 'ArrowRight', 't']) fireEvent.keyDown(stub, { key });
    expect(onExpandRequest).not.toHaveBeenCalled();
    expect(onCollapseRequest).not.toHaveBeenCalled();
    expect(onFocus).not.toHaveBeenCalled();
    expect(mock.callsTo('setCamera')).toHaveLength(cameraCalls);
    expect(mock.callsTo('nearestInDirection')).toHaveLength(0);
  });

  it('7aa7ca41 AC-UI45 negative control: the same keys typed on the canvas group itself still work', async () => {
    const onSelect = vi.fn();
    const onExpandRequest = vi.fn();
    const { mock } = setup({ graph, onSelect, onExpandRequest, selection: focused });
    await waitFor(() => expect(mock.nodes.size).toBe(2));
    fireEvent.keyDown(group(), { key: 'Enter' });
    fireEvent.keyDown(group(), { key: 'e' });
    expect(onSelect).toHaveBeenCalledWith('a', 'keyboard');
    expect(onExpandRequest).toHaveBeenCalledWith('a');
  });
});

describe('keeping the keyboard focus in view', () => {
  // Nodes sit on a line 50 apart; the mock projects with a 200x100 viewport centred on the camera, so with the camera at
  // x = 50 only n0..n2 are on screen (24 px margin) and n3 is not.
  const nodes = Array.from({ length: 6 }, (_v, i) => wnode(`n${i}`, { degree: 10 - i }));
  const graph = visibleGraph(nodes, nodes.slice(1).map((n) => wedge('n0', n.id)));
  const lineLayout: LayoutEngine = {
    place: async () => new Map(),
    layoutAll: async (req) => new Map(req.nodes.map((n, i) => [n.id, { x: i * 50, y: 0 }] as const)),
  };
  const viewport = { width: 200, height: 100 };
  const mockWith = (): MockRendererAdapter => new MockRendererAdapter({ viewport });
  const camera = { x: 50, y: 0, ratio: 1, angle: 0 };
  const inView = (m: MockRendererAdapter, id: string): boolean => {
    const p = m.nodePositions().get(id)!;
    const v = m.graphToViewport(p);
    return v.x >= 24 && v.x <= viewport.width - 24 && v.y >= 24 && v.y <= viewport.height - 24;
  };

  it('7aa7ca41 AC-UI45 an arrow move onto an off-screen node pans the camera so the focused node is visible', async () => {
    const renderer = mockWith();
    const { mock, ui, props } = setup({ graph, renderer, layoutEngine: lineLayout, camera, selection: { selectedId: null, hoveredId: null, keyboardFocusId: 'n2' }, onFocus: vi.fn() });
    await waitFor(() => expect(mock.nodes.size).toBe(6));
    expect(inView(mock, 'n3')).toBe(false);
    fireEvent.keyDown(group(), { key: 'ArrowRight' });
    expect(props.onFocus).toHaveBeenCalledWith('n3');
    expect(mock.callsTo('ensureVisible').at(-1)?.args).toEqual(['n3', { animate: true }]);
    expect(inView(mock, 'n3')).toBe(true);
    ui.unmount();
  });

  it('7aa7ca41 AC-UI45 n and p pan to a neighbour that is off-screen, and an on-screen move leaves the camera alone', async () => {
    const renderer = mockWith();
    const { mock, ui, props } = setup({ graph, renderer, layoutEngine: lineLayout, camera, selection: { selectedId: 'n0', hoveredId: null, keyboardFocusId: null }, onFocus: vi.fn() });
    await waitFor(() => expect(mock.nodes.size).toBe(6));
    // neighbours of n0 by degree: n1 (9), n2 (8), n3 (7), n4 (6), n5 (5). 'p' from no focus steps back from the start: n4, off screen.
    expect(inView(mock, 'n4')).toBe(false);
    fireEvent.keyDown(group(), { key: 'p' });
    expect(props.onFocus).toHaveBeenLastCalledWith('n4');
    expect(inView(mock, 'n4')).toBe(true);
    ui.rerender(<GraphCanvas {...props} selection={{ selectedId: 'n0', hoveredId: null, keyboardFocusId: 'n4' }} />);
    const camBefore = mock.getCamera();
    fireEvent.keyDown(group(), { key: 'p' }); // n4 -> n3, both on screen at the new camera
    expect(props.onFocus).toHaveBeenLastCalledWith('n3');
    expect(mock.getCamera()).toEqual(camBefore);
  });

  it('7aa7ca41 AC-UI11 with reduced motion the pan is not animated', async () => {
    const renderer = mockWith();
    const { mock } = setup({ graph, renderer, layoutEngine: lineLayout, camera, reducedMotion: true, selection: { selectedId: null, hoveredId: null, keyboardFocusId: 'n2' } });
    await waitFor(() => expect(mock.nodes.size).toBe(6));
    fireEvent.keyDown(group(), { key: 'ArrowRight' });
    expect(mock.callsTo('ensureVisible').at(-1)?.args).toEqual(['n3', { animate: false }]);
  });
});

describe('t opens the table view', () => {
  const graph = visibleGraph([wnode('a')]);

  it('7aa7ca41 AC-UI45 the instructions promise t, and t calls onToggleTable exactly once', async () => {
    expect(CANVAS_INSTRUCTIONS).toMatch(/\bt opens the table view\b/);
    const onToggleTable = vi.fn();
    const { mock } = setup({ graph, onToggleTable });
    await waitFor(() => expect(mock.nodes.size).toBe(1));
    fireEvent.keyDown(group(), { key: 't' });
    expect(onToggleTable).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(group(), { key: 't', ctrlKey: true });
    expect(onToggleTable).toHaveBeenCalledTimes(1);
  });

  it('7aa7ca41 AC-UI45 without a callback t is harmless (no-op default)', async () => {
    const { mock } = setup({ graph });
    await waitFor(() => expect(mock.nodes.size).toBe(1));
    expect(() => fireEvent.keyDown(group(), { key: 't' })).not.toThrow();
  });
});
