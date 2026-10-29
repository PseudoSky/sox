/**
 * StoreGraphSource: a read-only `GraphSource` over a sox graph-store database (memory, backlog), API-CONTRACT.md B.
 *
 * Reading model (one definition, shared by counts, degrees, windows and stubs; see `graph-reads.ts`):
 *   N = live, current, non-community nodes;  E = live edges with both endpoints in N.
 * Wire ids are `node.uid` (percent-encoded for `% , | &`, AC-G88), never rowids (AC-G70).
 *
 * The store is opened lazily by `StoreSession`, only through the injected `StoreOpener`, and released after
 * `idleReleaseMs`; `info()` never opens it. Nothing here can write: the backend is a closed read-only pick.
 *
 * Known limit (AC-G21): the watermark is `n<max node rowid>.e<max edge rowid>`. It moves on every insert (new nodes,
 * supersede mints, new edges) but NOT on an in-place UPDATE of an existing row (invalidate, touch, re-liven), because
 * no index-backed marker covers those columns. Per-operation reads always see such an update; only the memoized
 * aggregates (counts, community index) lag until the next insert or the next idle release.
 */
import { createGraphSourceError } from '../../contract/errors';
import type { GraphSource, GraphSourceFactory, GraphSourceFactoryConfig, NeighbourhoodQuery } from '../../contract/graph-source';
import { HARD_MAX_PAGE, MAX_IDS_PER_EDGE_QUERY } from '../../contract/wire';
import type {
  Cursor,
  EdgeSet,
  GraphSchema,
  GraphWindow,
  KindInfo,
  NodeDetail,
  NodeId,
  NodePage,
  RelInfo,
  SearchHit,
  SearchPage,
  SourceInfo,
  WireEdge,
  WireNode,
} from '../../contract/wire';
import { clampLimit, clampMaxNodes, compareIds, decodeCursor, encodeCursor, inducedEdges, paginate, rankKey, rankNodes, resolveMaxPerNode } from '../../window';
import type { SortKey } from '../../window';
import { aggregateExternal, allMetaNodes, communityIndex, pageAggregates } from './communities';
import { COMMUNITY_KIND, GraphReads, StoreMemo, degreeIn, notFound } from './graph-reads';
import { nodeContent, nodeProps, toWireEdge, toWireNode, validToOf } from './mapping';
import { growNeighbourhood } from './neighbourhood';
import { StoreSession, defaultTrace } from './session';
import type { OpContext, TraceFn } from './session';
import type { NodeRecord } from './store-types';
import type { StoreEngine, StoreOpener } from './types';
import { createDefaultStoreOpener, isStoreEngine } from './open';
import { decodeWireName, encodeWireName, wireEdgeId } from './wire-names';

export const STORE_FLAVOR = 'graph-store';
const DEFAULT_ENGINE: StoreEngine = 'turso';
const OVERVIEW_POOL = 2000;
const SEARCH_DEFAULT_LIMIT = 50;
const EDGE_REL_MAX = 64;
const KIND_SAMPLE_LIMIT = 20;
const KIND_SAMPLE_KINDS = 64;
const SCAN_SPAN = 50_000;
/** Rowid windows one fallback search call may scan before it hands back a resumable cursor. */
const SCAN_WINDOWS_PER_CALL = 4;

export interface StoreGraphSourceConfig extends GraphSourceFactoryConfig {
  /** Absolute path of the graph-store database file. */
  dbPath: string;
  /** Storage engine of the file; typed config, never read from the environment (ADR-0013). Default `turso`. */
  engine?: StoreEngine;
  /** How the database is opened. Default: the soft-readonly `store-adapter` open. Tests inject sqlite fixtures here. */
  opener?: StoreOpener;
  /** Clock for `schema().generatedAt`. Default `Date.now`. */
  clock?: () => number;
  /** Receives non-fatal diagnostics (idle-release failures). Default: telemetry `log.warn`. */
  trace?: TraceFn;
  /** Rowids one no-FTS search scan window covers (a call scans up to four windows, then returns a resumable cursor). Default 50000. */
  scanSpan?: number;
}

function badConfig(what: string): never {
  throw createGraphSourceError('E_BAD_REQUEST', `invalid graph-store source config: ${what}`);
}

function validate(config: StoreGraphSourceConfig): void {
  if (typeof config.id !== 'string' || config.id.length === 0) badConfig('id must be a non-empty string');
  if (typeof config.dbPath !== 'string' || config.dbPath.length === 0) badConfig(`dbPath must be a non-empty string (source '${config.id}')`);
  if (!Number.isFinite(config.idleReleaseMs) || config.idleReleaseMs < 0) badConfig(`idleReleaseMs must be a finite number >= 0 (source '${config.id}')`);
  if (!Number.isFinite(config.queryTimeoutMs) || config.queryTimeoutMs <= 0) badConfig(`queryTimeoutMs must be a finite number > 0 (source '${config.id}')`);
  if (config.engine !== undefined && !isStoreEngine(config.engine)) badConfig(`engine must be 'turso' or 'sqlite' (source '${config.id}')`);
  if (config.scanSpan !== undefined && !(Number.isInteger(config.scanSpan) && config.scanSpan >= 1)) badConfig(`scanSpan must be an integer >= 1 (source '${config.id}')`);
}

function assertNotAborted(signal: AbortSignal): void {
  if (signal.aborted) throw createGraphSourceError('E_SOURCE_TIMEOUT', 'query aborted', { cause: signal.reason });
}

/** Stable palette slot 0..11 per name (FNV-1a), so adding a kind never recolours the others. */
function colorKey(name: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < name.length; i += 1) {
    hash ^= name.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash % 12;
}

function cursorNumber(cursor: Cursor | undefined, kind: string): number | undefined {
  if (cursor === undefined) return undefined;
  const after = decodeCursor(cursor, kind).after;
  const value = after[0];
  if (after.length !== 1 || typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw createGraphSourceError('E_BAD_REQUEST', 'invalid cursor: malformed position', { hint: 'Restart from the first page (omit the cursor).' });
  }
  return value;
}

function requireDirection(direction: unknown): 'in' | 'out' | 'both' {
  if (direction === 'in' || direction === 'out' || direction === 'both') return direction;
  throw createGraphSourceError('E_BAD_REQUEST', `bad direction '${String(direction)}'`);
}

/** First line of context around the first matching token, for `SearchHit.snippet`. */
function snippetFor(text: string, content: string, summary: string | undefined): string | undefined {
  const source = content.length > 0 ? content : (summary ?? '');
  if (source.length === 0) return undefined;
  const lower = source.toLowerCase();
  const at = text
    .toLowerCase()
    .split(/\s+/)
    .map((t) => lower.indexOf(t))
    .filter((i) => i >= 0)
    .sort((a, b) => a - b)[0];
  const start = Math.max(0, (at ?? 0) - 40);
  const cut = source.slice(start, start + 160).replace(/\s+/g, ' ').trim();
  return cut.length === 0 ? undefined : `${start > 0 ? '…' : ''}${cut}`;
}

class StoreGraphSource implements GraphSource {
  readonly id: string;
  readonly flavor = STORE_FLAVOR;
  private readonly label: string;
  private readonly clock: () => number;
  private memo = new StoreMemo();
  private readonly scanSpan: number;
  private readonly session: StoreSession;
  private knowsCommunities = false;

  constructor(config: StoreGraphSourceConfig) {
    validate(config);
    this.id = config.id;
    this.label = config.label;
    this.clock = config.clock ?? Date.now;
    this.scanSpan = config.scanSpan ?? SCAN_SPAN;
    this.session = new StoreSession({
      sourceId: config.id,
      request: { dbPath: config.dbPath, engine: config.engine ?? DEFAULT_ENGINE, readonly: true, allowFtsInReadonly: true },
      opener: config.opener ?? createDefaultStoreOpener(),
      idleReleaseMs: config.idleReleaseMs,
      queryTimeoutMs: config.queryTimeoutMs,
      trace: config.trace ?? defaultTrace,
      onReleased: () => {
        this.memo = new StoreMemo();
      },
    });
  }

  // ---------- lifecycle ----------

  async info(signal: AbortSignal): Promise<SourceInfo> {
    assertNotAborted(signal); // reads cached state only: info() never opens the store
    return {
      id: this.id,
      label: this.label,
      flavor: this.flavor,
      readOnly: true,
      health: this.session.health(),
      watermark: this.session.isOpen() ? this.memo.watermark : null,
      capabilities: { search: true, communities: this.knowsCommunities, temporal: true },
    };
  }

  async close(): Promise<void> {
    await this.session.close();
  }

  /** Runs `work` on the open store after refreshing the memo against the current watermark. */
  private run<T>(signal: AbortSignal, work: (reads: GraphReads, ctx: OpContext) => Promise<T>): Promise<T> {
    return this.session.run(signal, async (ctx) => {
      const watermark = await new GraphReads(ctx, this.memo).probeWatermark();
      // A new memo per watermark: an operation still running against the old one can only fill the old one.
      if (watermark !== this.memo.watermark) this.memo = new StoreMemo(watermark);
      return work(new GraphReads(ctx, this.memo), ctx);
    });
  }

  async watermark(signal: AbortSignal): Promise<string | null> {
    return this.run(signal, async (reads) => reads.memo.watermark);
  }

  // ---------- schema ----------

  async schema(signal: AbortSignal): Promise<GraphSchema> {
    return this.run(signal, async (reads, ctx) => {
      this.knowsCommunities = (await reads.directory()).size > 0;
      const counts = await reads.kindCounts();
      const rels = await reads.relCounts();
      const kindNames = Object.keys(counts).sort(compareIds);
      const sampled = await this.samplePropertyKeys(reads, ctx, kindNames.slice(0, KIND_SAMPLE_KINDS));
      const kinds: KindInfo[] = kindNames.map((kind) => ({
        kind: encodeWireName(kind),
        count: counts[kind] ?? 0,
        propertyKeys: sampled.get(kind) ?? [],
        style: { colorKey: colorKey(kind), sizeBy: 'importance' },
      }));
      const relInfos: RelInfo[] = rels.map((r) => ({ rel: encodeWireName(r.rel), count: r.count, directed: true as const, style: { colorKey: colorKey(r.rel) } }));
      return {
        sourceId: this.id,
        nodeCount: kinds.reduce((n, k) => n + k.count, 0),
        edgeCount: relInfos.reduce((n, r) => n + r.count, 0),
        kinds,
        rels: relInfos,
        generatedAt: new Date(this.clock()).toISOString(),
      };
    });
  }

  private async samplePropertyKeys(reads: GraphReads, ctx: OpContext, kinds: readonly string[]): Promise<Map<string, string[]>> {
    const cached = reads.memo.propertyKeys;
    if (cached !== undefined) return cached;
    const out = new Map<string, string[]>();
    for (const kind of kinds) {
      const sample = await ctx.step(() => ctx.backend.queryNodes({ kind, liveOnly: true, isSuperseded: false, limit: KIND_SAMPLE_LIMIT }));
      const keys = new Set<string>();
      for (const rec of sample) {
        if (rec.topic !== undefined) keys.add('topic');
        if (rec.tags.length > 0) keys.add('tags');
        if (rec.confidence !== undefined) keys.add('confidence');
        if (rec.namespace !== 'global') keys.add('namespace');
        for (const k of Object.keys(rec.metadata ?? {})) keys.add(k);
      }
      out.set(kind, [...keys].sort(compareIds));
    }
    reads.memo.propertyKeys = out;
    return out;
  }

  // ---------- overview ----------

  async overview(q: { kinds?: readonly string[]; limit: number; cursor?: Cursor; signal: AbortSignal }): Promise<GraphWindow> {
    const limit = clampLimit(q.limit, SEARCH_DEFAULT_LIMIT);
    return this.run(q.signal, async (reads, ctx) => {
      const index = await communityIndex(reads);
      this.knowsCommunities = index.communities.length > 0;
      if (index.communities.length > 0) {
        const page = paginate(allMetaNodes(index), { kind: 'overview', limit, cursor: q.cursor, key: (m) => [0 - (m.meta?.memberCount ?? 0), m.id] });
        const pageIds = new Set(page.items.map((n) => n.id));
        const rows = [...new Set(page.items.flatMap((n) => index.byId.get(n.id)?.memberRows ?? []))];
        const records = rows.length === 0 ? [] : await ctx.step(() => ctx.backend.getEdges({ srcs: rows, dsts: rows }));
        return this.window(reads.memo.watermark, page.items, pageAggregates(index, pageIds, records), [], page.next !== undefined, page.next);
      }
      return this.fallbackOverview(reads, ctx, q.kinds, limit, q.cursor);
    });
  }

  /** No communities: the best-ranked nodes (importance desc, degree desc, id asc) over a bounded importance pool. */
  private async fallbackOverview(reads: GraphReads, ctx: OpContext, kinds: readonly string[] | undefined, limit: number, cursor: Cursor | undefined): Promise<GraphWindow> {
    const raw = await reads.rawKinds(kinds);
    if (raw.length === 0) return this.window(reads.memo.watermark, [], [], [], false, undefined);
    const pool = await ctx.step(() =>
      ctx.backend.queryNodes({ kind: raw, liveOnly: true, isSuperseded: false, orderBy: 'importance', orderDir: 'desc', limit: OVERVIEW_POOL }),
    );
    const incident = await reads.incident(pool.map((r) => r.id));
    const wire = pool.map((rec) => toWireNode(rec, { degree: degreeIn(rec.id, incident.get(rec.id)) }));
    const ranked = rankNodes(wire);
    const page = paginate(ranked, { kind: 'overview', limit, cursor, key: (n) => rankKey(n) });
    const shown = new Map(pool.map((rec) => [encodeWireName(rec.uid), rec]));
    const rowsShown = new Set(page.items.map((n) => shown.get(n.id)?.id).filter((r): r is number => r !== undefined));
    const uidOf = new Map(pool.map((rec) => [rec.id, rec.uid]));
    const edges: WireEdge[] = [];
    for (const row of rowsShown) {
      for (const e of incident.get(row) ?? []) {
        const src = uidOf.get(e.src);
        const dst = uidOf.get(e.dst);
        if (src !== undefined && dst !== undefined && rowsShown.has(e.src) && rowsShown.has(e.dst)) edges.push(toWireEdge(e, src, dst));
      }
    }
    const more = page.next !== undefined || pool.length >= OVERVIEW_POOL;
    return this.window(reads.memo.watermark, page.items, inducedEdges(new Set(page.items.map((n) => n.id)), edges), [], more, page.next);
  }

  private window(watermark: string | null, nodes: WireNode[], edges: WireEdge[], stubs: GraphWindow['stubs'], truncated: boolean, next: Cursor | undefined): GraphWindow {
    const w: GraphWindow = { sourceId: this.id, nodes, edges, stubs, truncated, watermark };
    if (next !== undefined) w.next = next;
    return w;
  }

  // ---------- node ----------

  node(id: NodeId, signal: AbortSignal): Promise<NodeDetail> {
    return this.run(signal, async (reads) => {
      const found = (await reads.resolve([id])).get(id);
      if (found === undefined) return notFound(id);
      if (found.kind === COMMUNITY_KIND) {
        const index = await communityIndex(reads);
        const meta = allMetaNodes(index).find((n) => n.id === id);
        if (meta === undefined) return notFound(id);
        return { node: meta, props: { kind: COMMUNITY_KIND }, degree: { in: 0, out: 0, byRel: {} } };
      }
      if (!found.inN) return notFound(id);
      const rec = (await reads.records([found.rowid])).get(found.rowid);
      if (rec === undefined) return notFound(id);
      const edges = (await reads.incident([found.rowid])).get(found.rowid) ?? [];
      const byRel: Record<string, { in: number; out: number }> = {};
      let inn = 0;
      let out = 0;
      for (const e of edges) {
        const bucket = (byRel[encodeWireName(e.rel)] ??= { in: 0, out: 0 });
        if (e.src === found.rowid) {
          out += 1;
          bucket.out += 1;
        }
        if (e.dst === found.rowid) {
          inn += 1;
          bucket.in += 1;
        }
      }
      const communityId = (await reads.membership([found.rowid])).get(found.rowid)?.[0];
      const detail: NodeDetail = {
        node: toWireNode(rec, { degree: inn + out, communityId }),
        props: nodeProps(rec),
        degree: { in: inn, out, byRel },
      };
      const body = nodeContent(rec);
      if (body.content !== undefined) detail.content = body.content;
      if (body.contentTruncated === true) detail.contentTruncated = true;
      const temporal: NonNullable<NodeDetail['temporal']> = { validFrom: rec.tValid, createdAt: rec.tCreated };
      const validTo = validToOf(rec);
      if (validTo !== undefined) temporal.validTo = validTo;
      detail.temporal = temporal;
      if (communityId !== undefined) detail.related = [{ label: 'Community', nodeId: communityId }];
      return detail;
    });
  }

  // ---------- neighbourhood ----------

  async neighbourhood(id: NodeId, q: NeighbourhoodQuery): Promise<GraphWindow> {
    if (![1, 2, 3].includes(q.depth)) throw createGraphSourceError('E_BAD_REQUEST', `depth must be 1, 2 or 3 (got ${String(q.depth)})`);
    const direction = requireDirection(q.direction);
    clampMaxNodes(q.maxNodes);
    resolveMaxPerNode(q.maxPerNode);
    return this.run(q.signal, async (reads) => {
      const seed = (await reads.resolve([id])).get(id);
      if (seed === undefined || !seed.inN) return notFound(id);
      const rels = q.rels === undefined ? undefined : new Set(q.rels.map(decodeWireName));
      const kinds = q.kinds === undefined ? undefined : new Set(q.kinds.map(decodeWireName));
      const scope = (names: readonly string[] | undefined): string => (names === undefined ? '*' : [...names].map((n) => encodeWireName(decodeWireName(n))).sort(compareIds).join(','));
      const cursorKind = `nbr:${id}:${direction}:${scope(q.rels)}:${scope(q.kinds)}`;
      let after: SortKey | undefined;
      if (q.cursor !== undefined) {
        after = decodeCursor(q.cursor, cursorKind).after;
        if (after.length !== 3) throw createGraphSourceError('E_BAD_REQUEST', 'invalid cursor: malformed position', { hint: 'Restart from the first page (omit the cursor).' });
      }
      const grown = await growNeighbourhood(reads, {
        seedRow: seed.rowid,
        seedWire: id,
        depth: q.depth,
        direction,
        rels,
        kinds,
        maxNodes: q.maxNodes,
        maxPerNode: q.maxPerNode,
        after,
        mintCursor: (position) => encodeCursor({ kind: cursorKind, after: position }),
      });
      const rows = grown.window.nodes.map((n) => grown.rowOf.get(n.id)).filter((r): r is number => r !== undefined);
      const records = await reads.records(rows);
      const communities = await reads.membership(rows);
      const incident = await reads.incident(rows);
      const nodes = rows.flatMap((row) => {
        const rec = records.get(row);
        return rec === undefined ? [] : [toWireNode(rec, { degree: degreeIn(row, incident.get(row)), communityId: communities.get(row)?.[0] })];
      });
      const w = this.window(reads.memo.watermark, nodes, grown.window.edges, grown.window.stubs, grown.window.truncated, undefined);
      if (grown.window.clamped !== undefined) w.clamped = grown.window.clamped;
      return w;
    });
  }

  // ---------- communities ----------

  async communityMembers(id: NodeId, q: { limit: number; cursor?: Cursor; signal: AbortSignal }): Promise<GraphWindow> {
    const limit = clampLimit(q.limit, SEARCH_DEFAULT_LIMIT);
    return this.run(q.signal, async (reads) => {
      const index = await communityIndex(reads);
      this.knowsCommunities = index.communities.length > 0;
      if (index.communities.length === 0) throw createGraphSourceError('E_UNSUPPORTED', 'this source has no communities');
      const community = index.byId.get(id);
      if (community === undefined) {
        const known = (await reads.resolve([id])).get(id);
        if (known === undefined) return notFound(id);
        throw createGraphSourceError('E_BAD_REQUEST', `'${id}' is not a community`, { hint: 'Pass the id of a community meta-node from overview().' });
      }
      const kind = `members:${id}`;
      const after = cursorNumber(q.cursor, kind) ?? -1;
      const remaining = community.memberRows.filter((r) => r > after);
      const pageRows = remaining.slice(0, limit);
      const last = pageRows[pageRows.length - 1];
      const next = remaining.length > limit && last !== undefined ? encodeCursor({ kind, after: [last] }) : undefined;
      const records = await reads.records(pageRows);
      const communities = await reads.membership(pageRows);
      const incident = await reads.incident(pageRows);
      const nodes = pageRows.flatMap((row) => {
        const rec = records.get(row);
        return rec === undefined ? [] : [toWireNode(rec, { degree: degreeIn(row, incident.get(row)), communityId: communities.get(row)?.[0] })];
      });
      const inPage = new Set(pageRows);
      const edges: WireEdge[] = [];
      for (const row of pageRows) {
        for (const e of incident.get(row) ?? []) {
          const src = records.get(e.src)?.uid;
          const dst = records.get(e.dst)?.uid;
          if (inPage.has(e.src) && inPage.has(e.dst) && src !== undefined && dst !== undefined) edges.push(toWireEdge(e, src, dst));
        }
      }
      const external = aggregateExternal(index, id, pageRows, incident, (row) => records.get(row)?.uid);
      const w = this.window(reads.memo.watermark, nodes, inducedEdges(new Set(nodes.map((n) => n.id)), edges), [], next !== undefined || external.truncated, next);
      w.externalEdges = external.edges;
      return w;
    });
  }

  // ---------- edges ----------

  async edgesBetween(q: { fromIds: readonly NodeId[]; toIds: readonly NodeId[]; rels?: readonly string[]; signal: AbortSignal }): Promise<EdgeSet> {
    if (q.fromIds.length > MAX_IDS_PER_EDGE_QUERY || q.toIds.length > MAX_IDS_PER_EDGE_QUERY) {
      throw createGraphSourceError('E_BAD_REQUEST', `at most ${MAX_IDS_PER_EDGE_QUERY} ids per side`);
    }
    const rels = q.rels === undefined ? undefined : [...new Set(q.rels.map(decodeWireName))];
    if (rels !== undefined && rels.length > EDGE_REL_MAX) throw createGraphSourceError('E_BAD_REQUEST', `at most ${EDGE_REL_MAX} rels per request`);
    assertNotAborted(q.signal);
    if (q.fromIds.length === 0 || q.toIds.length === 0 || rels?.length === 0) return { edges: [], truncated: false };
    return this.run(q.signal, async (reads, ctx) => {
      const resolved = await reads.resolve([...q.fromIds, ...q.toIds]);
      const rowsOf = (ids: readonly NodeId[]): number[] => [...new Set(ids.flatMap((id) => (resolved.get(id)?.inN === true ? [resolved.get(id)?.rowid ?? -1] : [])))].filter((r) => r >= 0);
      const from = rowsOf(q.fromIds);
      const to = rowsOf(q.toIds);
      if (from.length === 0 || to.length === 0) return { edges: [], truncated: false };
      const forward = await ctx.step(() => ctx.backend.getEdges(rels === undefined ? { srcs: from, dsts: to } : { srcs: from, dsts: to, rels }));
      const backward = await ctx.step(() => ctx.backend.getEdges(rels === undefined ? { srcs: to, dsts: from } : { srcs: to, dsts: from, rels }));
      const uidOf = new Map([...resolved.values()].map((r) => [r.rowid, r.uid]));
      const unique = new Map<string, WireEdge>();
      for (const e of [...forward, ...backward]) {
        const src = uidOf.get(e.src);
        const dst = uidOf.get(e.dst);
        if (src === undefined || dst === undefined) continue;
        unique.set(wireEdgeId(src, e.rel, dst), toWireEdge(e, src, dst));
      }
      const all = [...unique.values()].sort((a, b) => compareIds(a.id, b.id));
      return { edges: all.slice(0, HARD_MAX_PAGE), truncated: all.length > HARD_MAX_PAGE };
    });
  }

  // ---------- listing and search ----------

  async listNodes(q: { kind?: string; limit: number; cursor?: Cursor; signal: AbortSignal }): Promise<NodePage> {
    const limit = clampLimit(q.limit, SEARCH_DEFAULT_LIMIT);
    return this.run(q.signal, async (reads, ctx) => {
      const wanted = q.kind === undefined ? undefined : decodeWireName(q.kind);
      const known = await reads.kindCounts();
      const raw = wanted === undefined ? Object.keys(known) : wanted in known ? [wanted] : [];
      const total = wanted === undefined ? Object.values(known).reduce((n, c) => n + c, 0) : (known[wanted] ?? 0);
      const kind = `list:${q.kind === undefined ? '' : encodeWireName(decodeWireName(q.kind))}`;
      const after = cursorNumber(q.cursor, kind);
      if (raw.length === 0) return { nodes: [], total };
      const recs = await ctx.step(() => ctx.backend.queryNodes({ kind: raw, liveOnly: true, isSuperseded: false, after: after ?? 0, limit: limit + 1 }));
      const pageRecs = recs.slice(0, limit);
      const communities = await reads.membership(pageRecs.map((r) => r.id));
      const nodes = pageRecs.map((rec) => toWireNode(rec, { communityId: communities.get(rec.id)?.[0] }));
      const page: NodePage = { nodes, total };
      const last = pageRecs[pageRecs.length - 1];
      if (recs.length > limit && last !== undefined) page.next = encodeCursor({ kind, after: [last.id] });
      return page;
    });
  }

  async search(q: { text: string; kinds?: readonly string[]; limit: number; cursor?: Cursor; signal: AbortSignal }): Promise<SearchPage> {
    const text = q.text.trim();
    if (text.length < 2) throw createGraphSourceError('E_BAD_REQUEST', 'search text must be at least 2 characters');
    const limit = clampLimit(q.limit, SEARCH_DEFAULT_LIMIT);
    return this.run(q.signal, async (reads, ctx) => {
      const raw = await reads.rawKinds(q.kinds);
      if (raw.length === 0) return { hits: [] };
      const kind = `search:${text.toLowerCase()}`;
      const position = cursorNumber(q.cursor, kind) ?? 0;
      const fts = ctx.backend.capabilities.fullTextSearch;
      // FTS pages by match offset; the fallback pages by rowid, so every rowid is reachable however large the table.
      const scanned = fts ? undefined : await this.scanHits(reads, ctx, text, raw, limit + 1, position, reads.memo.watermark);
      const scored = scanned?.hits ?? (await this.ftsHits(ctx, text, raw, limit + 1, position));
      const pageHits = scored.slice(0, limit);
      const communities = await reads.membership(pageHits.map((h) => h.rec.id));
      const hits: SearchHit[] = pageHits.map((h) => {
        const hit: SearchHit = { node: toWireNode(h.rec, { communityId: communities.get(h.rec.id)?.[0] }), score: Math.round(h.score * 1e6) / 1e6 };
        const snippet = snippetFor(text, h.rec.content, h.rec.summary);
        if (snippet !== undefined) hit.snippet = snippet;
        return hit;
      });
      const page: SearchPage = { hits };
      const lastShown = pageHits[pageHits.length - 1];
      if (scored.length > limit) page.next = encodeCursor({ kind, after: [scanned === undefined ? position + limit : (lastShown?.rec.id ?? position)] });
      else if (scanned?.resume !== undefined) page.next = encodeCursor({ kind, after: [scanned.resume] });
      return page;
    });
  }

  private async ftsHits(ctx: OpContext, text: string, kinds: string[], take: number, offset: number): Promise<Array<{ rec: NodeRecord; score: number }>> {
    let rows;
    try {
      rows = await ctx.step(() => ctx.backend.searchNodes(text, { limit: take, offset, filter: { kind: kinds, liveOnly: true, isSuperseded: false } }));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (/fts5?:? syntax|malformed match|unterminated|syntax error/i.test(message)) {
        throw createGraphSourceError('E_BAD_REQUEST', `search text is not a valid query: ${message}`, { cause: error });
      }
      return Promise.reject(error);
    }
    return rows
      .map((r) => ({ rec: r, score: r.score }))
      .sort((a, b) => b.score - a.score || compareIds(a.rec.uid, b.rec.uid));
  }

  /**
   * Without FTS: a LIKE scan in rowid order, `scanSpan` rowids per statement (no index can serve a substring match, so
   * each statement is bounded) and at most `SCAN_WINDOWS_PER_CALL` statements per call. `resume` is the rowid the scan
   * stopped at when rowids remain unscanned and the page is not full, so a caller can always continue to the end.
   */
  private async scanHits(
    reads: GraphReads,
    ctx: OpContext,
    text: string,
    kinds: string[],
    take: number,
    after: number,
    watermark: string | null,
  ): Promise<{ hits: Array<{ rec: NodeRecord; score: number }>; resume?: number }> {
    const maxRow = Number(/^n(\d+)/.exec(watermark ?? '')?.[1] ?? 0);
    const like = `%${text.toLowerCase().replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    const hits: Array<{ rec: NodeRecord; score: number }> = [];
    let low = after;
    for (let window = 0; window < SCAN_WINDOWS_PER_CALL && low < maxRow && hits.length < take; window += 1) {
      const high = Math.min(maxRow, low + this.scanSpan);
      const from = low;
      const rows = await ctx.step(() =>
        ctx.reader.all<{ rowid: number }>(
          `SELECT rowid FROM node
            WHERE rowid > ? AND rowid <= ? AND t_invalid IS NULL AND COALESCE(is_superseded, 0) = 0 AND kind IN (${kinds.map(() => '?').join(',')})
              AND (LOWER(COALESCE(name, '')) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(summary, '')) LIKE ? ESCAPE '\\' OR LOWER(content) LIKE ? ESCAPE '\\')
            ORDER BY rowid LIMIT ? OFFSET ?`,
          [from, high, ...kinds, like, like, like, take - hits.length, 0],
        ),
      );
      const recs = await reads.records(rows.map((r) => r.rowid));
      for (const r of rows) {
        const rec = recs.get(r.rowid);
        if (rec !== undefined) hits.push({ rec, score: 1 });
      }
      low = high;
    }
    return low < maxRow && hits.length < take ? { hits, resume: low } : { hits };
  }
}

export const createStoreGraphSource: GraphSourceFactory<StoreGraphSourceConfig> = (config): GraphSource => new StoreGraphSource(config);
