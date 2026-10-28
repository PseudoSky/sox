/**
 * The community index: which N-members each community holds, built once per watermark from batched `MEMBER_OF` reads
 * (`getEdges({dsts: <= 499 communities, rels: ['MEMBER_OF']})`) and light node lookups, never a per-node query.
 *
 * Multi-membership: a node can belong to several communities. Everywhere a single answer is needed (`communityId`,
 * the community an edge is aggregated into) it is the LOWEST wire id (API-CONTRACT.md A `WireNode.communityId`).
 * Memory is O(memberships); it is released with the memo on idle release.
 */
import { MAX_EXTERNAL_EDGES } from '../../contract/wire';
import type { NodeId, WireEdge } from '../../contract/wire';
import { compareIds, communityMetaNodes, tallyKinds } from '../../window';
import type { CommunityInput } from '../../window';
import type { EdgeRecord } from './store-types';
import { MEMBERSHIP_REL } from './graph-reads';
import type { GraphReads } from './graph-reads';
import { encodeWireName } from './wire-names';

export interface IndexedCommunity {
  /** Community node rowid. */
  row: number;
  /** Wire id of the community meta-node. */
  id: NodeId;
  label: string;
  /** Rowids of the members that are in N, ascending. */
  memberRows: number[];
  /** Wire kind -> count over the members. */
  memberKinds: Record<string, number>;
}

export interface CommunityIndex {
  /** Ascending by wire id. */
  communities: IndexedCommunity[];
  byId: Map<NodeId, IndexedCommunity>;
  /** Member rowid -> wire ids of its communities, ascending (so `[0]` is the lowest id). */
  communitiesOf: Map<number, NodeId[]>;
  /** Member rowid -> stored uid (for building wire ids without another read). */
  uidOf: Map<number, string>;
}

const MEMO_KEY = 'communityIndex';

/** Builds (or returns the memoized) index. An empty `communities` array means the store has no communities. */
export async function communityIndex(reads: GraphReads): Promise<CommunityIndex> {
  const cached = reads.memo.extra.get(MEMO_KEY) as CommunityIndex | undefined;
  if (cached !== undefined) return cached;
  const directory = await reads.directory();
  const rowsByCommunity = await reads.memberRows([...directory.keys()]);
  const everyMember = new Set<number>();
  for (const rows of rowsByCommunity.values()) for (const r of rows) everyMember.add(r);
  const lights = await reads.lights([...everyMember]);

  const communities: IndexedCommunity[] = [];
  const communitiesOf = new Map<number, NodeId[]>();
  const uidOf = new Map<number, string>();
  for (const entry of directory.values()) {
    const id = encodeWireName(entry.uid);
    const memberRows = (rowsByCommunity.get(entry.rowid) ?? []).filter((r) => lights.has(r));
    const kinds = tallyKinds(memberRows.map((r) => encodeWireName(lights.get(r)?.kind ?? '')));
    communities.push({ row: entry.rowid, id, label: entry.label, memberRows, memberKinds: kinds });
    for (const r of memberRows) {
      const list = communitiesOf.get(r) ?? [];
      list.push(id);
      communitiesOf.set(r, list);
      const light = lights.get(r);
      if (light !== undefined) uidOf.set(r, light.uid);
    }
  }
  communities.sort((a, b) => compareIds(a.id, b.id));
  for (const [r, list] of communitiesOf) communitiesOf.set(r, [...new Set(list)].sort(compareIds));
  const index: CommunityIndex = { communities, byId: new Map(communities.map((c) => [c.id, c])), communitiesOf, uidOf };
  reads.memo.extra.set(MEMO_KEY, index);
  return index;
}

export function communityInputs(index: CommunityIndex): CommunityInput[] {
  return index.communities.map((c) => ({ id: c.id, label: c.label, memberCount: c.memberRows.length, memberKinds: c.memberKinds }));
}

/** All meta-nodes in order memberCount desc, id asc (the overview order). */
export function allMetaNodes(index: CommunityIndex): ReturnType<typeof communityMetaNodes> {
  return communityMetaNodes(communityInputs(index), index.communities.length);
}

/** Aggregation rel: the most frequent underlying rel, ties broken by rel asc (same rule as the shared meta helpers). */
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

export interface ExternalAggregate {
  edges: WireEdge[];
  truncated: boolean;
}

/**
 * `externalEdges` for one community page. For every returned member and every OTHER community some neighbour of that
 * member belongs to, one aggregated edge whose weight is the number of distinct underlying edges between the member and
 * that community's members (either direction). A neighbour that is itself in this community still counts towards a
 * different community it also belongs to: weights are the truth the conformance suite recomputes through `edgesBetween`.
 * Order: weight desc, target id asc, source id asc; capped at MAX_EXTERNAL_EDGES with an honest `truncated`.
 */
export function aggregateExternal(
  index: CommunityIndex,
  thisCommunity: NodeId,
  memberRows: readonly number[],
  incident: ReadonlyMap<number, readonly EdgeRecord[]>,
  uidOfRow: (row: number) => string | undefined,
): ExternalAggregate {
  type Bucket = { source: NodeId; target: NodeId; weight: number; rels: Map<string, number> };
  const buckets = new Map<string, Bucket>();
  for (const row of memberRows) {
    const sourceUid = uidOfRow(row);
    if (sourceUid === undefined) continue;
    const source = encodeWireName(sourceUid);
    for (const edge of incident.get(row) ?? []) {
      const other = edge.src === row ? edge.dst : edge.src;
      if (other === row) continue;
      const otherCommunities = index.communitiesOf.get(other);
      if (otherCommunities === undefined) continue;
      for (const target of otherCommunities) {
        if (target === thisCommunity) continue;
        const key = `${source}\u0000${target}`;
        let bucket = buckets.get(key);
        if (bucket === undefined) buckets.set(key, (bucket = { source, target, weight: 0, rels: new Map() }));
        bucket.weight += 1;
        bucket.rels.set(edge.rel, (bucket.rels.get(edge.rel) ?? 0) + 1);
      }
    }
  }
  const all = [...buckets.values()]
    .map((b): WireEdge => {
      const rel = encodeWireName(dominantRel(b.rels));
      return { id: `agg|${b.source}|${rel}|${b.target}`, source: b.source, target: b.target, rel, weight: b.weight, aggregated: true };
    })
    .sort((a, b) => (b.weight ?? 0) - (a.weight ?? 0) || compareIds(a.target, b.target) || compareIds(a.source, b.source));
  return { edges: all.slice(0, MAX_EXTERNAL_EDGES), truncated: all.length > MAX_EXTERNAL_EDGES };
}

/**
 * Aggregated inter-community edges among the communities of one overview page: one edge per ordered (source community,
 * target community) pair, weight = number of underlying edges. `edgeRecords` are edges of E whose source is a member of
 * a listed community; members are attributed to their lowest-id community when that community is on the page.
 */
export function pageAggregates(
  index: CommunityIndex,
  pageIds: ReadonlySet<NodeId>,
  edgeRecords: readonly EdgeRecord[],
): WireEdge[] {
  const ownerOf = (row: number): NodeId | undefined => {
    const owner = index.communitiesOf.get(row)?.[0];
    return owner !== undefined && pageIds.has(owner) ? owner : undefined;
  };
  const buckets = new Map<string, { source: NodeId; target: NodeId; weight: number; rels: Map<string, number> }>();
  const seen = new Set<string>();
  for (const e of edgeRecords) {
    if (e.rel === MEMBERSHIP_REL) continue;
    const key = `${e.src}\u0000${e.rel}\u0000${e.dst}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const from = ownerOf(e.src);
    const to = ownerOf(e.dst);
    if (from === undefined || to === undefined || from === to) continue;
    const bucketKey = `${from}\u0000${to}`;
    let bucket = buckets.get(bucketKey);
    if (bucket === undefined) buckets.set(bucketKey, (bucket = { source: from, target: to, weight: 0, rels: new Map() }));
    bucket.weight += 1;
    bucket.rels.set(e.rel, (bucket.rels.get(e.rel) ?? 0) + 1);
  }
  return [...buckets.values()]
    .map((b): WireEdge => {
      const rel = encodeWireName(dominantRel(b.rels));
      return { id: `agg|${b.source}|${rel}|${b.target}`, source: b.source, target: b.target, rel, weight: b.weight, aggregated: true };
    })
    .sort((a, b) => (b.weight ?? 0) - (a.weight ?? 0) || compareIds(a.source, b.source) || compareIds(a.target, b.target));
}
