/**
 * Hover state outside React (7aa7ca41 AC-UI7, AC-G44). The renderer's hover event goes straight to this controller, and
 * only `NodeTooltip` subscribes to it, so a hover re-renders the tooltip and nothing else. The tooltip appears after
 * `HOVER_TOOLTIP_DELAY_MS` and disappears immediately when the pointer leaves.
 */
import type { NodeId } from '@adhd/sox-graph-source/wire';
import { HOVER_TOOLTIP_DELAY_MS } from './limits';

export interface HoverSnapshot {
  id: NodeId;
  clientX: number;
  clientY: number;
}

export interface HoverController {
  hover(id: NodeId | null, clientX: number, clientY: number): void;
  hide(): void;
  subscribe(listener: () => void): () => void;
  getSnapshot(): HoverSnapshot | null;
  dispose(): void;
}

export function createHoverController(delayMs: number = HOVER_TOOLTIP_DELAY_MS): HoverController {
  let current: HoverSnapshot | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  /** Id the pending timer is counting down for; lets a repeated hover over the same node leave the timer alone. */
  let pendingId: NodeId | null = null;
  const listeners = new Set<() => void>();
  const emit = (): void => listeners.forEach((l) => l());
  const clear = (): void => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
    pendingId = null;
  };
  const hide = (): void => {
    clear();
    if (current !== null) {
      current = null;
      emit();
    }
  };
  return {
    hover(id, clientX, clientY) {
      if (id === null) {
        hide();
        return;
      }
      if (timer !== null && pendingId === id) return; // same node, timer already running: pointermove must not restart it
      if (current !== null && current.id === id) return; // already showing for this node
      if (current !== null) hide(); // moved to a different node: the old tooltip goes at once
      clear();
      pendingId = id;
      timer = setTimeout(() => {
        timer = null;
        pendingId = null;
        current = { id, clientX, clientY };
        emit();
      }, delayMs);
    },
    hide,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getSnapshot: () => current,
    dispose() {
      clear();
      listeners.clear();
      current = null;
    },
  };
}
