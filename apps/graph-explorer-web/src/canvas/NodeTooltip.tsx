/** The hover tooltip (label, kind, degree). Subscribes to the hover controller only (7aa7ca41 AC-UI7, AC-G44). */
import { useLayoutEffect, useRef, useSyncExternalStore, type ReactElement } from 'react';
import type { NodeId } from '@adhd/sox-graph-source/wire';
import type { HoverController } from './hover';

export interface TooltipInfo {
  label: string;
  kind: string;
  degree?: number | undefined;
  community?: string | undefined;
}

export interface NodeTooltipProps {
  controller: HoverController;
  /** Read at show time from the latest graph; it is a function so the tooltip never needs the graph as a prop. */
  lookup(id: NodeId): TooltipInfo | undefined;
  /**
   * Where the tooltip's offset parent starts, so `clientX/Y` can be turned into local coordinates. With `width` / `height`
   * (the container's size) the tooltip is kept inside it; a container reported as 0 x 0 (not laid out) is not clamped.
   */
  origin(): { left: number; top: number; width?: number; height?: number };
  reducedMotion: boolean;
}

export const TOOLTIP_ID = 'gx-node-tooltip';
/** Pointer offset and the gap kept to the container's edges (px). */
const POINTER_OFFSET = 12;
const EDGE_GAP = 4;

/** Pulls `value` back so a box of `size` fits inside `[0, extent]`; a box larger than the extent pins to 0. */
function clamp(value: number, size: number, extent: number | undefined): number {
  if (extent === undefined || extent <= 0) return value;
  return Math.max(0, Math.min(value, extent - size - EDGE_GAP));
}

export function NodeTooltip(props: NodeTooltipProps): ReactElement | null {
  const snap = useSyncExternalStore(props.controller.subscribe, props.controller.getSnapshot, props.controller.getSnapshot);
  const ref = useRef<HTMLDivElement>(null);
  const o = snap === null ? null : props.origin();
  const left = snap === null || o === null ? 0 : snap.clientX - o.left + POINTER_OFFSET;
  const top = snap === null || o === null ? 0 : snap.clientY - o.top + POINTER_OFFSET;
  // The tooltip's own size is only known after it is laid out, so the clamp is applied to the element before paint.
  useLayoutEffect(() => {
    const el = ref.current;
    if (el === null || o === null) return;
    el.style.left = `${clamp(left, el.offsetWidth, o.width)}px`;
    el.style.top = `${clamp(top, el.offsetHeight, o.height)}px`;
  });
  if (snap === null) return null;
  const info = props.lookup(snap.id);
  if (info === undefined) return null;
  return (
    <div
      ref={ref}
      role="tooltip"
      id={TOOLTIP_ID}
      data-testid="node-tooltip"
      className={props.reducedMotion ? 'gx-tooltip' : 'gx-tooltip gx-fade-in'}
      style={{ left, top }}
    >
      <strong className="gx-tooltip__label">{info.label}</strong>
      <span className="gx-tooltip__meta">
        {info.kind}
        {info.degree !== undefined ? `, ${info.degree} connections` : ''}
      </span>
      {info.community !== undefined && <span className="gx-tooltip__meta">Community: {info.community}</span>}
    </div>
  );
}
