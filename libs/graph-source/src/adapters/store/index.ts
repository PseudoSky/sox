/**
 * `@adhd/sox-graph-source/store` - StoreGraphSource over the sox graph-store databases (memory, backlog).
 * STUB owned by G-2 (write scope `src/adapters/store/**`): the factory exists so the subpath resolves; it throws
 * NOT_IMPLEMENTED until G-2 replaces it. Native-chain drivers must be reached lazily (ADR-0019), never imported here.
 */
import { notImplemented } from '../../contract/errors';
import type { GraphSource, GraphSourceFactory, GraphSourceFactoryConfig } from '../../contract/graph-source';

export interface StoreGraphSourceConfig extends GraphSourceFactoryConfig {
  /** Absolute path of the graph-store database file. */
  dbPath: string;
}

export const createStoreGraphSource: GraphSourceFactory<StoreGraphSourceConfig> = (config): GraphSource => {
  throw notImplemented(`StoreGraphSource for source '${config.id}' (G-2)`);
};
