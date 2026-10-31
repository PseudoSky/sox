/**
 * CPU pointer hit-testing for individual nodes (7aa7ca41 AC-UI54; backlog defect f67d20a8, old 736d9428). Pure: no DOM, no
 * renderer, no clock. The sigma and mock adapters project their visible nodes to screen css px, hand them in as `HitPoint`s
 * and answer `pickNode` from here, so hover, click, double-click, drag-start and the context menu all resolve one way.
 *
 * Tier: unit (hit-test.spec.ts), real-Chrome end to end (perf/run.mjs, AC-UI54).
 * Failure mode guarded: sigma's GPU picking buffer answers null for small nodes (measured 1-33 percent at LOD 1, 0.7 percent for
 * the size-2 dots at LOD 0), so a node that is plainly under the pointer could not be hovered or selected.
 *
 * Rule. `hitRadius = max(drawnRadius, radius)` (radius defaults to `MIN_HIT_RADIUS_PX`). A point is a candidate when the
 * pointer is within `hitRadius` of its centre. The winner has the smallest `distance / hitRadius`. A tie (scores equal to
 * within `SCORE_EPSILON`) breaks, in order, by: higher `zIndex`; a meta-node over a regular node; higher draw `order` (later
 * drawn = on top); smaller id.
 *
 * Spec note: UI-SPEC-states section 5 lists "zIndex, then draw order, then smaller id; a meta-node outranks a regular node on a
 * remaining tie". `order` is unique per node, so after zIndex and order nothing can remain tied and the meta rule could never
 * decide anything. Meta is therefore ranked straight after zIndex (it never overrides an explicit zIndex), which is the
 * smallest change that makes the stated rule reachable.
 */
import type { NodeId } from '@adhd/sox-graph-source/wire';
import { HIT_GRID_CELL_PX, MIN_HIT_RADIUS_PX } from '../limits';

export interface HitPoint {
  id: NodeId;
  /** Screen position, css px relative to the canvas element. */
  x: number;
  y: number;
  /** Radius the node is drawn with, css px. */
  drawnRadius: number;
  zIndex: number;
  /** Draw order: higher = drawn later = on top. */
  order: number;
  meta: boolean;
}

/** Scores closer than this are a tie (they are ratios in [0, 1], so this is far below one device pixel at any radius). */
export const SCORE_EPSILON = 1e-9;

export const hitRadiusOf = (p: Pick<HitPoint, 'drawnRadius'>, radius: number = MIN_HIT_RADIUS_PX): number => Math.max(p.drawnRadius, radius);

/** Negative when `a` beats `b` at equal-or-near score (the tie-break chain), positive when `b` wins. */
function tieBreak(a: HitPoint, b: HitPoint): number {
  if (a.zIndex !== b.zIndex) return b.zIndex - a.zIndex;
  if (a.meta !== b.meta) return a.meta ? -1 : 1;
  if (a.order !== b.order) return b.order - a.order;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/** True when candidate `a` (score `sa`) beats the current best `b` (score `sb`). */
function beats(a: HitPoint, sa: number, b: HitPoint, sb: number): boolean {
  if (sa < sb - SCORE_EPSILON) return true;
  if (sa > sb + SCORE_EPSILON) return false;
  return tieBreak(a, b) < 0;
}

function score(p: HitPoint, px: number, py: number, radius: number): number {
  const r = hitRadiusOf(p, radius);
  if (!(r > 0) || !Number.isFinite(p.x) || !Number.isFinite(p.y)) return Number.POSITIVE_INFINITY;
  const dx = p.x - px;
  const dy = p.y - py;
  const d2 = dx * dx + dy * dy;
  if (!(d2 <= r * r)) return Number.POSITIVE_INFINITY; // also rejects a NaN pointer
  return Math.sqrt(d2) / r;
}

/** The node under the pointer at (`px`, `py`), or null. O(n): the reference the grid index is tested against. */
export function hitTest(points: readonly HitPoint[], px: number, py: number, radius: number = MIN_HIT_RADIUS_PX): NodeId | null {
  let best: HitPoint | null = null;
  let bestScore = Number.POSITIVE_INFINITY;
  for (const p of points) {
    const s = score(p, px, py, radius);
    if (s === Number.POSITIVE_INFINITY) continue;
    if (best === null || beats(p, s, best, bestScore)) {
      best = p;
      bestScore = s;
    }
  }
  return best === null ? null : best.id;
}

export interface HitIndex {
  /** Same answer as `hitTest` for any pointer position inside the bounds; null outside them. */
  query(px: number, py: number): NodeId | null;
  /** Points kept (those whose hit disc touches the bounds). */
  readonly size: number;
}

export interface HitIndexOptions {
  width: number;
  height: number;
  radius?: number;
  cell?: number;
}

/**
 * Uniform grid over the visible area: every point is filed under each cell its hit disc's bounding box touches, so a query
 * reads one cell and tests only the points filed there. Points whose disc misses the bounds are dropped (the pointer is always
 * inside the canvas element, so they can never win). Build is O(n); a query is O(points in one cell).
 */
export function buildHitIndex(points: readonly HitPoint[], opts: HitIndexOptions): HitIndex {
  const radius = opts.radius ?? MIN_HIT_RADIUS_PX;
  const cell = opts.cell ?? HIT_GRID_CELL_PX;
  const { width, height } = opts;
  const cols = Math.max(1, Math.ceil(width / cell));
  const rows = Math.max(1, Math.ceil(height / cell));
  const buckets: Array<HitPoint[] | undefined> = new Array<HitPoint[] | undefined>(cols * rows);
  let size = 0;
  for (const p of points) {
    const r = hitRadiusOf(p, radius);
    if (!(r > 0) || !Number.isFinite(p.x) || !Number.isFinite(p.y)) continue;
    if (p.x + r < 0 || p.y + r < 0 || p.x - r > width || p.y - r > height) continue;
    const c0 = Math.max(0, Math.floor((p.x - r) / cell));
    const c1 = Math.min(cols - 1, Math.floor((p.x + r) / cell));
    const r0 = Math.max(0, Math.floor((p.y - r) / cell));
    const r1 = Math.min(rows - 1, Math.floor((p.y + r) / cell));
    for (let cy = r0; cy <= r1; cy++) {
      for (let cx = c0; cx <= c1; cx++) {
        const k = cy * cols + cx;
        const list = buckets[k];
        if (list === undefined) buckets[k] = [p];
        else list.push(p);
      }
    }
    size++;
  }
  return {
    size,
    query(px, py) {
      if (!(px >= 0 && py >= 0 && px <= width && py <= height)) return null;
      const list = buckets[Math.min(rows - 1, Math.floor(py / cell)) * cols + Math.min(cols - 1, Math.floor(px / cell))];
      return list === undefined ? null : hitTest(list, px, py, radius);
    },
  };
}
