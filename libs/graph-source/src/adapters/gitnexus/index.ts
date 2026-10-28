/**
 * `@adhd/sox-graph-source/gitnexus` - GitNexusGraphSource over `gitnexus cypher` (code graph).
 * Transport decision (OD-3): docs/design/graph-explorer/DECISION-OD3-gitnexus-transport.md.
 */
import type { GraphSource, GraphSourceFactory } from '../../contract/graph-source';
import { GitNexusGraphSource } from './source';
import type { GitNexusGraphSourceConfig } from './source';

export type { GitNexusGraphSourceConfig } from './source';
export { GitNexusGraphSource } from './source';

export const createGitNexusGraphSource: GraphSourceFactory<GitNexusGraphSourceConfig> = (config): GraphSource => new GitNexusGraphSource(config);
