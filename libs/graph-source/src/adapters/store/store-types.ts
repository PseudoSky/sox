/**
 * The ONE module in this subtree that names `@adhd/sox-graph-store` / `@adhd/sox-store-adapter`. TYPES only: every
 * statement here is erased at emit, so nothing in `dist` resolves either package at load time (ADR-0019, AC-G76).
 *
 * `@nx/enforce-module-boundaries` is disabled for this file alone. `graph-source` is tagged `area:platform` (AC-G5) and
 * `eslint.config.js` lets `area:platform` depend only on platform/shared libs, but `ARCHITECTURE.md` (line 50) sanctions
 * exactly this edge: "graph-source is area:platform-tagged (it imports data libs; nothing data imports it)". The
 * depConstraints and the architecture document disagree; this single, auditable exception stands until the owner
 * settles which one moves (reported with the G-2 return). Every other file here imports these types from `./store-types`.
 */
/* eslint-disable @nx/enforce-module-boundaries */
import type * as GraphStoreModule from '@adhd/sox-graph-store';
import type * as StoreAdapterModule from '@adhd/sox-store-adapter';

export type { EdgeRecord, GraphBackend, NodeRecord } from '@adhd/sox-graph-store';
export type { StoreAdapter } from '@adhd/sox-store-adapter';

/** The slice of `@adhd/sox-store-adapter` the default opener calls. */
export type StoreAdapterApi = Pick<typeof StoreAdapterModule, 'createSqliteAdapter' | 'createTursoAdapter' | 'resolveConcurrencyMode'>;
/** The slice of `@adhd/sox-graph-store` the default opener calls. */
export type GraphStoreApi = Pick<typeof GraphStoreModule, 'createGraphBackend'>;
