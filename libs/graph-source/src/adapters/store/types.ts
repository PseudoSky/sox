/**
 * The seam between StoreGraphSource and a concrete graph-store database (OD-1 gate, ITEMS.md G-2).
 *
 * The source never opens a database itself: it asks a `StoreOpener` for one, lazily, on the first query, and closes
 * it after `idleReleaseMs`. The default opener (`./open.ts`) is the soft-readonly `store-adapter` open; tests inject
 * openers over sqlite fixtures, and the owner's OD-1 decision may swap in a daemon-backed one without touching the
 * source. Only TYPES are imported from graph-store / store-adapter here (ADR-0019, AC-G76).
 */
import type { GraphBackend } from './store-types';

export type StoreEngine = 'turso' | 'sqlite';

/** What a source asks an opener for. `readonly: true` is a literal: this adapter cannot request a writable store. */
export interface StoreOpenRequest {
  readonly dbPath: string;
  readonly engine: StoreEngine;
  readonly readonly: true;
  /** Keeps `fts_match`/`fts_score` working on a Turso readonly connection (BL-391); a no-op for sqlite. */
  readonly allowFtsInReadonly: true;
}

/**
 * The READ half of `GraphBackend`, nothing else. A closed object: no write method exists on it at runtime, so a
 * forced `backend.writeNode(...)` is a TypeError, and the adapter underneath is wrapped by `guardReadOnlyAdapter`.
 */
export type ReadBackend = Pick<
  GraphBackend,
  'capabilities' | 'getNodeByUid' | 'getNodesByIds' | 'queryNodes' | 'searchNodes' | 'countBy' | 'getEdges'
>;

/**
 * SELECT-only access for the few reads `GraphBackend` has no verb for: batched uid -> rowid resolution, node
 * eligibility, per-relation aggregate counts and the watermark maxima. Anything that is not a single SELECT throws.
 */
export interface StoreReader {
  all<T extends object>(sql: string, params?: readonly (string | number)[]): Promise<T[]>;
}

export interface OpenedStore {
  readonly backend: ReadBackend;
  readonly reader: StoreReader;
  /** Releases the connection and its lease. Idempotent. */
  close(): Promise<void>;
}

export type StoreOpener = (request: StoreOpenRequest) => Promise<OpenedStore>;
