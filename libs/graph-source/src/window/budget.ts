/**
 * Budget helpers: the server-side clamps every adapter applies before it touches a store (API-CONTRACT.md A, B1).
 */
import { createGraphSourceError } from '../contract/errors';
import { DEFAULT_MAX_NODES, DEFAULT_MAX_PER_NODE, HARD_MAX_NODES, HARD_MAX_PAGE } from '../contract/wire';
import type { GraphWindow } from '../contract/wire';

export interface ClampedBudget {
  /** The budget the adapter must honour: `min(requested, hardMax)`. */
  applied: number;
  /** Present only when `applied` differs from the request, shaped exactly like `GraphWindow.clamped`. */
  clamped?: NonNullable<GraphWindow['clamped']>;
}

function requirePositiveInteger(name: string, value: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 1) {
    throw createGraphSourceError('E_BAD_REQUEST', `${name} must be a finite number >= 1 (got ${String(value)})`);
  }
  return Math.floor(value);
}

/**
 * Clamp a `maxNodes` request to `HARD_MAX_NODES`. `undefined` means "use the default". A non-finite or `< 1` value is a
 * malformed request (`E_BAD_REQUEST`); a fraction is floored. The clamp is reported only when the applied value differs
 * from the request as written, so a caller that asks for 2000 is not told it was clamped.
 */
export function clampMaxNodes(requested: number | undefined, hardMax: number = HARD_MAX_NODES): ClampedBudget {
  if (requested === undefined) return { applied: Math.min(DEFAULT_MAX_NODES, hardMax) };
  const wanted = requirePositiveInteger('maxNodes', requested);
  const applied = Math.min(wanted, hardMax);
  return applied === requested ? { applied } : { applied, clamped: { requestedMaxNodes: requested, appliedMaxNodes: applied } };
}

/** Per-node fan-out cap: `undefined` -> `DEFAULT_MAX_PER_NODE`; below 1 or non-finite -> `E_BAD_REQUEST`. */
export function resolveMaxPerNode(requested: number | undefined): number {
  return requested === undefined ? DEFAULT_MAX_PER_NODE : requirePositiveInteger('maxPerNode', requested);
}

/** Page size: `undefined` -> `defaultLimit`; clamped to `max` (default `HARD_MAX_PAGE`); below 1 -> `E_BAD_REQUEST`. */
export function clampLimit(requested: number | undefined, defaultLimit: number, max: number = HARD_MAX_PAGE): number {
  if (requested === undefined) return Math.min(defaultLimit, max);
  return Math.min(requirePositiveInteger('limit', requested), max);
}
