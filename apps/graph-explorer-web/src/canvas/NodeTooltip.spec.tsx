/**
 * Tier: component integration (jsdom + `MockRendererAdapter`, real `GraphCanvas` + `NodeTooltip` + hover controller).
 * Failure modes guarded: (L17) a tooltip opened near the right / bottom edge overflowed the canvas and was clipped, and a
 * tooltip stayed pinned to a stale pointer position while the camera panned or zoomed underneath it.
 * Fidelity gap: jsdom has no layout, so the container rect and the tooltip's own size are stubbed (`getBoundingClientRect`
 * on `.gx-canvas`, `offsetWidth` / `offsetHeight` on `.gx-tooltip`); the CSS `max-width: 280px` is not exercised.
 *
 * Seeded faults (red evidence): dropping the clamp in `NodeTooltip` fails the edge specs; removing `hover.hide()` from the
 * camera handler fails the pan / zoom specs.
 */
import { act, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MockRendererAdapter } from './adapter/mock';
import { GraphCanvas } from './GraphCanvas';
import { HOVER_TOOLTIP_DELAY_MS } from './limits';
import { canvasProps, visibleGraph, wnode } from './testing';

const CONTAINER = { width: 600, height: 400 };
const TIP = { width: 150, height: 60 };

beforeEach(() => {
  const zero = { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0, toJSON: () => ({}) };
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    return this.classList.contains('gx-canvas') ? { ...zero, right: CONTAINER.width, bottom: CONTAINER.height, ...CONTAINER } : zero;
  });
  Object.defineProperty(HTMLElement.prototype, 'offsetWidth', { configurable: true, get() { return (this as HTMLElement).classList.contains('gx-tooltip') ? TIP.width : 0; } });
  Object.defineProperty(HTMLElement.prototype, 'offsetHeight', { configurable: true, get() { return (this as HTMLElement).classList.contains('gx-tooltip') ? TIP.height : 0; } });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  Reflect.deleteProperty(HTMLElement.prototype, 'offsetWidth');
  Reflect.deleteProperty(HTMLElement.prototype, 'offsetHeight');
});

async function mounted(): Promise<MockRendererAdapter> {
  const props = canvasProps({ graph: visibleGraph([wnode('a', { degree: 2 }), wnode('b')]) });
  render(<GraphCanvas {...props} />);
  await waitFor(() => expect(props.renderer.nodes.size).toBe(2));
  vi.useFakeTimers();
  return props.renderer;
}
const showAt = (m: MockRendererAdapter, x: number, y: number): void => {
  act(() => m.emit.hover('a', x, y));
  act(() => {
    vi.advanceTimersByTime(HOVER_TOOLTIP_DELAY_MS);
  });
};
const px = (v: string): number => Number.parseFloat(v);

describe('tooltip placement', () => {
  it('7aa7ca41 AC-UI7 a tooltip opened at the bottom-right corner is pulled back inside the canvas', async () => {
    const m = await mounted();
    showAt(m, 595, 395);
    const tip = screen.getByTestId('node-tooltip');
    expect(px(tip.style.left) + TIP.width).toBeLessThanOrEqual(CONTAINER.width);
    expect(px(tip.style.top) + TIP.height).toBeLessThanOrEqual(CONTAINER.height);
    expect(px(tip.style.left)).toBeGreaterThanOrEqual(0);
    expect(px(tip.style.top)).toBeGreaterThanOrEqual(0);
  });

  it('7aa7ca41 AC-UI7 a tooltip with room keeps the 12 px offset from the pointer', async () => {
    const m = await mounted();
    showAt(m, 100, 80);
    const tip = screen.getByTestId('node-tooltip');
    expect(px(tip.style.left)).toBe(112);
    expect(px(tip.style.top)).toBe(92);
  });

  it('7aa7ca41 AC-UI7 a tooltip wider than the canvas pins to the left edge instead of going negative', async () => {
    const m = await mounted();
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      return this.classList.contains('gx-canvas')
        ? { left: 0, top: 0, right: 100, bottom: 40, width: 100, height: 40, x: 0, y: 0, toJSON: () => ({}) }
        : { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0, toJSON: () => ({}) };
    });
    showAt(m, 90, 30);
    const tip = screen.getByTestId('node-tooltip');
    expect(px(tip.style.left)).toBe(0);
    expect(px(tip.style.top)).toBe(0);
  });
});

describe('tooltip and camera motion', () => {
  it('7aa7ca41 AC-UI7 panning or zooming hides a visible tooltip immediately', async () => {
    const m = await mounted();
    showAt(m, 100, 80);
    expect(screen.getByTestId('node-tooltip')).toBeInTheDocument();
    act(() => m.emit.camera({ x: 0.6, y: 0.5, ratio: 1, angle: 0 }));
    expect(screen.queryByTestId('node-tooltip')).toBeNull();
    showAt(m, 100, 80);
    expect(screen.getByTestId('node-tooltip')).toBeInTheDocument();
    act(() => m.emit.camera({ x: 0.6, y: 0.5, ratio: 0.5, angle: 0 }));
    expect(screen.queryByTestId('node-tooltip')).toBeNull();
  });

  it('7aa7ca41 AC-UI7 a camera move during the 120 ms hover delay cancels the pending tooltip', async () => {
    const m = await mounted();
    act(() => m.emit.hover('a', 100, 80));
    act(() => {
      vi.advanceTimersByTime(HOVER_TOOLTIP_DELAY_MS - 20);
    });
    act(() => m.emit.camera({ x: 0.7, y: 0.5, ratio: 1, angle: 0 }));
    act(() => {
      vi.advanceTimersByTime(60);
    });
    expect(screen.queryByTestId('node-tooltip')).toBeNull();
  });

  it('7aa7ca41 AC-UI7 hovering again after the move shows the tooltip as usual', async () => {
    const m = await mounted();
    act(() => m.emit.camera({ x: 0.7, y: 0.5, ratio: 1, angle: 0 }));
    showAt(m, 200, 100);
    expect(screen.getByTestId('node-tooltip')).toHaveTextContent('a');
  });
});
