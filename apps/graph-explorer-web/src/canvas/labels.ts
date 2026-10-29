/**
 * The label reducer (UI-SPEC-states section 3; 7aa7ca41 AC-G43, AC-UI6). Pure. Decides which nodes carry a label at a
 * LOD level; collision culling is left to the renderer. At no zoom level are more than `LABEL_BUDGET_MAX` (150) labels
 * chosen, and never more than the level's own budget; selected, hovered and keyboard-focused nodes are always labelled
 * and count toward that budget.
 */
import type { NodeId } from '@adhd/sox-graph-source/wire';
import { LABEL_BUDGET_L0, LABEL_BUDGET_L1, LABEL_BUDGET_L2, LABEL_BUDGET_L3, LABEL_BUDGET_MAX } from './limits';
import type { LodLevel } from './lod';

export const LABEL_BUDGETS: Readonly<Record<LodLevel, number>> = {
  0: LABEL_BUDGET_L0,
  1: LABEL_BUDGET_L1,
  2: LABEL_BUDGET_L2,
  3: LABEL_BUDGET_L3,
};

export function labelBudget(lod: LodLevel): number {
  return Math.min(LABEL_BUDGETS[lod], LABEL_BUDGET_MAX);
}

export interface LabelCandidate {
  id: NodeId;
  degree?: number | undefined;
  importance?: number | undefined;
}

export interface LabelContext {
  lod: LodLevel;
  selectedId: NodeId | null;
  hoveredId: NodeId | null;
  focusedId: NodeId | null;
  matchIds?: ReadonlySet<NodeId>;
  /** Neighbours of the selection: ranked just after search matches (UI-SPEC: "top N by degree + selection neighbours"). */
  neighborIds?: ReadonlySet<NodeId>;
  /**
   * Optional viewport filter (used at the focus level: "all labels in viewport up to 150"). The forced ids bypass it.
   * Receives only candidates; return false to leave a node unlabelled.
   */
  inViewport?: ((id: NodeId) => boolean) | undefined;
  /**
   * Label slots to leave free for labels the renderer adds on its own (sigma labels the hovered node whatever this
   * reducer chose). Chosen labels + `reserve` never exceed the level budget, so hovering cannot push the drawn labels past
   * 150 / 12. Hover is deliberately NOT an input here: a hover must not cause a relabel (AC-G44).
   */
  reserve?: number | undefined;
}

/** Rank key: forced tiers first, then degree desc, importance desc, id asc. */
export function labelReducer(nodes: readonly LabelCandidate[], ctx: LabelContext): Set<NodeId> {
  const budget = Math.max(0, labelBudget(ctx.lod) - Math.max(0, ctx.reserve ?? 0));
  const tier = (id: NodeId): number => {
    if (id === ctx.selectedId) return 0;
    if (id === ctx.hoveredId) return 1;
    if (id === ctx.focusedId) return 2;
    if (ctx.matchIds?.has(id) === true) return 3;
    if (ctx.neighborIds?.has(id) === true) return 4;
    return 5;
  };
  const eligible = nodes.filter((n) => tier(n.id) <= 2 || ctx.inViewport === undefined || ctx.inViewport(n.id));
  const ranked = [...eligible].sort(
    (a, b) =>
      tier(a.id) - tier(b.id) ||
      (b.degree ?? 0) - (a.degree ?? 0) ||
      (b.importance ?? 0) - (a.importance ?? 0) ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
  const out = new Set<NodeId>();
  for (const n of ranked) {
    if (out.size >= budget) break;
    out.add(n.id);
  }
  return out;
}
