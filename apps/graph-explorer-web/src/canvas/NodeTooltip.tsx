/** The hover tooltip (label, kind, degree). Subscribes to the hover controller only (7aa7ca41 AC-UI7, AC-G44). */
import { useSyncExternalStore, type ReactElement } from 'react';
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
  /** Where the tooltip's offset parent starts, so `clientX/Y` can be turned into local coordinates. */
  origin(): { left: number; top: number };
  reducedMotion: boolean;
}

export const TOOLTIP_ID = 'gx-node-tooltip';

export function NodeTooltip(props: NodeTooltipProps): ReactElement | null {
  const snap = useSyncExternalStore(props.controller.subscribe, props.controller.getSnapshot, props.controller.getSnapshot);
  if (snap === null) return null;
  const info = props.lookup(snap.id);
  if (info === undefined) return null;
  const o = props.origin();
  return (
    <div
      role="tooltip"
      id={TOOLTIP_ID}
      data-testid="node-tooltip"
      className={props.reducedMotion ? 'gx-tooltip' : 'gx-tooltip gx-fade-in'}
      style={{ left: snap.clientX - o.left + 12, top: snap.clientY - o.top + 12 }}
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
