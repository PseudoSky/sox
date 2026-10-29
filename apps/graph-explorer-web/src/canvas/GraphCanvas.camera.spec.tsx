/**
 * Tier: component integration (jsdom + `MockRendererAdapter`, real `GraphCanvas`, fake timers).
 * Failure modes guarded: (M1) at the focus LOD the viewport-filtered label pass ran only inside `draw()`, so labels went
 * stale on every pan / zoom and the very first pass filtered against a camera that was not yet the initial one; (L18) the
 * camera mirror's leading-edge flush left an older trailing timer live, which then fired inside the next throttle window.
 * Fidelity gap: the mock projects graph -> viewport with a flat 2D transform around the camera (no sigma framing) and its
 * camera events are synchronous; real sigma's extent is only known after its first render, which is why the label pass
 * is trailing-throttled rather than leading (verified against real sigma in the tier-P run, perf/run.mjs "lod3-labels").
 *
 * Seeded faults (red evidence): deleting the camera-driven `scheduleRelabel()` call fails the pan specs; moving the
 * initial `setCamera` back below the filter fails the first-pass spec; removing `clearTimeout` from `flush` fails L18.
 */
import { act, render, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LayoutEngine } from '../state/layout-engine';
import { MockRendererAdapter } from './adapter/mock';
import { GraphCanvas, type GraphCanvasProps } from './GraphCanvas';
import { CAMERA_MIRROR_THROTTLE_MS, LABEL_BUDGET_L3 } from './limits';
import { canvasProps, visibleGraph, wnode } from './testing';

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const nodes = Array.from({ length: 201 }, (_v, i) => wnode(`n${String(i).padStart(3, '0')}`, { degree: 201 - i }));
const graph = visibleGraph(nodes);
const lineLayout: LayoutEngine = {
  place: async () => new Map(),
  layoutAll: async (req) => new Map(req.nodes.map((n, i) => [n.id, { x: i * 10, y: 0 }] as const)),
};

/** jsdom lays nothing out; give the stage element a real rect so the viewport filter is active. */
function stubStageRect(width: number, height: number): void {
  const zero = { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0, toJSON: () => ({}) };
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    return this.classList.contains('gx-canvas__stage') ? { ...zero, right: width, bottom: height, width, height } : zero;
  });
}

function setup(width: number, over: Partial<GraphCanvasProps> = {}) {
  stubStageRect(width, 100);
  const renderer = new MockRendererAdapter({ viewport: { width, height: 100 } });
  const props = canvasProps({ graph, renderer, layoutEngine: lineLayout, lod: 3, camera: { x: 100, y: 0, ratio: 1, angle: 0 }, ...over });
  const ui = render(<GraphCanvas {...props} />);
  return { props, ui, mock: renderer };
}
/** Lets the trailing label pass the first paint schedules run, so a later fake clock starts from an idle canvas. */
const settle = async (): Promise<void> => {
  await act(async () => {
    await new Promise((r) => setTimeout(r, CAMERA_MIRROR_THROTTLE_MS + 30));
  });
};
const labelled = (m: MockRendererAdapter): string[] => [...m.nodes.values()].filter((n) => n.label !== null).map((n) => n.id).sort();
const range = (from: number, to: number): string[] => Array.from({ length: to - from + 1 }, (_v, i) => `n${String(from + i).padStart(3, '0')}`);

describe('labels follow the camera at the focus LOD', () => {
  it('7aa7ca41 AC-G43 the first label pass already uses the initial camera (nodes inside the viewport, not the renderer default)', async () => {
    const { mock } = setup(200);
    await waitFor(() => expect(mock.nodes.size).toBe(201));
    // camera x = 100, 200 px wide => graph x in [0, 200] => n000..n020
    expect(labelled(mock)).toEqual(range(0, 20));
  });

  it('7aa7ca41 AC-UI6 panning at LOD 3 relabels the nodes now in the viewport (and unlabels the ones that left) without re-placing', async () => {
    const layoutAll = vi.fn(lineLayout.layoutAll);
    const { mock } = setup(200, { layoutEngine: { ...lineLayout, layoutAll } });
    await waitFor(() => expect(mock.nodes.size).toBe(201));
    await settle();
    vi.useFakeTimers();
    act(() => mock.emit.camera({ x: 1000, y: 0, ratio: 1, angle: 0 }));
    act(() => {
      vi.advanceTimersByTime(CAMERA_MIRROR_THROTTLE_MS);
    });
    expect(labelled(mock)).toEqual(range(90, 110));
    expect(mock.nodes.get('n000')?.label).toBeNull();
    expect(layoutAll).toHaveBeenCalledTimes(1);
  });

  it('7aa7ca41 AC-G43 a burst of 20 camera events costs one label pass, and the budget of 150 holds when the viewport holds every node', async () => {
    const { mock } = setup(3000, { camera: { x: 1000, y: 0, ratio: 1, angle: 0 } });
    await waitFor(() => expect(mock.nodes.size).toBe(201));
    expect(labelled(mock)).toHaveLength(LABEL_BUDGET_L3);
    vi.useFakeTimers();
    const applies = mock.callsTo('apply').length;
    act(() => {
      for (let i = 0; i < 20; i++) mock.emit.camera({ x: 1000 + i, y: 0, ratio: 1, angle: 0 });
    });
    expect(mock.callsTo('apply').length).toBe(applies); // trailing: nothing synchronous
    act(() => {
      vi.advanceTimersByTime(CAMERA_MIRROR_THROTTLE_MS);
    });
    expect(labelled(mock).length).toBeLessThanOrEqual(LABEL_BUDGET_L3);
    expect(mock.callsTo('apply').length).toBeLessThanOrEqual(applies + 1);
  });

  it('7aa7ca41 AC-UI7 below the focus LOD a camera move does no label work at all', async () => {
    const { mock } = setup(200, { lod: 2 });
    await waitFor(() => expect(mock.nodes.size).toBe(201));
    await settle();
    vi.useFakeTimers();
    const applies = mock.callsTo('apply').length;
    const filterReads = vi.spyOn(mock, 'graphToClient');
    act(() => mock.emit.camera({ x: 1000, y: 0, ratio: 1, angle: 0 }));
    act(() => {
      vi.advanceTimersByTime(5 * CAMERA_MIRROR_THROTTLE_MS);
    });
    expect(mock.callsTo('apply').length).toBe(applies);
    expect(filterReads).not.toHaveBeenCalled();
  });

  it('7aa7ca41 AC-UI7 unmounting cancels a pending label pass', async () => {
    const { mock, ui } = setup(200);
    await waitFor(() => expect(mock.nodes.size).toBe(201));
    await settle();
    vi.useFakeTimers();
    act(() => mock.emit.camera({ x: 1000, y: 0, ratio: 1, angle: 0 }));
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    ui.unmount();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('camera mirror throttle', () => {
  it('7aa7ca41 AC-UI7 a leading-edge flush cancels the older trailing timer, so two mirrors never land inside one throttle window', async () => {
    const renderer = new MockRendererAdapter();
    const stamps: number[] = [];
    let clock = 10_000;
    const onCameraChange = vi.fn(() => stamps.push(clock));
    vi.spyOn(Date, 'now').mockImplementation(() => clock);
    const props = canvasProps({ graph: visibleGraph([wnode('a')]), renderer, onCameraChange });
    render(<GraphCanvas {...props} />);
    await waitFor(() => expect(renderer.nodes.size).toBe(1));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    stamps.length = 0;
    onCameraChange.mockClear();
    const cam = (x: number) => ({ x, y: 0, ratio: 1, angle: 0 });

    clock = 20_000;
    act(() => renderer.emit.camera(cam(1))); // leading flush
    clock = 20_030;
    act(() => renderer.emit.camera(cam(2))); // inside the window: arms the trailing timer (70 ms)
    clock = 20_500; // the wall clock jumps (tab throttled, long task) without any timer running
    act(() => renderer.emit.camera(cam(3))); // wait <= 0 -> leading flush; the old timer must die here
    clock = 20_510;
    act(() => renderer.emit.camera(cam(4))); // arms the next trailing timer for 90 ms
    clock = 20_580;
    act(() => {
      vi.advanceTimersByTime(70); // the stale 70 ms timer would fire now and flush cam(4) 80 ms after cam(3)
    });
    expect(onCameraChange).toHaveBeenCalledTimes(2);
    clock = 20_600;
    act(() => {
      vi.advanceTimersByTime(20);
    });
    expect(onCameraChange).toHaveBeenCalledTimes(3);
    expect(onCameraChange).toHaveBeenLastCalledWith(expect.objectContaining({ x: 4 }));
    for (let i = 1; i < stamps.length; i++) expect(stamps[i]! - stamps[i - 1]!).toBeGreaterThanOrEqual(CAMERA_MIRROR_THROTTLE_MS);
  });
});
