/**
 * Deterministic ranking (API-CONTRACT.md B1): importance desc, degree desc, id asc. The id tie-break makes the order a
 * total order over distinct ids, so the same input gives the same output regardless of the order a store returned rows.
 */
import type { NodeId } from '../contract/wire';

export interface Rankable {
  id: NodeId;
  importance?: number | undefined;
  degree?: number | undefined;
}

/** Missing and non-finite (NaN, +-Infinity) scores rank as 0 so one bad row cannot make the comparator inconsistent. */
function score(value: number | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

/** Code-unit string comparison, locale independent (`localeCompare` varies across ICU builds). */
export function compareIds(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function compareRank(a: Rankable, b: Rankable): number {
  return score(b.importance) - score(a.importance) || score(b.degree) - score(a.degree) || compareIds(a.id, b.id);
}

/** A sorted copy; never mutates the input. */
export function rankNodes<T extends Rankable>(nodes: readonly T[]): T[] {
  return [...nodes].sort(compareRank);
}

/** The ranking as an ascending sort tuple (for keyset cursors): `[-importance, -degree, id]`. */
export function rankKey(node: Rankable): [number, number, string] {
  // `0 - x` rather than `-x` so a score of 0 never becomes -0 (JSON would then lose nothing, but Object.is would differ).
  return [0 - score(node.importance), 0 - score(node.degree), node.id];
}
