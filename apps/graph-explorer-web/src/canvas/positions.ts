/**
 * The position book (UI-SPEC-states section 1, "Camera and positions"): a plain `Map`, not React state. It is the
 * source of node positions on the canvas and survives merges. Entries are never removed when a node leaves the visible
 * graph: a collapsed community's members keep theirs (re-expansion lands where it was) and an expanded meta-node keeps
 * the position it is restored to on collapse (7aa7ca41 AC-UI5). Only a source switch clears it.
 */
import type { NodeId } from '@adhd/sox-graph-source/wire';
import type { XYPoint } from './adapter/types';

export class PositionBook {
  private readonly map = new Map<NodeId, XYPoint>();

  get size(): number {
    return this.map.size;
  }

  has(id: NodeId): boolean {
    return this.map.has(id);
  }

  get(id: NodeId): XYPoint | undefined {
    return this.map.get(id);
  }

  set(id: NodeId, p: XYPoint): void {
    this.map.set(id, { x: p.x, y: p.y });
  }

  setMany(entries: Iterable<readonly [NodeId, XYPoint]>): void {
    for (const [id, p] of entries) this.set(id, p);
  }

  /** A copy, safe to hand to the layout engine as `pinned` while the book keeps changing. */
  snapshot(): Map<NodeId, XYPoint> {
    const out = new Map<NodeId, XYPoint>();
    for (const [id, p] of this.map) out.set(id, { x: p.x, y: p.y });
    return out;
  }

  clear(): void {
    this.map.clear();
  }
}
