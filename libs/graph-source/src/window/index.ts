/** Shared windowing helpers (G-4): budget/clamp, ranking, fan-out + stubs, cursors, induced edges, meta-node aggregation. */
export { clampLimit, clampMaxNodes, resolveMaxPerNode } from './budget';
export type { ClampedBudget } from './budget';
export { compareIds, compareRank, rankKey, rankNodes } from './rank';
export type { Rankable } from './rank';
export { compareSortKeys, decodeCursor, encodeCursor, paginate } from './cursor';
export type { CursorPayload, Page, PageOptions, SortKey } from './cursor';
export { inducedEdges } from './induced';
export { buildNeighbourhoodWindow } from './neighbourhood';
export type { CandidateGraph, NeighbourhoodWindow, NeighbourhoodWindowOptions } from './neighbourhood';
export { COMMUNITY_KIND, aggregateCommunityEdges, aggregateExternalEdges, communityMetaNodes, tallyKinds } from './meta';
export type { CommunityInput, ExternalEdges } from './meta';
