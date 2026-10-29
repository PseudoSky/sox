/**
 * GitNexusGraphSource: the read-only `GraphSource` over `gitnexus cypher` (API-CONTRACT.md B; ITEMS.md G-3).
 *
 * The code graph's model, stated once:
 *  - node set N: every node except `Community`; edge set E: every `CodeRelation` row except `MEMBER_OF`, collapsed on
 *    (source, type, target), self-loops excluded; communities are meta-nodes and `MEMBER_OF` is membership, not an edge;
 *  - every id/kind/rel leaves the adapter wire-safe (`ids.ts`) and every id entering it is validated before a query exists;
 *  - one `gitnexus cypher` call costs ~0.7 s, so each operation issues a small fixed number of batched queries.
 */
import { createGraphSourceError } from '../../contract/errors';
import type { GraphSource, GraphSourceFactoryConfig, NeighbourhoodQuery } from '../../contract/graph-source';
import {
  HARD_MAX_PAGE,
  MAX_EXTERNAL_EDGES,
  MAX_IDS_PER_EDGE_QUERY,
} from '../../contract/wire';
import type {
  Cursor,
  EdgeSet,
  GraphSchema,
  GraphWindow,
  KindInfo,
  NodeDetail,
  NodeId,
  NodePage,
  PropValue,
  RelInfo,
  SearchHit,
  SearchPage,
  SourceInfo,
  WireEdge,
  WireNode,
} from '../../contract/wire';
import {
  COMMUNITY_KIND,
  aggregateExternalEdges,
  clampLimit,
  clampMaxNodes,
  communityMetaNodes,
  compareIds,
  decodeCursor,
  encodeCursor,
  inducedEdges,
  paginate,
  resolveMaxPerNode,
} from '../../window';
import type { CommunityInput } from '../../window';
import { ABORT_CODE, ABORT_MESSAGE } from './abort';
import { GitNexusBackend } from './backend';
import type { QueryObserver } from './backend';
import { cursorAfterCountId, cursorAfterId, encodeWire, toIdentifier, toRawId, toSearchNeedle } from './ids';
import {
  CONTENT_MAX_BYTES,
  EDGE_ROW_CAP,
  clipUtf8,
  colorKeyOf,
  edgeFrom,
  kindStyle,
  nodeFromRow,
  toPropValue,
  wireId,
} from './model';
import { readNeighbourhood } from './neighbourhood';
import { isRow, num, str, optStr } from './parse';
import type { Row } from './parse';
import { Q, COMMUNITY_TABLE } from './queries';
import { defaultRegistryPath, lookupRegistry, readUtf8, watermarkOf } from './registry';
import type { ReadText } from './registry';
import { CypherRunner } from './runner';

export interface GitNexusGraphSourceConfig extends GraphSourceFactoryConfig {
  /** GitNexus repo name, or the absolute path of the checkout when the name is registered more than once (`-r <repo>`). */
  repo: string;
  /** GitNexus executable (default `gitnexus`, resolved through PATH). */
  command?: string;
  /** Registry file (default `~/.gitnexus/registry.json`). */
  registryPath?: string;
  /** Most concurrent `gitnexus` children (default 3). */
  maxConcurrent?: number;
  /** Injected clock for idle accounting (default `Date.now`). */
  now?: () => number;
  /** Injected registry reader (default `fs.readFile`). */
  readText?: ReadText;
}

const DEFAULT_MAX_CONCURRENT = 3;
const MAX_OUTPUT_BYTES = 32 * 1024 * 1024;
const REPO_NAME = /^(?:\/[A-Za-z0-9._@+/ -]{1,500}|[A-Za-z0-9._][A-Za-z0-9._@/-]{0,127})$/;
const NODE_PROPERTY_KEYS = ['name', 'filePath', 'startLine', 'endLine'];
const SCORE: Record<number, number> = { 3: 1, 2: 0.75, 1: 0.5 };
const MAX_SCORE = 3;

/** Member-kind counts keyed by wire-safe kind, in a stable order. */
function wireKindCounts(kinds: ReadonlyMap<string, number>): Record<string, number> {
  const entries: Array<[string, number]> = [...kinds].map(([k, n]) => [encodeWire(k), n]);
  entries.sort(([a], [b]) => compareIds(a, b));
  return Object.fromEntries(entries);
}

function requireInteger(name: string, value: unknown, min: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min) {
    throw createGraphSourceError('E_BAD_REQUEST', `${name} must be an integer >= ${min}`);
  }
  return value;
}

export function validateConfig(config: GitNexusGraphSourceConfig): void {
  if (typeof config.id !== 'string' || config.id === '') throw createGraphSourceError('E_BAD_REQUEST', 'gitnexus source needs an id');
  if (typeof config.repo !== 'string' || !REPO_NAME.test(config.repo)) {
    throw createGraphSourceError('E_BAD_REQUEST', `gitnexus source '${config.id}': repo '${String(config.repo)}' is not a valid repository name`, {
      hint: 'Use the name shown by `gitnexus list`; it must not start with "-".',
    });
  }
  requireInteger('queryTimeoutMs', config.queryTimeoutMs, 1);
  requireInteger('idleReleaseMs', config.idleReleaseMs, 0);
  if (config.maxConcurrent !== undefined) requireInteger('maxConcurrent', config.maxConcurrent, 1);
}

export class GitNexusGraphSource implements GraphSource {
  readonly id: string;
  readonly flavor = 'gitnexus';

  private readonly label: string;
  private readonly repo: string;
  private readonly idleReleaseMs: number;
  private readonly backend: GitNexusBackend;
  private readonly deps: { now: () => number; readText: ReadText; registryPath: string };
  private readonly health: { lastQueryAt: number | undefined; failure: ReturnType<typeof createGraphSourceError> | undefined; lifecycle: AbortController };

  constructor(config: GitNexusGraphSourceConfig) {
    validateConfig(config);
    this.id = config.id;
    this.label = config.label;
    this.repo = config.repo;
    this.idleReleaseMs = config.idleReleaseMs;
    this.deps = { now: config.now ?? Date.now, readText: config.readText ?? readUtf8, registryPath: config.registryPath ?? defaultRegistryPath() };
    this.health = { lastQueryAt: undefined, failure: undefined, lifecycle: new AbortController() };
    const observer: QueryObserver = {
      succeeded: () => {
        this.health.lastQueryAt = this.deps.now();
        this.health.failure = undefined;
      },
      failed: (error) => {
        if (error.code === 'E_SOURCE_UNAVAILABLE' || error.code === 'E_SOURCE_BUSY' || error.code === 'E_SOURCE_TIMEOUT') this.health.failure = error;
      },
    };
    this.backend = new GitNexusBackend(
      new CypherRunner({
        command: config.command ?? 'gitnexus',
        repo: config.repo,
        timeoutMs: config.queryTimeoutMs,
        maxConcurrent: config.maxConcurrent ?? DEFAULT_MAX_CONCURRENT,
        maxOutputBytes: MAX_OUTPUT_BYTES,
      }),
      observer,
    );
  }

  /** Number of `gitnexus` children spawned so far (conformance probe; not part of the contract). */
  get spawnCount(): number {
    return this.backend.queryCount;
  }

  /** Rejects an already-aborted signal and ties the call to `close()`. */
  private scope(signal: AbortSignal): AbortSignal {
    if (signal.aborted) throw createGraphSourceError(ABORT_CODE, ABORT_MESSAGE, { cause: signal.reason });
    return AbortSignal.any([signal, this.health.lifecycle.signal]);
  }

  private async registry(signal: AbortSignal) {
    return lookupRegistry(this.deps.readText, this.deps.registryPath, this.repo).then((r) => {
      if (signal.aborted) throw createGraphSourceError(ABORT_CODE, ABORT_MESSAGE, { cause: signal.reason });
      return r;
    });
  }

  private async watermarkOrNull(signal: AbortSignal): Promise<string | null> {
    const r = await this.registry(signal);
    return r.ok ? watermarkOf(r.entry) : null;
  }

  // ---------- info / watermark / close: never spawn ----------
  async info(signal: AbortSignal): Promise<SourceInfo> {
    const s = this.scope(signal);
    const reg = await this.registry(s);
    let health: SourceInfo['health'];
    if (!reg.ok) health = { state: 'unavailable', code: reg.error.code, message: reg.error.message };
    else if (this.health.failure !== undefined) health = { state: 'unavailable', code: this.health.failure.code, message: this.health.failure.message };
    else if (this.health.lastQueryAt !== undefined && this.deps.now() - this.health.lastQueryAt < this.idleReleaseMs) health = { state: 'ready' };
    else health = { state: 'idle' };
    return {
      id: this.id,
      label: this.label,
      flavor: 'gitnexus',
      readOnly: true,
      health,
      watermark: reg.ok ? watermarkOf(reg.entry) : null,
      capabilities: { search: true, communities: reg.ok && (reg.entry.communities ?? 0) > 0, temporal: false },
    };
  }

  async watermark(signal: AbortSignal): Promise<string | null> {
    return this.watermarkOrNull(this.scope(signal));
  }

  async close(): Promise<void> {
    this.health.lifecycle.abort();
    this.health.lifecycle = new AbortController();
    this.health.lastQueryAt = undefined;
    this.health.failure = undefined;
  }

  // ---------- schema ----------
  async schema(signal: AbortSignal): Promise<GraphSchema> {
    const s = this.scope(signal);
    const [kinds, rels] = await Promise.all([this.backend.kindCounts(s), this.backend.relCounts(s)]);
    const kindInfo: KindInfo[] = kinds
      .map((k) => ({ kind: encodeWire(k.kind), count: k.count, propertyKeys: [...NODE_PROPERTY_KEYS], style: kindStyle(k.kind) }))
      .sort((a, b) => compareIds(a.kind, b.kind));
    const relInfo: RelInfo[] = rels
      .map((r) => ({ rel: encodeWire(r.rel), count: r.count, directed: true as const, style: { colorKey: colorKeyOf(r.rel) } }))
      .sort((a, b) => compareIds(a.rel, b.rel));
    return {
      sourceId: this.id,
      nodeCount: kindInfo.reduce((n, k) => n + k.count, 0),
      edgeCount: relInfo.reduce((n, r) => n + r.count, 0),
      kinds: kindInfo,
      rels: relInfo,
      generatedAt: new Date(this.deps.now()).toISOString(),
    };
  }

  // ---------- overview ----------
  async overview(q: { kinds?: readonly string[]; limit: number; cursor?: Cursor; signal: AbortSignal }): Promise<GraphWindow> {
    const s = this.scope(q.signal);
    const limit = clampLimit(q.limit, 200);
    const kinds = q.kinds?.map((k) => toIdentifier(k, 'kind'));
    const communities = await this.backend.communities(s);
    if (communities.length === 0) return this.overviewFallback(kinds, limit, q.cursor, s);

    const inputs: CommunityInput[] = communities.map((c) => ({
      id: wireId(c.id),
      label: c.label,
      memberCount: c.memberCount,
      memberKinds: wireKindCounts(c.kinds),
    }));
    const rawOf = new Map(communities.map((c) => [wireId(c.id), c.id]));
    const metas = communityMetaNodes(inputs, inputs.length);
    const page = paginate(metas, { kind: 'overview', limit, cursor: q.cursor, key: (n) => [0 - (n.meta?.memberCount ?? 0), n.id] });
    const pageRaw = page.items.map((n) => {
      const raw = rawOf.get(n.id);
      if (raw === undefined) throw createGraphSourceError('E_INTERNAL', `community meta-node ${n.id} has no raw id`);
      return raw;
    });
    const edges = pageRaw.length < 2 ? [] : await this.communityEdges(pageRaw, s);
    const window: GraphWindow = {
      sourceId: this.id,
      nodes: page.items,
      edges,
      stubs: [],
      truncated: page.next !== undefined,
      watermark: await this.watermarkOrNull(s),
    };
    if (page.next !== undefined) window.next = page.next;
    return window;
  }

  private async communityEdges(rawIds: readonly string[], signal: AbortSignal): Promise<WireEdge[]> {
    const rows = await this.backend.rows(Q.communityEdges(rawIds), signal);
    const buckets = new Map<string, { s: string; d: string; weight: number; rels: Map<string, number> }>();
    for (const r of rows) {
      const s = wireId(str(r, 's'));
      const d = wireId(str(r, 'd'));
      const rel = encodeWire(str(r, 't'));
      const key = `${s}\u0000${d}`;
      let b = buckets.get(key);
      if (b === undefined) buckets.set(key, (b = { s, d, weight: 0, rels: new Map() }));
      const n = num(r, 'n');
      b.weight += n;
      b.rels.set(rel, (b.rels.get(rel) ?? 0) + n);
    }
    return [...buckets.values()]
      .map((b): WireEdge => {
        const rel = [...b.rels].sort(([ra, na], [rb, nb]) => nb - na || compareIds(ra, rb))[0]?.[0] ?? '';
        return { id: `agg|${b.s}|${rel}|${b.d}`, source: b.s, target: b.d, rel, weight: b.weight, aggregated: true };
      })
      .sort((a, b) => (b.weight ?? 0) - (a.weight ?? 0) || compareIds(a.source, b.source) || compareIds(a.target, b.target));
  }

  /** A graph without communities: the top `limit` nodes by number of distinct (rel, neighbour) pairs. */
  private async overviewFallback(kinds: readonly string[] | undefined, limit: number, cursor: Cursor | undefined, signal: AbortSignal): Promise<GraphWindow> {
    const afterKey = cursor === undefined ? undefined : cursorAfterCountId(decodeCursor(cursor, 'overview:top').after);
    const rows = await this.backend.rows(Q.topByDegree(kinds, afterKey, limit + 1), signal);
    const more = rows.length > limit;
    const pageRows = rows.slice(0, limit);
    const raws = pageRows.map((r) => str(r, 'id'));
    const [facts, between] = await Promise.all([this.backend.loadNodes(raws, signal), this.backend.induced(raws, HARD_MAX_PAGE * 4, signal)]);
    const byRaw = new Map(facts.map((f) => [f.raw, f.node]));
    const nodes = raws.map((raw) => byRaw.get(raw)).filter((n): n is WireNode => n !== undefined);
    const last = pageRows[pageRows.length - 1];
    const window: GraphWindow = {
      sourceId: this.id,
      nodes,
      edges: inducedEdges(new Set(nodes.map((n) => n.id)), between.map((e) => edgeFrom(e.s, e.t, e.d))),
      stubs: [],
      truncated: true,
      watermark: await this.watermarkOrNull(signal),
    };
    if (more && last !== undefined) window.next = encodeCursor({ kind: 'overview:top', after: [num(last, 'deg'), str(last, 'id')] });
    return window;
  }

  // ---------- node ----------
  async node(id: NodeId, signal: AbortSignal): Promise<NodeDetail> {
    const s = this.scope(signal);
    const raw = toRawId(id);
    const [bagRows, degrees] = await Promise.all([this.backend.rows(Q.nodeBag(raw), s), this.backend.degrees([raw], s)]);
    const row = bagRows[0];
    if (row === undefined) return this.communityDetail(raw, s);
    const bag = row['bag'];
    if (!isRow(bag)) throw createGraphSourceError('E_INTERNAL', 'node detail row has no property bag');
    // A Map, not an object literal: `props['__proto__'] = ...` on an object would set the prototype and drop the property.
    const propMap = new Map<string, PropValue>();
    let content: string | undefined;
    for (const [key, value] of Object.entries(bag)) {
      if (value === null || value === undefined || key === 'id' || key.startsWith('_')) continue;
      if (key === 'content' && typeof value === 'string') {
        content = value;
        continue;
      }
      const pv = toPropValue(value);
      if (pv !== undefined) propMap.set(key, pv);
    }
    const props: Record<string, PropValue> = Object.fromEntries(propMap);
    const deg = degrees.get(raw) ?? { in: 0, out: 0, byRel: {} };
    const { node } = nodeFromRow({ id: raw, k: str(row, 'k'), nm: propMap.get('name'), fp: propMap.get('filePath'), sl: propMap.get('startLine'), cid: row['cid'] }, deg.in + deg.out);
    const detail: NodeDetail = { node, props, degree: { in: deg.in, out: deg.out, byRel: deg.byRel } };
    if (content !== undefined) {
      const clipped = clipUtf8(content, CONTENT_MAX_BYTES);
      detail.content = clipped.text;
      if (clipped.clipped) detail.contentTruncated = true;
    }
    const cid = optStr(row, 'cid');
    if (cid !== undefined) detail.related = [{ label: `Community ${cid}`, nodeId: wireId(cid) }];
    return detail;
  }

  private async communityDetail(raw: string, signal: AbortSignal): Promise<NodeDetail> {
    const rows = await this.backend.rows(Q.communityOne(raw), signal);
    const first = rows[0];
    if (first === undefined) throw createGraphSourceError('E_NOT_FOUND', `node not found: ${wireId(raw)}`);
    const kinds = new Map<string, number>();
    let memberCount = 0;
    for (const r of rows) {
      const k = optStr(r, 'k');
      if (k === undefined) continue;
      const n = num(r, 'n');
      kinds.set(encodeWire(k), n);
      memberCount += n;
    }
    const [meta] = communityMetaNodes([{ id: wireId(raw), label: optStr(first, 'hl') ?? optStr(first, 'lb') ?? raw, memberCount, memberKinds: Object.fromEntries([...kinds].sort(([a], [b]) => compareIds(a, b))) }], 1);
    if (meta === undefined) throw createGraphSourceError('E_INTERNAL', 'community meta-node could not be built');
    return { node: { ...meta, importance: 1 }, props: { memberCount }, degree: { in: 0, out: 0, byRel: {} } };
  }

  // ---------- neighbourhood ----------
  async neighbourhood(id: NodeId, q: NeighbourhoodQuery): Promise<GraphWindow> {
    const s = this.scope(q.signal);
    const seedRaw = toRawId(id);
    if (q.depth !== 1 && q.depth !== 2 && q.depth !== 3) throw createGraphSourceError('E_BAD_REQUEST', 'depth must be 1, 2 or 3');
    if (q.direction !== 'in' && q.direction !== 'out' && q.direction !== 'both') throw createGraphSourceError('E_BAD_REQUEST', "direction must be 'in', 'out' or 'both'");
    if (q.cursor !== undefined) {
      throw createGraphSourceError('E_BAD_REQUEST', 'this source issues no neighbourhood cursors', { hint: 'Omit the cursor; stubs from this source carry no `next`.' });
    }
    clampMaxNodes(q.maxNodes);
    resolveMaxPerNode(q.maxPerNode);
    const rels = q.rels?.map((r) => toIdentifier(r, 'rel'));
    const kinds = q.kinds?.map((k) => toIdentifier(k, 'kind'));
    const result = await readNeighbourhood(this.backend, { seedRaw, q: { ...q, signal: s }, rels, kinds });
    return { sourceId: this.id, ...result, watermark: await this.watermarkOrNull(s) };
  }

  // ---------- communityMembers ----------
  async communityMembers(id: NodeId, q: { limit: number; cursor?: Cursor; signal: AbortSignal }): Promise<GraphWindow> {
    const s = this.scope(q.signal);
    const raw = toRawId(id);
    const limit = clampLimit(q.limit, 200);
    const [kindRows, memberRows] = await Promise.all([this.backend.rows(Q.kindOf(raw), s), this.backend.rows(Q.memberIds(raw), s)]);
    const kindRow = kindRows[0];
    if (kindRow === undefined) throw createGraphSourceError('E_NOT_FOUND', `node not found: ${wireId(raw)}`);
    if (str(kindRow, 'k') !== COMMUNITY_TABLE) {
      const reg = await this.registry(s);
      // Only a registry that REPORTS zero communities proves the source has none; a missing count is unknown.
      if (reg.ok && reg.entry.communities === 0) throw createGraphSourceError('E_UNSUPPORTED', 'this source has no communities');
      throw createGraphSourceError('E_BAD_REQUEST', `node ${wireId(raw)} is not a community`);
    }
    const members = memberRows.map((r) => str(r, 'id')).sort(compareIds);
    const page = paginate(members, { kind: `members:${wireId(raw)}`, limit, cursor: q.cursor, key: (m) => [m] });
    const pageRaw = page.items;
    const [facts, incident] = await Promise.all([this.backend.loadNodes(pageRaw, s), this.backend.incidentEdges(pageRaw, 'both', undefined, EDGE_ROW_CAP, s)]);
    const memberSet = new Set(pageRaw.map(wireId));
    const outside = [...new Set(incident.edges.flatMap((e) => [e.s, e.d]).filter((r) => !memberSet.has(wireId(r))))];
    const communityOf = new Map<string, string>();
    const own = wireId(raw);
    // A neighbour on another page of THIS community is not external: leave it out so no external edge targets the viewed community.
    for (const [member, cid] of await this.backend.communityOf(outside, s)) if (wireId(cid) !== own) communityOf.set(wireId(member), wireId(cid));
    const wireEdges = incident.edges.map((e) => edgeFrom(e.s, e.t, e.d));
    const ext = aggregateExternalEdges(memberSet, wireEdges, communityOf, MAX_EXTERNAL_EDGES);
    const nodes = facts.map((f) => f.node);
    const window: GraphWindow = {
      sourceId: this.id,
      nodes,
      edges: inducedEdges(new Set(nodes.map((n) => n.id)), wireEdges),
      stubs: [],
      externalEdges: ext.edges,
      truncated: page.next !== undefined || ext.truncated || incident.capped,
      watermark: await this.watermarkOrNull(s),
    };
    if (page.next !== undefined) window.next = page.next;
    return window;
  }

  // ---------- edgesBetween ----------
  async edgesBetween(q: { fromIds: readonly NodeId[]; toIds: readonly NodeId[]; rels?: readonly string[]; signal: AbortSignal }): Promise<EdgeSet> {
    const s = this.scope(q.signal);
    if (q.fromIds.length > MAX_IDS_PER_EDGE_QUERY || q.toIds.length > MAX_IDS_PER_EDGE_QUERY) {
      throw createGraphSourceError('E_BAD_REQUEST', `edgesBetween accepts at most ${MAX_IDS_PER_EDGE_QUERY} ids per side`, { hint: 'Chunk the id lists on the client.' });
    }
    const from = [...new Set(q.fromIds.map((i) => toRawId(i)))];
    const to = [...new Set(q.toIds.map((i) => toRawId(i)))];
    const rels = q.rels?.map((r) => toIdentifier(r, 'rel'));
    if (from.length === 0 || to.length === 0) return { edges: [], truncated: false };
    const rows = await this.backend.between(from, to, rels, HARD_MAX_PAGE + 1, s);
    const edges = rows.map((e) => edgeFrom(e.s, e.t, e.d)).sort((a, b) => compareIds(a.id, b.id));
    return { edges: edges.slice(0, HARD_MAX_PAGE), truncated: edges.length > HARD_MAX_PAGE };
  }

  // ---------- listNodes ----------
  async listNodes(q: { kind?: string; limit: number; cursor?: Cursor; signal: AbortSignal }): Promise<NodePage> {
    const s = this.scope(q.signal);
    const limit = clampLimit(q.limit, 100);
    const kind = q.kind === undefined ? undefined : toIdentifier(q.kind, 'kind');
    if (kind === COMMUNITY_KIND || kind === COMMUNITY_TABLE) {
      throw createGraphSourceError('E_BAD_REQUEST', 'community meta-nodes are listed by overview, not listNodes');
    }
    const cursorKind = `list:${kind ?? '*'}`;
    const after = q.cursor === undefined ? undefined : cursorAfterId(decodeCursor(q.cursor, cursorKind).after);
    const rows = await this.backend.rows(Q.list(kind, after, limit + 1), s);
    const more = rows.length > limit;
    const pageRows = rows.slice(0, limit);
    const page: NodePage = { nodes: pageRows.map((r) => nodeFromRow(r).node) };
    const last = pageRows[pageRows.length - 1];
    if (more && last !== undefined) page.next = encodeCursor({ kind: cursorKind, after: [str(last, 'id')] });
    return page;
  }

  // ---------- search ----------
  async search(q: { text: string; kinds?: readonly string[]; limit: number; cursor?: Cursor; signal: AbortSignal }): Promise<SearchPage> {
    const s = this.scope(q.signal);
    const needle = toSearchNeedle(q.text);
    const limit = clampLimit(q.limit, 20, 50);
    const kinds = q.kinds?.map((k) => toIdentifier(k, 'kind'));
    const cursorKind = `search:${needle}:${(kinds ?? []).join(',')}`;
    const after = q.cursor === undefined ? undefined : cursorAfterCountId(decodeCursor(q.cursor, cursorKind).after, MAX_SCORE);
    const rows = await this.backend.rows(Q.search(needle, kinds, after, limit + 1), s);
    const more = rows.length > limit;
    const pageRows = rows.slice(0, limit);
    const hits: SearchHit[] = pageRows.map((r: Row) => ({ node: nodeFromRow(r).node, score: SCORE[num(r, 'sc')] ?? 0.5 }));
    const page: SearchPage = { hits };
    const last = pageRows[pageRows.length - 1];
    if (more && last !== undefined) page.next = encodeCursor({ kind: cursorKind, after: [num(last, 'sc'), str(last, 'id')] });
    return page;
  }
}

