/**
 * Bounded, batched reads over a `ReadBackend` plus the few `StoreReader` SELECTs graph-store has no verb for.
 *
 * Definition used by every operation (one model, so counts, degrees, windows and stubs agree):
 *   N (the node set)  = live (`t_invalid IS NULL`), current (not superseded) nodes whose kind is not `community`.
 *   E (the edge set)  = live edges with BOTH endpoints in N. Community membership (`MEMBER_OF` -> a community node) is
 *                       not an edge in E; it is read separately (`membership`) and surfaces as `communityId`.
 * Every edge read is `getEdges({srcs|dsts|src|dst})`, chunked by graph-store at EDGE_READ_CHUNK ids: there is no
 * `rel`-only read and no read without an id key (AC-G17). The only statements outside `getEdges` that touch the edge
 * table are the two documented aggregates (`relCounts`, `watermark`), and each returns scalars, never rows of edges.
 */
import type { EdgeRecord, NodeRecord } from './store-types';
import { createGraphSourceError } from '../../contract/errors';
import type { NodeId } from '../../contract/wire';
import { compareIds } from '../../window';
import { encodeWireName, decodeWireName } from './wire-names';
import type { OpContext } from './session';
import type { CommunityIndex } from './communities';

/** graph-store's EDGE_READ_CHUNK (500): redefined locally so no value is imported from the lazily loaded package. */
export const CHUNK = 500;
export const MEMBERSHIP_REL = 'MEMBER_OF';
export const COMMUNITY_KIND = 'community';
const DIRECTORY_PAGE = 500;

export const chunked = <T>(items: readonly T[], size: number = CHUNK): T[][] => {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
};

/** The columns every window needs to rank and filter a node, without loading its content. */
export interface LightNode {
  rowid: number;
  uid: string;
  kind: string;
  importance: number;
}

export interface CommunityEntry {
  rowid: number;
  uid: string;
  label: string;
}

/**
 * Aggregates derived from the store (community directory, kind and rel counts, the community index) for ONE watermark.
 * The source replaces it with a fresh instance when the watermark moves or the store is released, so an operation
 * still running against the old instance can only fill the old one and never a newer watermark's. Per-node
 * eligibility is NOT kept here: it is read per operation, so an in-place invalidate is seen by the next operation even
 * though the watermark cannot see it.
 */
export class StoreMemo {
  directory: Map<number, CommunityEntry> | undefined;
  kinds: Record<string, number> | undefined;
  rels: Array<{ rel: string; count: number }> | undefined;
  propertyKeys: Map<string, string[]> | undefined;
  communityIndex: CommunityIndex | undefined;

  constructor(readonly watermark: string | null = null) {}
}

const LIGHT_LIMIT = 250_000;
/** `getEdges` narrowed by one `rels` value binds one parameter for it, leaving 499 of its 500 for ids. */
const RELS_CHUNK = CHUNK - 1;

/** Importance as the wire carries it: finite and within 0..1; missing => 0. */
export const unitInterval = (value: number | null | undefined): number =>
  typeof value === 'number' && Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0;

/** A node id as the client wrote it, resolved against the store. */
export interface Resolved {
  rowid: number;
  uid: string;
  kind: string;
  /** Live, current and not a community: a member of N. */
  inN: boolean;
}

export class GraphReads {
  private readonly incidentCache = new Map<number, EdgeRecord[]>();
  /** rowid -> light row, or null when the row is not in N. Lives for one operation. */
  private light = new Map<number, LightNode | null>();

  constructor(
    private readonly ctx: OpContext,
    readonly memo: StoreMemo,
  ) {}

  // ---------- aggregates / probes ----------

  /** `n<max node rowid>.e<max edge rowid>`: two O(log n) rightmost-btree reads; see StoreGraphSource.watermark for what it cannot see. */
  async probeWatermark(): Promise<string> {
    const rows = await this.ctx.step(() =>
      this.ctx.reader.all<{ n: number | null; e: number | null }>('SELECT (SELECT MAX(rowid) FROM node) AS n, (SELECT MAX(rowid) FROM edge) AS e'),
    );
    return `n${rows[0]?.n ?? 0}.e${rows[0]?.e ?? 0}`;
  }

  /** Per-relation counts of E. One aggregate scan of the live edge indexes; memoized until the watermark moves. */
  async relCounts(): Promise<Array<{ rel: string; count: number }>> {
    if (this.memo.rels !== undefined) return this.memo.rels;
    const rows = await this.ctx.step(() =>
      this.ctx.reader.all<{ rel: string; n: number }>(
        `SELECT e.rel AS rel, COUNT(*) AS n FROM edge e
           JOIN node s ON s.rowid = e.src JOIN node d ON d.rowid = e.dst
          WHERE e.t_invalid IS NULL
            AND s.t_invalid IS NULL AND COALESCE(s.is_superseded, 0) = 0 AND s.kind <> '${COMMUNITY_KIND}'
            AND d.t_invalid IS NULL AND COALESCE(d.is_superseded, 0) = 0 AND d.kind <> '${COMMUNITY_KIND}'
          GROUP BY e.rel ORDER BY e.rel`,
      ),
    );
    this.memo.rels = rows.map((r) => ({ rel: r.rel, count: r.n }));
    return this.memo.rels;
  }

  /** Raw kind -> count over N (communities excluded). Memoized. */
  async kindCounts(): Promise<Record<string, number>> {
    if (this.memo.kinds !== undefined) return this.memo.kinds;
    const counts = await this.ctx.step(() => this.ctx.backend.countBy('kind', { liveOnly: true, isSuperseded: false }));
    const out: Record<string, number> = {};
    for (const [kind, n] of Object.entries(counts)) if (kind !== COMMUNITY_KIND) out[kind] = n;
    this.memo.kinds = out;
    return out;
  }

  /** The stored kinds a wire `kinds`/`kind` filter selects (N only); `undefined` => all of N. */
  async rawKinds(wireKinds: readonly string[] | undefined): Promise<string[]> {
    const known = Object.keys(await this.kindCounts());
    if (wireKinds === undefined) return known;
    const wanted = new Set(wireKinds.map(decodeWireName));
    return known.filter((k) => wanted.has(k));
  }

  // ---------- node resolution and eligibility ----------

  /** Wire ids -> store rows. Unknown ids are absent from the result. */
  async resolve(wireIds: readonly NodeId[]): Promise<Map<NodeId, Resolved>> {
    const out = new Map<NodeId, Resolved>();
    const uids = [...new Set(wireIds)].map((w) => [w, decodeWireName(w)] as const);
    for (const part of chunked(uids)) {
      const rows = await this.ctx.step(() =>
        this.ctx.reader.all<{ rowid: number; uid: string; kind: string; importance: number | null; live: number }>(
          `SELECT rowid, uid, kind, importance, (t_invalid IS NULL AND COALESCE(is_superseded, 0) = 0) AS live
             FROM node WHERE uid IN (${part.map(() => '?').join(',')})`,
          part.map(([, uid]) => uid),
        ),
      );
      const wireOf = new Map(part.map(([w, uid]) => [uid, w]));
      for (const r of rows) {
        const wire = wireOf.get(r.uid);
        if (wire === undefined) continue;
        const inN = r.live === 1 && r.kind !== COMMUNITY_KIND;
        out.set(wire, { rowid: r.rowid, uid: r.uid, kind: r.kind, inN });
        if (inN) this.remember({ rowid: r.rowid, uid: r.uid, kind: r.kind, importance: unitInterval(r.importance) });
      }
    }
    return out;
  }

  private remember(light: LightNode): void {
    if (this.light.size >= LIGHT_LIMIT) this.light = new Map();
    this.light.set(light.rowid, light);
  }

  /** A light row already read in this operation (no query); undefined when it has not been read or is not in N. */
  known(rowid: number): LightNode | undefined {
    return this.light.get(rowid) ?? undefined;
  }

  /** Light rows for the members of N among `rowids` (content-free, one SELECT per 500 ids). Others map to nothing. */
  async lights(rowids: readonly number[]): Promise<Map<number, LightNode>> {
    const out = new Map<number, LightNode>();
    const missing: number[] = [];
    for (const row of new Set(rowids)) {
      const known = this.light.get(row);
      if (known === undefined) missing.push(row);
      else if (known !== null) out.set(row, known);
    }
    for (const part of chunked(missing)) {
      const rows = await this.ctx.step(() =>
        this.ctx.reader.all<{ rowid: number; uid: string; kind: string; importance: number | null }>(
          `SELECT rowid, uid, kind, importance FROM node
            WHERE rowid IN (${part.map(() => '?').join(',')})
              AND t_invalid IS NULL AND COALESCE(is_superseded, 0) = 0 AND kind <> '${COMMUNITY_KIND}'`,
          part,
        ),
      );
      const found = new Set<number>();
      for (const r of rows) {
        const light: LightNode = { rowid: r.rowid, uid: r.uid, kind: r.kind, importance: unitInterval(r.importance) };
        found.add(r.rowid);
        out.set(r.rowid, light);
        this.remember(light);
      }
      for (const row of part) if (!found.has(row)) this.light.set(row, null);
    }
    return out;
  }

  /** Full records for rows already known to be in N, in the order asked. */
  async records(rowids: readonly number[]): Promise<Map<number, NodeRecord>> {
    const out = new Map<number, NodeRecord>();
    for (const part of chunked([...new Set(rowids)])) {
      const recs = await this.ctx.step(() => this.ctx.backend.getNodesByIds(part, { liveOnly: true }));
      for (const rec of recs) out.set(rec.id, rec);
    }
    return out;
  }

  // ---------- edges ----------

  /**
   * Edges of E incident to each of `rowids` (both directions), keyed by node. Reads `getEdges({srcs})` and
   * `getEdges({dsts})` for the ids not read yet in this operation, then keeps edges whose endpoints are both in N.
   */
  async incident(rowids: readonly number[]): Promise<Map<number, EdgeRecord[]>> {
    const todo = [...new Set(rowids)].filter((r) => !this.incidentCache.has(r));
    if (todo.length > 0) {
      const bySrc = await this.ctx.step(() => this.ctx.backend.getEdges({ srcs: todo }));
      const byDst = await this.ctx.step(() => this.ctx.backend.getEdges({ dsts: todo }));
      const ends = new Set<number>();
      for (const e of [...bySrc, ...byDst]) {
        ends.add(e.src);
        ends.add(e.dst);
      }
      const inN = await this.lights([...ends]);
      const buckets = new Map<number, Map<string, EdgeRecord>>(todo.map((r) => [r, new Map()]));
      for (const e of [...bySrc, ...byDst]) {
        if (!inN.has(e.src) || !inN.has(e.dst)) continue;
        const key = `${e.src}\u0000${e.rel}\u0000${e.dst}`;
        buckets.get(e.src)?.set(key, e);
        buckets.get(e.dst)?.set(key, e);
      }
      for (const [row, edges] of buckets) this.incidentCache.set(row, [...edges.values()]);
    }
    const out = new Map<number, EdgeRecord[]>();
    for (const row of rowids) out.set(row, this.incidentCache.get(row) ?? []);
    return out;
  }

  // ---------- communities ----------

  /** Every current community node, by rowid. Memoized. */
  async directory(): Promise<Map<number, CommunityEntry>> {
    if (this.memo.directory !== undefined) return this.memo.directory;
    const out = new Map<number, CommunityEntry>();
    let after = 0;
    for (;;) {
      const page = await this.ctx.step(() =>
        this.ctx.backend.queryNodes({ kind: COMMUNITY_KIND, liveOnly: true, isSuperseded: false, after, limit: DIRECTORY_PAGE }),
      );
      for (const rec of page) out.set(rec.id, { rowid: rec.id, uid: rec.uid, label: rec.name ?? rec.summary ?? rec.content.split('\n')[0] ?? rec.uid });
      if (page.length < DIRECTORY_PAGE) break;
      after = page[page.length - 1]?.id ?? after;
    }
    this.memo.directory = out;
    return out;
  }

  /**
   * Wire ids of every community each node belongs to (ascending), one batched
   * `getEdges({srcs: <= 500 ids, rels: ['MEMBER_OF']})` per chunk (AC-G79). Nothing is read for a store with no communities.
   */
  async membership(rowids: readonly number[]): Promise<Map<number, string[]>> {
    const out = new Map<number, string[]>();
    const dir = await this.directory();
    if (dir.size === 0) return out;
    for (const part of chunked([...new Set(rowids)], RELS_CHUNK)) {
      const edges = await this.ctx.step(() => this.ctx.backend.getEdges({ srcs: part, rels: [MEMBERSHIP_REL] }));
      for (const e of edges) {
        const community = dir.get(e.dst);
        if (community === undefined) continue;
        const list = out.get(e.src) ?? [];
        list.push(encodeWireName(community.uid));
        out.set(e.src, list);
      }
    }
    for (const [row, list] of out) out.set(row, [...new Set(list)].sort(compareIds));
    return out;
  }

  /** Members of one community (rowids ascending), from membership edges `getEdges({dsts: [community], rels})`. */
  async memberRows(communityRows: readonly number[]): Promise<Map<number, number[]>> {
    const out = new Map<number, number[]>(communityRows.map((r) => [r, []]));
    for (const part of chunked(communityRows, RELS_CHUNK)) {
      const edges = await this.ctx.step(() => this.ctx.backend.getEdges({ dsts: part, rels: [MEMBERSHIP_REL] }));
      for (const e of edges) out.get(e.dst)?.push(e.src);
    }
    for (const [row, list] of out) out.set(row, [...new Set(list)].sort((a, b) => a - b));
    return out;
  }
}

/** Total live degree of `row` over its incident edges: out + in, so a self-loop counts twice. */
export function degreeIn(row: number, edges: readonly EdgeRecord[] | undefined): number {
  let degree = 0;
  for (const e of edges ?? []) {
    if (e.src === row) degree += 1;
    if (e.dst === row) degree += 1;
  }
  return degree;
}

export function notFound(id: string): never {
  throw createGraphSourceError('E_NOT_FOUND', `unknown node '${id}'`);
}
