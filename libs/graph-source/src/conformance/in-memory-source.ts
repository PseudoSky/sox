/**
 * In-memory reference GraphSource: 200 nodes, 3 kinds, 6 communities, 3 rels, one high-degree hub.
 *
 * It is the executable form of API-CONTRACT.md B: the conformance suite must pass against it, adapter authors read it
 * to see what each operation means, and the mutation tests wrap it to prove every conformance case can fail.
 * It is deterministic (fixed generator, no clock, no randomness), has no I/O, and never writes: the data is held in
 * frozen arrays; `mutateFixture()` (a test affordance on the concrete class, not part of `GraphSource`) swaps in a new
 * snapshot so `watermark()` can be proven to move.
 */
import { createGraphSourceError } from '../contract/errors';
import type {
  ConformanceFixtureExpectations,
  ConformanceHarness,
  GraphSource,
  NeighbourhoodQuery,
} from '../contract/graph-source';
import {
  HARD_MAX_NODES,
  HARD_MAX_PAGE,
  MAX_EXTERNAL_EDGES,
  MAX_IDS_PER_EDGE_QUERY,
  type Cursor,
  type EdgeSet,
  type FrontierStub,
  type GraphSchema,
  type GraphWindow,
  type KindInfo,
  type NodeDetail,
  type NodeId,
  type NodePage,
  type RelInfo,
  type SearchPage,
  type SourceInfo,
  type WireEdge,
  type WireNode,
} from '../contract/wire';

/** What the generator below produces (asserted by in-memory-source.spec.ts against independent recounts). */
export const IN_MEMORY_FIXTURE: ConformanceFixtureExpectations = {
  nodeCount: 200,
  edgeCount: 528,
  knownNodeId: 'n010',
  knownHubId: 'n000',
  hubDegree: 96,
  searchTerm: 'quokka',
  searchHitId: 'n042',
  hasCommunities: true,
};

const KINDS = ['person', 'doc', 'task'] as const;
const RELS = ['LINKS', 'MENTIONS', 'OWNS'] as const;
const NODE_COUNT = 200;
const COMMUNITY_COUNT = 6;
const AGGREGATED_REL = 'AGGREGATED';

interface Node {
  id: string;
  kind: string;
  label: string;
  community: number;
}
interface Edge {
  id: string;
  src: string;
  rel: string;
  dst: string;
}
interface Snapshot {
  version: number;
  nodes: readonly Node[];
  edges: readonly Edge[];
}

const pad = (i: number): string => String(i).padStart(3, '0');
const communityId = (k: number): string => `community:c${k}`;
const communityIndex = (id: string): number | undefined => {
  const m = /^community:c(\d+)$/.exec(id);
  return m === null ? undefined : Number(m[1]);
};

function generate(): Snapshot {
  const nodes: Node[] = [];
  for (let i = 0; i < NODE_COUNT; i += 1) {
    const kind = KINDS[i % 3] as string;
    nodes.push({
      id: `n${pad(i)}`,
      kind,
      label: i === 42 ? 'Quokka field notes 042' : `${kind} record ${pad(i)}`,
      community: Math.floor((i * COMMUNITY_COUNT) / NODE_COUNT),
    });
  }
  // Deterministic LCG (glibc constants, modulus 2^31). Math.imul keeps the multiply exact in 32 bits: a plain
  // `state * 1103515245` reaches ~2^61, past 2^53, and would round, making the sequence depend on float behaviour.
  let state = 12345;
  const next = (n: number): number => {
    state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff;
    return state % n;
  };
  const seen = new Set<string>();
  const raw: Array<{ src: string; rel: string; dst: string }> = [];
  const add = (a: number, b: number, relIdx: number): void => {
    if (a === b) return;
    const src = `n${pad(a)}`;
    const dst = `n${pad(b)}`;
    const rel = RELS[relIdx % 3] as string;
    const key = `${src}|${rel}|${dst}`;
    if (seen.has(key)) return;
    seen.add(key);
    raw.push({ src, rel, dst });
  };
  // Hub: n000 -> every 3rd node, plus every 7th node -> n000.
  for (let k = 1; k < NODE_COUNT; k += 1) {
    if (k % 3 === 0) add(0, k, 0);
    if (k % 7 === 0) add(k, 0, 1);
  }
  for (let i = 1; i < NODE_COUNT; i += 1) {
    const block = Math.floor((i * COMMUNITY_COUNT) / NODE_COUNT);
    const lo = Math.ceil((block * NODE_COUNT) / COMMUNITY_COUNT);
    const hi = Math.ceil(((block + 1) * NODE_COUNT) / COMMUNITY_COUNT);
    add(i, lo + next(hi - lo), i); // intra-community
    add(i, next(NODE_COUNT), i + 1); // anywhere (mostly inter-community)
    if (i % 5 === 0) add(i, next(NODE_COUNT), i + 2);
  }
  raw.sort((x, y) => (x.src < y.src ? -1 : x.src > y.src ? 1 : x.rel < y.rel ? -1 : x.rel > y.rel ? 1 : x.dst < y.dst ? -1 : x.dst > y.dst ? 1 : 0));
  const edges = raw.map((e, i): Edge => ({ id: `e${String(i).padStart(4, '0')}`, ...e }));
  return { version: 1, nodes: Object.freeze(nodes), edges: Object.freeze(edges) };
}

export interface InMemorySourceOptions {
  id?: string;
  label?: string;
  /** Injected clock (ms). Default `Date.now`. There are no timers: idleness is computed when `info()` is asked. */
  now?: () => number;
  idleReleaseMs?: number;
  /** false => no community meta-nodes (exercises the no-community fallbacks and E_UNSUPPORTED). Default true. */
  communities?: boolean;
}

export class InMemoryGraphSource implements GraphSource {
  readonly id: string;
  readonly flavor = 'in-memory';
  private snapshot: Snapshot = generate();
  private readonly label: string;
  private readonly now: () => number;
  private readonly idleReleaseMs: number;
  private readonly withCommunities: boolean;
  private lastQueryAt: number | null = null;
  private degreeCache: { snapshot: Snapshot; byId: Map<string, number>; max: number } | undefined;
  private queries = 0;

  constructor(options: InMemorySourceOptions = {}) {
    this.id = options.id ?? 'reference';
    this.label = options.label ?? 'In-memory reference';
    this.now = options.now ?? Date.now;
    this.idleReleaseMs = options.idleReleaseMs ?? 30_000;
    this.withCommunities = options.communities ?? true;
  }

  // ---- test affordances (deliberately not on the GraphSource interface) ----
  /** Number of queries started (aborted-before-start calls are not counted). */
  queryCount(): number {
    return this.queries;
  }
  /** Replaces the snapshot with one extra node and edge, as if another process had written to the store. */
  mutateFixture(): void {
    const s = this.snapshot;
    const extra: Node = { id: `n${pad(s.nodes.length)}`, kind: 'doc', label: 'doc record added', community: 0 };
    const edge: Edge = { id: `e${String(s.edges.length).padStart(4, '0')}`, src: extra.id, rel: 'LINKS', dst: 'n001' };
    this.snapshot = { version: s.version + 1, nodes: Object.freeze([...s.nodes, extra]), edges: Object.freeze([...s.edges, edge]) };
  }
  version(): number {
    return this.snapshot.version;
  }

  // ---- GraphSource ----
  async info(signal: AbortSignal): Promise<SourceInfo> {
    this.checkAbort(signal); // info never opens the store: no query is counted, lastQueryAt is untouched
    const ready = this.isReady();
    return {
      id: this.id,
      label: this.label,
      flavor: this.flavor,
      readOnly: true,
      health: ready ? { state: 'ready' } : { state: 'idle' },
      watermark: ready ? this.watermarkValue() : null,
      capabilities: { search: true, communities: this.withCommunities, temporal: false },
    };
  }

  schema(signal: AbortSignal): Promise<GraphSchema> {
    return this.query(signal, () => {
      const s = this.snapshot;
      const byKind = new Map<string, number>();
      for (const n of s.nodes) byKind.set(n.kind, (byKind.get(n.kind) ?? 0) + 1);
      const byRel = new Map<string, number>();
      for (const e of s.edges) byRel.set(e.rel, (byRel.get(e.rel) ?? 0) + 1);
      const kinds: KindInfo[] = [...byKind.entries()]
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([kind, count]) => ({ kind, count, propertyKeys: [], style: { colorKey: KINDS.indexOf(kind as (typeof KINDS)[number]) % 12 } }));
      const rels: RelInfo[] = [...byRel.entries()]
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([rel, count]) => ({ rel, count, directed: true as const, style: { colorKey: RELS.indexOf(rel as (typeof RELS)[number]) % 12 } }));
      return { sourceId: this.id, nodeCount: s.nodes.length, edgeCount: s.edges.length, kinds, rels, generatedAt: new Date(this.now()).toISOString() };
    });
  }

  overview(q: { kinds?: readonly string[]; limit: number; cursor?: Cursor; signal: AbortSignal }): Promise<GraphWindow> {
    return this.query(q.signal, () => {
      const limit = this.pageLimit(q.limit, HARD_MAX_PAGE);
      if (this.withCommunities) {
        const metas = this.metaNodes().sort(byMemberCountThenId);
        const offset = this.readCursor(q.cursor, 'overview');
        const slice = metas.slice(offset, offset + limit);
        const ids = new Set(slice.map((n) => n.id));
        const edges = this.aggregatedEdges().filter((e) => ids.has(e.source) && ids.has(e.target));
        const hasNext = offset + limit < metas.length;
        return this.window(slice, edges, [], hasNext, hasNext ? this.cursor('overview', offset + limit) : undefined);
      }
      const kinds = q.kinds === undefined ? undefined : new Set(q.kinds);
      const ranked = this.snapshot.nodes
        .filter((n) => kinds === undefined || kinds.has(n.kind))
        .map((n) => this.wire(n))
        .sort(rankWire);
      const offset = this.readCursor(q.cursor, 'overview');
      const slice = ranked.slice(offset, offset + limit);
      const ids = new Set(slice.map((n) => n.id));
      const edges = this.snapshot.edges.filter((e) => ids.has(e.src) && ids.has(e.dst)).map(wireEdge);
      const hasNext = offset + limit < ranked.length;
      return this.window(slice, edges, [], hasNext, hasNext ? this.cursor('overview', offset + limit) : undefined);
    });
  }

  node(id: NodeId, signal: AbortSignal): Promise<NodeDetail> {
    return this.query(signal, () => {
      const c = communityIndex(id);
      if (c !== undefined && this.withCommunities && c < COMMUNITY_COUNT) {
        const meta = this.metaNode(c);
        return { node: meta, props: { kind: 'community' }, degree: { in: 0, out: 0, byRel: {} } };
      }
      const n = this.snapshot.nodes.find((x) => x.id === id);
      if (n === undefined) throw createGraphSourceError('E_NOT_FOUND', `unknown node '${id}'`);
      const byRel: Record<string, { in: number; out: number }> = {};
      let inn = 0;
      let out = 0;
      for (const e of this.snapshot.edges) {
        if (e.src === id) {
          out += 1;
          (byRel[e.rel] ??= { in: 0, out: 0 }).out += 1;
        }
        if (e.dst === id) {
          inn += 1;
          (byRel[e.rel] ??= { in: 0, out: 0 }).in += 1;
        }
      }
      const detail: NodeDetail = {
        node: this.wire(n),
        content: `Body of ${n.label}`,
        props: { kind: n.kind, label: n.label },
        degree: { in: inn, out, byRel },
      };
      if (this.withCommunities) detail.related = [{ label: 'Community', nodeId: communityId(n.community) }];
      return detail;
    });
  }

  neighbourhood(id: NodeId, q: NeighbourhoodQuery): Promise<GraphWindow> {
    return this.query(q.signal, () => {
      if (![1, 2, 3].includes(q.depth)) throw createGraphSourceError('E_BAD_REQUEST', `depth must be 1, 2 or 3 (got ${String(q.depth)})`);
      if (!['in', 'out', 'both'].includes(q.direction)) throw createGraphSourceError('E_BAD_REQUEST', `bad direction '${String(q.direction)}'`);
      if (!Number.isInteger(q.maxNodes) || q.maxNodes < 1) throw createGraphSourceError('E_BAD_REQUEST', 'maxNodes must be an integer >= 1');
      if (!Number.isInteger(q.maxPerNode) || q.maxPerNode < 1) throw createGraphSourceError('E_BAD_REQUEST', 'maxPerNode must be an integer >= 1');
      const seed = this.snapshot.nodes.find((n) => n.id === id);
      if (seed === undefined) throw createGraphSourceError('E_NOT_FOUND', `unknown node '${id}'`);
      const applied = Math.min(q.maxNodes, HARD_MAX_NODES);
      const rels = q.rels === undefined ? undefined : new Set(q.rels);
      const kinds = q.kinds === undefined ? undefined : new Set(q.kinds);
      const cursorKind = `nbr:${id}:${q.direction}`;
      const seedOffset = q.cursor === undefined ? 0 : this.readCursor(q.cursor, cursorKind);
      const depth = q.cursor === undefined ? q.depth : 1; // a cursor pages the seed's own neighbours only

      const rankOf = new Map<string, WireNode>(this.snapshot.nodes.map((n) => [n.id, this.wire(n)]));
      const neighbours = (anchor: string): string[] => {
        const set = new Set<string>();
        for (const e of this.snapshot.edges) {
          if (rels !== undefined && !rels.has(e.rel)) continue;
          if ((q.direction === 'out' || q.direction === 'both') && e.src === anchor && e.dst !== anchor) set.add(e.dst);
          if ((q.direction === 'in' || q.direction === 'both') && e.dst === anchor && e.src !== anchor) set.add(e.src);
        }
        return [...set]
          .filter((nid) => kinds === undefined || kinds.has(rankOf.get(nid)?.kind ?? ''))
          .sort((a, b) => rankWire(rankOf.get(a) as WireNode, rankOf.get(b) as WireNode));
      };

      const inWindow = new Set<string>([id]);
      let remaining = applied - 1;
      let frontier = [id];
      const expanded: string[] = [];
      let seedNextOffset: number | undefined;
      for (let level = 1; level <= depth; level += 1) {
        const nextFrontier: string[] = [];
        for (const anchor of frontier) {
          expanded.push(anchor);
          const list = neighbours(anchor);
          const start = anchor === id ? seedOffset : 0;
          let examined = start;
          let added = 0;
          for (const nb of list.slice(start)) {
            if (!inWindow.has(nb)) {
              if (added >= q.maxPerNode || remaining <= 0) break;
              inWindow.add(nb);
              nextFrontier.push(nb);
              added += 1;
              remaining -= 1;
            }
            examined += 1;
          }
          if (anchor === id) seedNextOffset = examined < list.length ? examined : undefined;
        }
        frontier = nextFrontier;
        if (frontier.length === 0) break;
      }

      const nodes = [seed, ...[...inWindow].filter((n) => n !== id).map((n) => this.snapshot.nodes.find((x) => x.id === n) as Node)]
        .map((n) => rankOf.get(n.id) as WireNode)
        .sort((a, b) => (a.id === id ? -1 : b.id === id ? 1 : rankWire(a, b)));
      const edges = this.snapshot.edges
        .filter((e) => inWindow.has(e.src) && inWindow.has(e.dst) && (rels === undefined || rels.has(e.rel)))
        .map(wireEdge);
      const stubs: FrontierStub[] = [];
      for (const anchor of expanded) {
        const hidden = neighbours(anchor).filter((nb) => !inWindow.has(nb));
        if (hidden.length === 0) continue;
        const byRel: Record<string, number> = {};
        for (const nb of hidden) {
          const relsHere = new Set<string>();
          for (const e of this.snapshot.edges) {
            if (rels !== undefined && !rels.has(e.rel)) continue;
            const fwd = (q.direction !== 'in') && e.src === anchor && e.dst === nb;
            const back = (q.direction !== 'out') && e.dst === anchor && e.src === nb;
            if (fwd || back) relsHere.add(e.rel);
          }
          for (const r of relsHere) byRel[r] = (byRel[r] ?? 0) + 1;
        }
        const stub: FrontierStub = { anchor, hiddenCount: hidden.length, direction: q.direction, byRel };
        if (anchor === id && seedNextOffset !== undefined) stub.next = this.cursor(cursorKind, seedNextOffset);
        stubs.push(stub);
      }
      const w = this.window(nodes, edges, stubs, stubs.length > 0, undefined);
      if (q.maxNodes > HARD_MAX_NODES) w.clamped = { requestedMaxNodes: q.maxNodes, appliedMaxNodes: applied };
      return w;
    });
  }

  communityMembers(id: NodeId, q: { limit: number; cursor?: Cursor; signal: AbortSignal }): Promise<GraphWindow> {
    return this.query(q.signal, () => {
      if (!this.withCommunities) throw createGraphSourceError('E_UNSUPPORTED', 'this source has no communities');
      const c = communityIndex(id);
      if (c === undefined || c >= COMMUNITY_COUNT) throw createGraphSourceError('E_NOT_FOUND', `unknown community '${id}'`);
      const limit = this.pageLimit(q.limit, HARD_MAX_PAGE);
      const kind = `members:${id}`;
      const all = this.snapshot.nodes.filter((n) => n.community === c);
      const offset = this.readCursor(q.cursor, kind);
      const slice = all.slice(offset, offset + limit);
      const ids = new Set(slice.map((n) => n.id));
      const nodes = slice.map((n) => this.wire(n));
      const edges = this.snapshot.edges.filter((e) => ids.has(e.src) && ids.has(e.dst)).map(wireEdge);
      // External edges: per (returned member, other community) the number of underlying edges, either direction.
      const nodeCommunity = new Map(this.snapshot.nodes.map((n) => [n.id, n.community]));
      const counts = new Map<string, number>();
      for (const e of this.snapshot.edges) {
        for (const [m, other] of [[e.src, e.dst], [e.dst, e.src]] as const) {
          if (!ids.has(m)) continue;
          const oc = nodeCommunity.get(other);
          if (oc === undefined || oc === c) continue;
          const key = `${m}>${communityId(oc)}`;
          counts.set(key, (counts.get(key) ?? 0) + 1);
        }
      }
      const external: WireEdge[] = [...counts.entries()]
        .map(([key, weight]): WireEdge => {
          const [source, target] = key.split('>') as [string, string];
          return { id: `ext:${source}>${target}`, source, target, rel: AGGREGATED_REL, weight, aggregated: true };
        })
        .sort((a, b) => (b.weight ?? 0) - (a.weight ?? 0) || cmp(a.target, b.target) || cmp(a.source, b.source));
      const externalTruncated = external.length > MAX_EXTERNAL_EDGES;
      const hasNext = offset + limit < all.length;
      const w = this.window(nodes, edges, [], hasNext || externalTruncated, hasNext ? this.cursor(kind, offset + limit) : undefined);
      w.externalEdges = external.slice(0, MAX_EXTERNAL_EDGES);
      return w;
    });
  }

  edgesBetween(q: { fromIds: readonly NodeId[]; toIds: readonly NodeId[]; rels?: readonly string[]; signal: AbortSignal }): Promise<EdgeSet> {
    return this.query(q.signal, () => {
      if (q.fromIds.length > MAX_IDS_PER_EDGE_QUERY || q.toIds.length > MAX_IDS_PER_EDGE_QUERY) {
        throw createGraphSourceError('E_BAD_REQUEST', `at most ${MAX_IDS_PER_EDGE_QUERY} ids per side`);
      }
      const from = new Set(q.fromIds);
      const to = new Set(q.toIds);
      const rels = q.rels === undefined ? undefined : new Set(q.rels);
      const found = this.snapshot.edges.filter(
        (e) => (rels === undefined || rels.has(e.rel)) && ((from.has(e.src) && to.has(e.dst)) || (to.has(e.src) && from.has(e.dst))),
      );
      return { edges: found.slice(0, HARD_MAX_PAGE).map(wireEdge), truncated: found.length > HARD_MAX_PAGE };
    });
  }

  listNodes(q: { kind?: string; limit: number; cursor?: Cursor; signal: AbortSignal }): Promise<NodePage> {
    return this.query(q.signal, () => {
      const limit = this.pageLimit(q.limit, HARD_MAX_PAGE);
      const all = this.snapshot.nodes.filter((n) => q.kind === undefined || n.kind === q.kind);
      const offset = this.readCursor(q.cursor, 'list');
      const page: NodePage = { nodes: all.slice(offset, offset + limit).map((n) => this.wire(n)), total: all.length };
      if (offset + limit < all.length) page.next = this.cursor('list', offset + limit);
      return page;
    });
  }

  search(q: { text: string; kinds?: readonly string[]; limit: number; cursor?: Cursor; signal: AbortSignal }): Promise<SearchPage> {
    return this.query(q.signal, () => {
      const text = q.text.trim().toLowerCase();
      if (text.length < 2) throw createGraphSourceError('E_BAD_REQUEST', 'search text must be at least 2 characters');
      const limit = this.pageLimit(q.limit, 50);
      const kinds = q.kinds === undefined ? undefined : new Set(q.kinds);
      const hits = this.snapshot.nodes
        .filter((n) => (kinds === undefined || kinds.has(n.kind)) && n.label.toLowerCase().includes(text))
        .map((n) => ({ node: this.wire(n), score: text.length / n.label.length, snippet: n.label }))
        .sort((a, b) => b.score - a.score || cmp(a.node.id, b.node.id));
      const offset = this.readCursor(q.cursor, `search:${text}`);
      const page: SearchPage = { hits: hits.slice(offset, offset + limit), total: hits.length };
      if (offset + limit < hits.length) page.next = this.cursor(`search:${text}`, offset + limit);
      return page;
    });
  }

  watermark(signal: AbortSignal): Promise<string | null> {
    return this.query(signal, () => this.watermarkValue());
  }

  async close(): Promise<void> {
    this.lastQueryAt = null;
  }

  // ---- internals ----
  private isReady(): boolean {
    return this.lastQueryAt !== null && this.now() - this.lastQueryAt < this.idleReleaseMs;
  }

  private watermarkValue(): string {
    return `v${this.snapshot.version}:${this.snapshot.nodes.length}:${this.snapshot.edges.length}`;
  }

  private checkAbort(signal: AbortSignal): void {
    if (signal.aborted) throw createGraphSourceError('E_SOURCE_TIMEOUT', 'query aborted', { cause: signal.reason });
  }

  /** Counts the query, yields once so a caller can abort mid-flight, and re-checks the signal before computing. */
  private async query<T>(signal: AbortSignal, compute: () => T): Promise<T> {
    this.checkAbort(signal);
    this.queries += 1;
    this.lastQueryAt = this.now();
    await Promise.resolve();
    this.checkAbort(signal);
    return compute();
  }

  private pageLimit(limit: number, max: number): number {
    if (!Number.isInteger(limit) || limit < 1) throw createGraphSourceError('E_BAD_REQUEST', 'limit must be an integer >= 1');
    return Math.min(limit, max);
  }

  private cursor(kind: string, offset: number): Cursor {
    return Buffer.from(JSON.stringify({ v: 1, k: kind, o: offset })).toString('base64url');
  }

  private readCursor(cursor: Cursor | undefined, kind: string): number {
    if (cursor === undefined) return 0;
    let parsed: unknown;
    try {
      parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    } catch (cause) {
      throw createGraphSourceError('E_BAD_REQUEST', 'malformed cursor', { cause });
    }
    const p = parsed as { v?: unknown; k?: unknown; o?: unknown } | null;
    if (p === null || typeof p !== 'object' || p.v !== 1 || p.k !== kind || typeof p.o !== 'number' || !Number.isInteger(p.o) || p.o < 0) {
      throw createGraphSourceError('E_BAD_REQUEST', 'cursor does not belong to this query');
    }
    return p.o;
  }

  private degrees(): { byId: Map<string, number>; max: number } {
    const cached = this.degreeCache;
    if (cached !== undefined && cached.snapshot === this.snapshot) return cached;
    const byId = new Map<string, number>();
    for (const e of this.snapshot.edges) {
      byId.set(e.src, (byId.get(e.src) ?? 0) + 1);
      byId.set(e.dst, (byId.get(e.dst) ?? 0) + 1);
    }
    const fresh = { snapshot: this.snapshot, byId, max: Math.max(1, ...byId.values()) };
    this.degreeCache = fresh;
    return fresh;
  }

  private wire(n: Node): WireNode {
    const { byId, max } = this.degrees();
    const degree = byId.get(n.id) ?? 0;
    const w: WireNode = { id: n.id, kind: n.kind, label: n.label, importance: Math.round((degree / max) * 10_000) / 10_000, degree };
    if (this.withCommunities) w.communityId = communityId(n.community);
    return w;
  }

  private metaNode(c: number): WireNode {
    const members = this.snapshot.nodes.filter((n) => n.community === c);
    const memberKinds: Record<string, number> = {};
    for (const m of members) memberKinds[m.kind] = (memberKinds[m.kind] ?? 0) + 1;
    return {
      id: communityId(c),
      kind: 'community',
      label: `Community ${c}`,
      meta: { memberCount: members.length, memberKinds },
      importance: Math.round((members.length / this.snapshot.nodes.length) * 10_000) / 10_000,
    };
  }

  private metaNodes(): WireNode[] {
    return Array.from({ length: COMMUNITY_COUNT }, (_, c) => this.metaNode(c));
  }

  /** Directed aggregated edges between communities: weight = number of underlying edges from one to the other. */
  private aggregatedEdges(): WireEdge[] {
    const community = new Map(this.snapshot.nodes.map((n) => [n.id, n.community]));
    const counts = new Map<string, number>();
    for (const e of this.snapshot.edges) {
      const a = community.get(e.src);
      const b = community.get(e.dst);
      if (a === undefined || b === undefined || a === b) continue;
      const key = `${a}>${b}`;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return [...counts.entries()]
      .map(([key, weight]): WireEdge => {
        const [a, b] = key.split('>').map(Number) as [number, number];
        return { id: `agg:c${a}>c${b}`, source: communityId(a), target: communityId(b), rel: AGGREGATED_REL, weight, aggregated: true };
      })
      .sort((x, y) => cmp(x.id, y.id));
  }

  private window(nodes: WireNode[], edges: WireEdge[], stubs: FrontierStub[], truncated: boolean, next: Cursor | undefined): GraphWindow {
    const w: GraphWindow = { sourceId: this.id, nodes, edges, stubs, truncated, watermark: this.watermarkValue() };
    if (next !== undefined) w.next = next;
    return w;
  }
}

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const rankWire = (a: WireNode, b: WireNode): number => (b.importance ?? 0) - (a.importance ?? 0) || (b.degree ?? 0) - (a.degree ?? 0) || cmp(a.id, b.id);
const byMemberCountThenId = (a: WireNode, b: WireNode): number => (b.meta?.memberCount ?? 0) - (a.meta?.memberCount ?? 0) || cmp(a.id, b.id);
const wireEdge = (e: Edge): WireEdge => ({ id: e.id, source: e.src, target: e.dst, rel: e.rel });

export function createInMemoryGraphSource(options: InMemorySourceOptions = {}): InMemoryGraphSource {
  return new InMemoryGraphSource(options);
}

/** A fresh isolated reference harness for `runGraphSourceConformance(makeInMemoryHarness)`. */
export async function makeInMemoryHarness(): Promise<ConformanceHarness> {
  const source = createInMemoryGraphSource();
  const version0 = source.version();
  return {
    source,
    fixture: IN_MEMORY_FIXTURE,
    probes: {
      mutate: async () => source.mutateFixture(),
      queryCount: () => source.queryCount(),
      assertNoWrites: () => {
        if (source.version() !== version0) throw createGraphSourceError('E_INTERNAL', 'the reference source observed a write');
      },
    },
    dispose: () => source.close(),
  };
}
