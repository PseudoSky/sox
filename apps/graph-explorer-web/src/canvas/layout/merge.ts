/**
 * Pure layout helpers (UI-SPEC-components section 3; 7aa7ca41 AC-G42, AC-UI4): deterministic seeding of incoming nodes
 * and the position merge that guarantees every pre-existing node keeps displacement exactly 0.
 */
import type { NodeId, WireEdge, WireNode } from '@adhd/sox-graph-source/wire';
import type { XY } from '../../state/layout-engine';
import { fnv1a } from '../palette';

const GOLDEN_ANGLE = 2.399963229728653;
export const SEED_RING_STEP = 6;

/**
 * Deterministic spiral around `anchor`. The order is by id (not by input order) so the same set of ids always lands on
 * the same points; a hash-derived angle offset keeps different anchors from sharing a spiral arm.
 */
export function seedAround(anchor: XY, ids: readonly NodeId[], ringStep: number = SEED_RING_STEP): Map<NodeId, XY> {
  const sorted = [...ids].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const out = new Map<NodeId, XY>();
  sorted.forEach((id, i) => {
    const jitter = ((fnv1a(id) % 1000) / 1000) * 0.4;
    const angle = i * GOLDEN_ANGLE + jitter;
    const radius = ringStep * Math.sqrt(i + 1);
    out.set(id, { x: anchor.x + Math.cos(angle) * radius, y: anchor.y + Math.sin(angle) * radius });
  });
  return out;
}

/**
 * `existing` wins for every id it holds: an incoming position for a pre-existing id is ignored, so a layout run can
 * never move a node that was already placed. Returns the merged map, the positions that were genuinely new, and the
 * incoming ids that were refused.
 */
export function mergePositions(
  existing: ReadonlyMap<NodeId, XY>,
  incoming: ReadonlyMap<NodeId, XY>,
): { merged: Map<NodeId, XY>; added: Map<NodeId, XY>; refused: NodeId[] } {
  const merged = new Map<NodeId, XY>();
  for (const [id, p] of existing) merged.set(id, { x: p.x, y: p.y });
  const added = new Map<NodeId, XY>();
  const refused: NodeId[] = [];
  for (const [id, p] of incoming) {
    if (existing.has(id)) {
      refused.push(id);
      continue;
    }
    const q = { x: p.x, y: p.y };
    merged.set(id, q);
    added.set(id, { x: q.x, y: q.y });
  }
  return { merged, added, refused };
}

/** Largest distance any id present in `before` moved in `after` (a missing id counts as infinite). */
export function maxDisplacement(before: ReadonlyMap<NodeId, XY>, after: ReadonlyMap<NodeId, XY>): number {
  let max = 0;
  for (const [id, a] of before) {
    const b = after.get(id);
    if (b === undefined) return Infinity;
    max = Math.max(max, Math.hypot(a.x - b.x, a.y - b.y));
  }
  return max;
}

/**
 * Where incoming nodes should start: the position of the community meta-node they replace (the book keeps it while
 * hidden), else the centroid of already-positioned neighbours, else `undefined` (the engine then uses the origin).
 */
export function anchorFor(
  incoming: readonly WireNode[],
  edges: readonly WireEdge[],
  book: ReadonlyMap<NodeId, XY>,
): XY | undefined {
  const incomingIds = new Set(incoming.map((n) => n.id));
  for (const n of incoming) {
    if (n.communityId !== undefined) {
      const meta = book.get(n.communityId);
      if (meta !== undefined) return { x: meta.x, y: meta.y };
    }
  }
  let sx = 0;
  let sy = 0;
  let count = 0;
  for (const e of edges) {
    const other = incomingIds.has(e.source) && !incomingIds.has(e.target) ? e.target : incomingIds.has(e.target) && !incomingIds.has(e.source) ? e.source : null;
    if (other === null) continue;
    const p = book.get(other);
    if (p === undefined) continue;
    sx += p.x;
    sy += p.y;
    count++;
  }
  return count === 0 ? undefined : { x: sx / count, y: sy / count };
}
