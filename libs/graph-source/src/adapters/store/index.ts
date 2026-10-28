/**
 * `@adhd/sox-graph-source/store` - StoreGraphSource over the sox graph-store databases (memory, backlog).
 *
 * ADR-0019: this subtree imports `@adhd/sox-graph-store` / `@adhd/sox-store-adapter` as TYPES only; the packages (and the
 * drivers behind them) are reached by a cached dynamic import on the first open, so constructing a source or calling
 * `info()` loads none of them. Wiring to the real memory/backlog stores is gated on the owner's OD-1 decision.
 */
export { STORE_FLAVOR, createStoreGraphSource } from './store-graph-source';
export type { StoreGraphSourceConfig } from './store-graph-source';
export { createDefaultStoreOpener, isStoreEngine } from './open';
export type { StoreModuleLoaders } from './open';
export { createOpenedStore, guardReadOnlyAdapter } from './read-only';
export type { OpenedStore, ReadBackend, StoreEngine, StoreOpenRequest, StoreOpener, StoreReader } from './types';
