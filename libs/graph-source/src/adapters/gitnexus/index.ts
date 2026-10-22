/**
 * `@adhd/sox-graph-source/gitnexus` - GitNexusGraphSource over `gitnexus cypher` (code graph).
 * STUB owned by G-3 (write scope `src/adapters/gitnexus/**`): the factory exists so the subpath resolves; it throws
 * NOT_IMPLEMENTED until G-3 replaces it.
 */
import { notImplemented } from '../../contract/errors';
import type { GraphSource, GraphSourceFactory, GraphSourceFactoryConfig } from '../../contract/graph-source';

export interface GitNexusGraphSourceConfig extends GraphSourceFactoryConfig {
  /** GitNexus repo name (`gitnexus cypher -r <repo>`). */
  repo: string;
}

export const createGitNexusGraphSource: GraphSourceFactory<GitNexusGraphSourceConfig> = (config): GraphSource => {
  throw notImplemented(`GitNexusGraphSource for source '${config.id}' (G-3)`);
};
