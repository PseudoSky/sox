/**
 * The keyboard layer (UI-SPEC section 6 and states section 5; 7aa7ca41 AC-UI45). It owns the focusable canvas group
 * (`role="group"`, `aria-roledescription="graph canvas"`, `tabIndex=0`, instructions via `aria-describedby`) and turns
 * keys into callbacks. The virtual cursor is `keyboardFocusId`; GraphCanvas draws it as the 4 px focus ring, and every
 * move is announced ("validateUser, entity, 13 connections, selected").
 */
import { useCallback, type KeyboardEvent, type ReactElement, type ReactNode, type Ref } from 'react';
import type { NodeId } from '@adhd/sox-graph-source/wire';
import type { Direction, RendererAdapter } from './adapter/types';
import { KEY_PAN_STEP, KEY_ZOOM_FACTOR } from './limits';

export interface KeyboardNode {
  id: NodeId;
  label: string;
  kind: string;
  degree?: number | undefined;
  meta: boolean;
}

export interface CanvasKeyboardLayerProps {
  renderer: RendererAdapter;
  focusId: NodeId | null;
  selectedId: NodeId | null;
  /** Visible nodes in a stable order; used to start navigation and for n / p. */
  nodes: readonly KeyboardNode[];
  /** Neighbour ids of the selected node (n / p walk them in degree order). */
  neighbourIds(id: NodeId): readonly NodeId[];
  describedBy: string;
  hostRef?: Ref<HTMLDivElement>;
  onFocus(id: NodeId): void;
  onSelect(id: NodeId, via: 'keyboard'): void;
  onExpand(id: NodeId): void;
  onCollapse(id: NodeId): void;
  announce(text: string): void;
  /** Camera moves go through one place that knows about reduced motion (AC-UI11). */
  moveCamera(c: { x?: number; y?: number; ratio?: number }): void;
  /** Pans the camera so a node the cursor just moved to is on screen (honours reduced motion like `moveCamera`). */
  ensureVisible(id: NodeId): void;
  /**
   * `t`: ask the shell to open the table view. The table lives outside the canvas (G-11 wires this to
   * `store.setView('table')`); until it is wired the shortcut is a no-op.
   */
  onToggleTable?(): void;
  children?: ReactNode;
}

const ARROWS: Readonly<Record<string, Direction>> = { ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right' };

export function focusText(n: KeyboardNode, selected: boolean): string {
  const connections = n.degree !== undefined ? `, ${n.degree} connections` : '';
  return `${n.label}, ${n.kind}${connections}${selected ? ', selected' : ''}`;
}

export function CanvasKeyboardLayer(props: CanvasKeyboardLayerProps): ReactElement {
  const { renderer, focusId, selectedId, nodes, neighbourIds, onFocus, announce, moveCamera, ensureVisible } = props;

  const moveFocus = useCallback(
    (id: NodeId): void => {
      const n = nodes.find((x) => x.id === id);
      onFocus(id);
      // `nearestInDirection` and the n / p ring search every node, so the target may be off screen.
      ensureVisible(id);
      if (n !== undefined) announce(focusText(n, id === selectedId));
    },
    [nodes, onFocus, announce, selectedId, ensureVisible],
  );

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>): void => {
    // Keys typed on a focusable child (a "+N more" stub button) bubble here; they belong to that child, not the cursor.
    if (e.target !== e.currentTarget) return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const target = focusId ?? selectedId;
    const arrow = ARROWS[e.key];
    if (arrow !== undefined) {
      e.preventDefault();
      if (e.shiftKey) {
        const cam = renderer.getCamera();
        const step = KEY_PAN_STEP * cam.ratio;
        moveCamera({
          x: cam.x + (arrow === 'left' ? -step : arrow === 'right' ? step : 0),
          y: cam.y + (arrow === 'up' ? -step : arrow === 'down' ? step : 0),
        });
        return;
      }
      if (target === null) {
        const first = [...nodes].sort((a, b) => (b.degree ?? 0) - (a.degree ?? 0) || (a.id < b.id ? -1 : 1))[0];
        if (first !== undefined) moveFocus(first.id);
        return;
      }
      const next = renderer.nearestInDirection(target, arrow);
      if (next !== null) moveFocus(next);
      return;
    }
    switch (e.key) {
      case 'Enter':
      case ' ': {
        if (target === null) return;
        e.preventDefault();
        const n = nodes.find((x) => x.id === target);
        if (n?.meta === true) props.onExpand(target);
        else props.onSelect(target, 'keyboard');
        return;
      }
      case 'e':
        if (target !== null) {
          e.preventDefault();
          props.onExpand(target);
        }
        return;
      case 't':
        e.preventDefault();
        props.onToggleTable?.();
        return;
      case 'x':
        if (target !== null) {
          e.preventDefault();
          props.onCollapse(target);
        }
        return;
      case '+':
      case '=':
        e.preventDefault();
        moveCamera({ ratio: renderer.getCamera().ratio / KEY_ZOOM_FACTOR });
        return;
      case '-':
        e.preventDefault();
        moveCamera({ ratio: renderer.getCamera().ratio * KEY_ZOOM_FACTOR });
        return;
      case '0':
        e.preventDefault();
        moveCamera({ x: 0.5, y: 0.5, ratio: 1 });
        return;
      case 'n':
      case 'p': {
        if (selectedId === null) return;
        const byDegree = new Map(nodes.map((n) => [n.id, n.degree ?? 0] as const));
        const ring = [...neighbourIds(selectedId)].sort((a, b) => (byDegree.get(b) ?? 0) - (byDegree.get(a) ?? 0) || (a < b ? -1 : 1));
        if (ring.length === 0) return;
        e.preventDefault();
        const at = focusId === null ? -1 : ring.indexOf(focusId);
        const step = e.key === 'n' ? 1 : -1;
        const nextId = ring[(((at + step) % ring.length) + ring.length) % ring.length];
        if (nextId !== undefined) moveFocus(nextId);
        return;
      }
    }
  };

  return (
    <div
      ref={props.hostRef}
      className="gx-canvas"
      data-testid="graph-canvas"
      role="group"
      aria-roledescription="graph canvas"
      aria-label="Graph canvas"
      aria-describedby={props.describedBy}
      tabIndex={0}
      onKeyDown={onKeyDown}
    >
      {props.children}
    </div>
  );
}

export const CANVAS_INSTRUCTIONS_ID = 'gx-canvas-instructions';
export const CANVAS_INSTRUCTIONS =
  'Arrow keys move between nodes, Enter selects, e expands, x collapses, plus and minus zoom, 0 fits, shift with arrows pans, t opens the table view.';
