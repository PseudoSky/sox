/** Renderer-independent geometry shared by every adapter: keyboard neighbour search, convex hulls, bounding boxes. */
import type { NodeId } from '@adhd/sox-graph-source/wire';
import type { Direction, XYPoint } from './types';

/**
 * The nearest node whose direction from `from` lies within 45 degrees of `dir` (screen axes: up is -y). Ties break by
 * id so the result is deterministic. `null` when nothing lies that way.
 */
export function nearestInDirection(
  positions: ReadonlyMap<NodeId, XYPoint>,
  from: NodeId,
  dir: Direction,
  skip?: (id: NodeId) => boolean,
): NodeId | null {
  const origin = positions.get(from);
  if (origin === undefined) return null;
  let best: NodeId | null = null;
  let bestDist = Infinity;
  for (const [id, p] of positions) {
    if (id === from || skip?.(id) === true) continue;
    const dx = p.x - origin.x;
    const dy = p.y - origin.y;
    const along = dir === 'right' ? dx : dir === 'left' ? -dx : dir === 'down' ? dy : -dy;
    const across = dir === 'left' || dir === 'right' ? dy : dx;
    if (along <= 0 || Math.abs(across) > along) continue;
    const dist = dx * dx + dy * dy;
    if (dist < bestDist || (dist === bestDist && best !== null && id < best)) {
      best = id;
      bestDist = dist;
    }
  }
  return best;
}

/** Andrew's monotone chain. Collinear and duplicate points are dropped; fewer than 3 distinct points returns them as is. */
export function convexHull(points: readonly XYPoint[]): XYPoint[] {
  const pts = [...points].sort((a, b) => a.x - b.x || a.y - b.y);
  const uniq: XYPoint[] = [];
  for (const p of pts) {
    const last = uniq[uniq.length - 1];
    if (last === undefined || last.x !== p.x || last.y !== p.y) uniq.push(p);
  }
  if (uniq.length < 3) return uniq;
  const cross = (o: XYPoint, a: XYPoint, b: XYPoint): number => (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
  const lower: XYPoint[] = [];
  for (const p of uniq) {
    while (lower.length >= 2 && cross(lower[lower.length - 2] as XYPoint, lower[lower.length - 1] as XYPoint, p) <= 0) lower.pop();
    lower.push(p);
  }
  const upper: XYPoint[] = [];
  for (let i = uniq.length - 1; i >= 0; i--) {
    const p = uniq[i] as XYPoint;
    while (upper.length >= 2 && cross(upper[upper.length - 2] as XYPoint, upper[upper.length - 1] as XYPoint, p) <= 0) upper.pop();
    upper.push(p);
  }
  lower.pop();
  upper.pop();
  return [...lower, ...upper];
}

export function centroid(points: readonly XYPoint[]): XYPoint {
  if (points.length === 0) return { x: 0, y: 0 };
  let x = 0;
  let y = 0;
  for (const p of points) {
    x += p.x;
    y += p.y;
  }
  return { x: x / points.length, y: y / points.length };
}

/** Push every vertex `pad` units away from the polygon centroid (a hull padded outward). */
export function padPolygon(poly: readonly XYPoint[], pad: number): XYPoint[] {
  const c = centroid(poly);
  return poly.map((p) => {
    const dx = p.x - c.x;
    const dy = p.y - c.y;
    const len = Math.hypot(dx, dy);
    return len === 0 ? { x: p.x, y: p.y } : { x: p.x + (dx / len) * pad, y: p.y + (dy / len) * pad };
  });
}

export function boundsOf(points: readonly XYPoint[]): { minX: number; minY: number; maxX: number; maxY: number } | null {
  if (points.length === 0) return null;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const p of points) {
    if (p.x < minX) minX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.x > maxX) maxX = p.x;
    if (p.y > maxY) maxY = p.y;
  }
  return { minX, minY, maxX, maxY };
}
