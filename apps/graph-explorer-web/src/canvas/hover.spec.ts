/**
 * Tier: unit (fake timers, no DOM). Failure mode guarded: a hover controller that restarts its delay timer on every pointermove,
 * so a tooltip never appears while the pointer keeps moving over one node, or that leaves node A's tooltip up (stale id and
 * coordinates) while the pointer is already over node B. Fidelity gap: the wiring to the renderer's hover event and to
 * `NodeTooltip` is covered by NodeTooltip.spec.tsx.
 *
 * Seeded faults (red evidence): calling `clear()` unconditionally in `hover` fails CAN-AC1; dropping the `hide()` on an id change fails CAN-AC2.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHoverController } from './hover';
import { HOVER_TOOLTIP_DELAY_MS } from './limits';

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('createHoverController', () => {
  it('graph-ui-5 blind-review CAN-AC1 repeated hover over the same id does not reset the timer; the tooltip appears after the delay', () => {
    const h = createHoverController();
    h.hover('a', 1, 1);
    for (let t = 0; t < HOVER_TOOLTIP_DELAY_MS - 20; t += 20) {
      vi.advanceTimersByTime(20);
      h.hover('a', 1 + t, 2); // continuous pointermove over the same node
      expect(h.getSnapshot()).toBeNull();
    }
    vi.advanceTimersByTime(20);
    expect(h.getSnapshot()).toEqual({ id: 'a', clientX: 1, clientY: 1 });
  });

  it('graph-ui-5 blind-review CAN-AC1 moves over the already-shown node keep the tooltip and emit nothing', () => {
    const h = createHoverController();
    const l = vi.fn();
    h.hover('a', 5, 5);
    vi.advanceTimersByTime(HOVER_TOOLTIP_DELAY_MS);
    h.subscribe(l);
    h.hover('a', 9, 9);
    vi.advanceTimersByTime(HOVER_TOOLTIP_DELAY_MS * 2);
    expect(h.getSnapshot()?.id).toBe('a');
    expect(l).not.toHaveBeenCalled();
  });

  it('graph-ui-5 blind-review CAN-AC2 hover to a different id hides the previous tooltip at once and starts a new timer', () => {
    const h = createHoverController();
    const l = vi.fn();
    h.hover('a', 10, 10);
    vi.advanceTimersByTime(HOVER_TOOLTIP_DELAY_MS);
    expect(h.getSnapshot()?.id).toBe('a');
    h.subscribe(l);
    h.hover('b', 50, 60);
    expect(h.getSnapshot()).toBeNull();
    expect(l).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(HOVER_TOOLTIP_DELAY_MS - 1);
    expect(h.getSnapshot()).toBeNull();
    vi.advanceTimersByTime(1);
    expect(h.getSnapshot()).toEqual({ id: 'b', clientX: 50, clientY: 60 });
  });

  it('graph-ui-5 blind-review CAN-AC2 a pending timer for A is replaced when the pointer reaches B first', () => {
    const h = createHoverController();
    h.hover('a', 1, 1);
    vi.advanceTimersByTime(HOVER_TOOLTIP_DELAY_MS - 10);
    h.hover('b', 2, 2);
    vi.advanceTimersByTime(HOVER_TOOLTIP_DELAY_MS - 1);
    expect(h.getSnapshot()).toBeNull();
    vi.advanceTimersByTime(1);
    expect(h.getSnapshot()?.id).toBe('b');
  });

  it('graph-ui-5 blind-review CAN-AC1 null hides at once and a later hover over the same id starts a fresh timer', () => {
    const h = createHoverController();
    h.hover('a', 1, 1);
    h.hover(null, 0, 0);
    vi.advanceTimersByTime(HOVER_TOOLTIP_DELAY_MS * 2);
    expect(h.getSnapshot()).toBeNull();
    h.hover('a', 3, 3);
    vi.advanceTimersByTime(HOVER_TOOLTIP_DELAY_MS);
    expect(h.getSnapshot()).toEqual({ id: 'a', clientX: 3, clientY: 3 });
  });
});
