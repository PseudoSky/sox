/**
 * Meta-node aggregation (API-CONTRACT.md A `WireNode.meta`, `GraphWindow.externalEdges`, B1 cases 11 and 13).
 * Communities are ordinary server-aggregated nodes: sigma has no compound nodes (ARCHITECTURE.md D3).
 */
import { HARD_MAX_PAGE, MAX_EXTERNAL_EDGES } from '../contract/wire';
import type { NodeId, WireEdge, WireNode } from '../contract/wire';
import { compareIds } from './rank';

export const COMMUNITY_KIND = 'community';

export interface CommunityInput {
  id: NodeId;
  label: string;
  /** Real member count in the full graph (not the window). */
  memberCount: number;
  memberKinds: Record<string, number>;
}

/** Count `kind -> n` for a set of members; keys sorted so equal inputs serialise identically. */
export function tallyKinds(kinds: Iterable<string>): Record<string, number> {
  const counts = new Map<string, number>();
  for (const kind of kinds) counts.set(kind, (counts.get(kind) ?? 0) + 1);
  return Object.fromEntries([...counts].sort(([a], [b]) => compareIds(a, b)));
}

/**
 * Community meta-nodes ranked `memberCount` desc then id asc, capped at `limit`. `importance` is `memberCount` divided by
 * the largest community's count (0..1) so the canvas can size by it; `degree` is left unset (it is a full-graph property).
 */
export function communityMetaNodes(communities: readonly CommunityInput[], limit: number = HARD_MAX_PAGE): WireNode[] {
  const largest = communities.reduce((m, c) => Math.max(m, c.memberCount), 0);
  return [...communities]
    .sort((a, b) => b.memberCount - a.memberCount || compareIds(a.id, b.id))
    .slice(0, limit)
    .map((c) => ({
      id: c.id,
      kind: COMMUNITY_KIND,
      label: c.label,
      meta: { memberCount: c.memberCount, memberKinds: c.memberKinds },
      importance: largest === 0 ? 0 : c.memberCount / largest,
    }));
}

/** The relationship that carries an aggregated edge: the most frequent underlying rel, ties broken by rel asc. */
function dominantRel(counts: ReadonlyMap<string, number>): string {
  let best = '';
  let bestCount = -1;
  for (const [rel, n] of [...counts].sort(([a], [b]) => compareIds(a, b))) {
    if (n > bestCount) {
      best = rel;
      bestCount = n;
    }
  }
  return best;
}

interface Bucket {
  source: NodeId;
  target: NodeId;
  weight: number;
  rels: Map<string, number>;
}

function bucketsToEdges(buckets: Iterable<Bucket>): WireEdge[] {
  return [...buckets].map((b) => {
    const rel = dominantRel(b.rels);
    return { id: `agg|${b.source}|${rel}|${b.target}`, source: b.source, target: b.target, rel, weight: b.weight, aggregated: true };
  });
}

function addTo(buckets: Map<string, Bucket>, source: NodeId, target: NodeId, rel: string): void {
  const key = `${source}\u0000${target}`;
  let bucket = buckets.get(key);
  if (bucket === undefined) buckets.set(key, (bucket = { source, target, weight: 0, rels: new Map() }));
  bucket.weight += 1;
  bucket.rels.set(rel, (bucket.rels.get(rel) ?? 0) + 1);
}

/**
 * Aggregated inter-community edges: one edge per ordered (source community, target community) pair with `weight` = the
 * number of underlying edges. Edges inside a community, or with an endpoint of unknown community, are not inter-community.
 * Ordered weight desc, then source asc, then target asc.
 */
export function aggregateCommunityEdges(edges: readonly WireEdge[], communityOf: ReadonlyMap<NodeId, NodeId>): WireEdge[] {
  const buckets = new Map<string, Bucket>();
  const seen = new Set<string>();
  for (const edge of edges) {
    if (seen.has(edge.id)) continue;
    seen.add(edge.id);
    const from = communityOf.get(edge.source);
    const to = communityOf.get(edge.target);
    if (from === undefined || to === undefined || from === to) continue;
    addTo(buckets, from, to, edge.rel);
  }
  return bucketsToEdges(buckets.values()).sort((a, b) => (b.weight ?? 0) - (a.weight ?? 0) || compareIds(a.source, b.source) || compareIds(a.target, b.target));
}

export interface ExternalEdges {
  edges: WireEdge[];
  truncated: boolean;
}

/**
 * `GraphWindow.externalEdges` for `getCommunityMembers`: for every returned member, one aggregated edge per OTHER community
 * it touches (`target` = that community's meta-node id, `weight` = the true count of underlying edges between the member
 * and that community). Neighbours inside `memberIds` or with no known community are skipped. Top `max` by weight desc, then
 * target id asc (then source asc, so the order is total); `truncated` is true iff more existed.
 */
export function aggregateExternalEdges(
  memberIds: ReadonlySet<NodeId>,
  edges: readonly WireEdge[],
  communityOf: ReadonlyMap<NodeId, NodeId>,
  max: number = MAX_EXTERNAL_EDGES,
): ExternalEdges {
  const buckets = new Map<string, Bucket>();
  const seen = new Set<string>();
  for (const edge of edges) {
    if (seen.has(edge.id)) continue;
    seen.add(edge.id);
    const sourceIn = memberIds.has(edge.source);
    const targetIn = memberIds.has(edge.target);
    if (sourceIn === targetIn) continue; // neither endpoint is a member, or both are (internal)
    const member = sourceIn ? edge.source : edge.target;
    const community = communityOf.get(sourceIn ? edge.target : edge.source);
    if (community === undefined || memberIds.has(community)) continue;
    addTo(buckets, member, community, edge.rel);
  }
  const all = bucketsToEdges(buckets.values()).sort(
    (a, b) => (b.weight ?? 0) - (a.weight ?? 0) || compareIds(a.target, b.target) || compareIds(a.source, b.source),
  );
  return { edges: all.slice(0, max), truncated: all.length > max };
}
