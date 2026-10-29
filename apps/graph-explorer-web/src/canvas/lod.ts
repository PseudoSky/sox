/** Level of detail (UI-SPEC-states section 3; 7aa7ca41 AC-UI9). Pure; the store has no `lod` slice, it is derived. */
import type { GraphStoreState } from '../state/types';
import { selectVisibleGraph } from '../state/selectors';
import { LOD_OVERVIEW_NODE_COUNT, LOD_Z_CLUSTER, LOD_Z_DETAIL, LOD_Z_FOCUS } from './limits';

export type LodLevel = 0 | 1 | 2 | 3;

/**
 * `ratio` is the sigma camera ratio (smaller = closer), Z = 1 / ratio.
 *  0 Overview: Z < 0.5 or more than 1500 visible nodes;  1 Cluster: 0.5 <= Z < 1.5;  2 Detail: 1.5 <= Z < 4;  3 Focus: Z >= 4.
 * A non-finite or non-positive ratio is a camera that has not been laid out yet and reads as Cluster.
 */
export function lodFor(ratio: number, visibleNodes: number): LodLevel {
  if (visibleNodes > LOD_OVERVIEW_NODE_COUNT) return 0;
  if (!Number.isFinite(ratio) || ratio <= 0) return 1;
  const z = 1 / ratio;
  if (z < LOD_Z_CLUSTER) return 0;
  if (z < LOD_Z_DETAIL) return 1;
  if (z < LOD_Z_FOCUS) return 2;
  return 3;
}

/** The store-facing selector: LOD from the throttled camera mirror and the visible node count. */
export function selectLod(s: GraphStoreState): LodLevel {
  return lodFor(s.camera.ratio, selectVisibleGraph(s).nodes.length);
}
