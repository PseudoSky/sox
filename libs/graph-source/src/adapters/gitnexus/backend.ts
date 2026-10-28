/**
 * Typed reads over the runner: each method issues a fixed number of batched queries and returns plain structures.
 * No windowing or contract policy lives here; that is `source.ts` and `neighbourhood.ts`.
 */
import { createGraphSourceError, isGraphSourceError } from '../../contract/errors';
import type { GraphSourceError } from '../../contract/errors';
import { Q } from './queries';
import { parseCliOutput, num, optStr, str } from './parse';
import type { Row } from './parse';
import { CypherRunner } from './runner';
import { chunk, ID_CHUNK, nodeFromRow, wireId } from './model';
import type { NodeFacts } from './model';
import type { WireNode } from '../../contract/wire';

export interface Degree {
  in: number;
  out: number;
  byRel: Record<string, { in: number; out: number }>;
}

export interface IncidentEdge {
  s: string;
  sk: string;
  t: string;
  d: string;
  dk: string;
}

export interface PlainEdge {
  s: string;
  t: string;
  d: string;
}

export interface CommunityRow {
  id: string;
  label: string;
  kinds: Map<string, number>;
  memberCount: number;
}

/** Observes the outcome of every query so `info()` can report truthful health without ever running one. */
export interface QueryObserver {
  succeeded(): void;
  failed(error: GraphSourceError): void;
}

export class GitNexusBackend {
  constructor(
    private readonly runner: CypherRunner,
    private readonly observer: QueryObserver,
  ) {}

  get queryCount(): number {
    return this.runner.queryCount;
  }

  /** Runs one query and parses it. */
  async rows(query: string, signal: AbortSignal): Promise<Row[]> {
    return this.runner
      .run(query, signal)
      .then((stdout) => parseCliOutput(stdout))
      .then(
        (rows) => {
          this.observer.succeeded();
          return rows;
        },
        (error: unknown) => {
          // Every failure leaves this adapter as a GraphSourceError: a foreign error is a defect (E_INTERNAL) with the cause kept.
          const typed = isGraphSourceError(error) ? error : createGraphSourceError('E_INTERNAL', 'unexpected failure running a gitnexus query', { cause: error });
          this.observer.failed(typed);
          return Promise.reject(typed);
        },
      );
  }

  private async chunked(ids: readonly string[], build: (part: readonly string[]) => string, signal: AbortSignal, size: number = ID_CHUNK): Promise<Row[]> {
    const parts = await Promise.all(chunk(ids, size).map((part) => this.rows(build(part), signal)));
    return parts.flat();
  }

  async kindCounts(signal: AbortSignal): Promise<Array<{ kind: string; count: number }>> {
    return (await this.rows(Q.kindCounts(), signal)).map((r) => ({ kind: str(r, 'k'), count: num(r, 'c') }));
  }

  async relCounts(signal: AbortSignal): Promise<Array<{ rel: string; count: number }>> {
    return (await this.rows(Q.relCounts(), signal)).map((r) => ({ rel: str(r, 't'), count: num(r, 'c') }));
  }

  /** Non-community nodes by raw id (properties, lowest community), without degree. Unknown ids are absent. */
  async nodeRows(ids: readonly string[], signal: AbortSignal): Promise<Map<string, Row>> {
    const out = new Map<string, Row>();
    for (const row of await this.chunked(ids, Q.nodes, signal)) out.set(str(row, 'id'), row);
    return out;
  }

  async degrees(ids: readonly string[], signal: AbortSignal): Promise<Map<string, Degree>> {
    const [outRows, inRows] = await Promise.all([this.chunked(ids, Q.outDegree, signal), this.chunked(ids, Q.inDegree, signal)]);
    const out = new Map<string, Degree>();
    const slot = (id: string): Degree => {
      let d = out.get(id);
      if (d === undefined) out.set(id, (d = { in: 0, out: 0, byRel: {} }));
      return d;
    };
    for (const row of outRows) {
      const d = slot(str(row, 'id'));
      const c = num(row, 'c');
      d.out += c;
      const rel = wireRel(str(row, 't'));
      (d.byRel[rel] ??= { in: 0, out: 0 }).out += c;
    }
    for (const row of inRows) {
      const d = slot(str(row, 'id'));
      const c = num(row, 'c');
      d.in += c;
      const rel = wireRel(str(row, 't'));
      (d.byRel[rel] ??= { in: 0, out: 0 }).in += c;
    }
    return out;
  }

  /** Nodes with exact degree, in the order of `ids` (unknown ids dropped). */
  async loadNodes(ids: readonly string[], signal: AbortSignal): Promise<NodeFacts[]> {
    if (ids.length === 0) return [];
    const [rowsById, degrees] = await Promise.all([this.nodeRows(ids, signal), this.degrees(ids, signal)]);
    const out: NodeFacts[] = [];
    for (const id of ids) {
      const row = rowsById.get(id);
      if (row === undefined) continue;
      const d = degrees.get(id);
      out.push(nodeFromRow(row, d === undefined ? 0 : d.in + d.out));
    }
    return out;
  }

  /** Attach properties/community to nodes whose degree is already known. */
  async fillNodes(known: ReadonlyMap<string, WireNode>, signal: AbortSignal): Promise<Map<string, WireNode>> {
    const rowsById = await this.nodeRows([...known.keys()], signal);
    const out = new Map<string, WireNode>();
    for (const [raw, base] of known) {
      const row = rowsById.get(raw);
      if (row === undefined) continue;
      const filled = nodeFromRow(row, base.degree ?? 0).node;
      out.set(raw, filled);
    }
    return out;
  }

  /** Distinct incident edges, one query per id chunk, in (s, t, d) order. `capped` when any chunk hit `limit`. */
  async incidentEdges(
    ids: readonly string[],
    direction: 'in' | 'out' | 'both',
    rels: readonly string[] | undefined,
    limit: number,
    signal: AbortSignal,
  ): Promise<{ edges: IncidentEdge[]; capped: boolean }> {
    let capped = false;
    const parts = await Promise.all(
      chunk(ids).map(async (part) => {
        const rows = await this.rows(Q.incidentEdges(part, direction, rels, limit), signal);
        if (rows.length >= limit) capped = true;
        return rows;
      }),
    );
    const seen = new Set<string>();
    const edges: IncidentEdge[] = [];
    for (const row of parts.flat()) {
      const e: IncidentEdge = { s: str(row, 's'), sk: str(row, 'sk'), t: str(row, 't'), d: str(row, 'd'), dk: str(row, 'dk') };
      const key = `${e.s}\u0000${e.t}\u0000${e.d}`;
      if (seen.has(key)) continue;
      seen.add(key);
      edges.push(e);
    }
    return { edges, capped };
  }

  async between(a: readonly string[], b: readonly string[], rels: readonly string[] | undefined, limit: number, signal: AbortSignal): Promise<PlainEdge[]> {
    return (await this.rows(Q.edgesBetween(a, b, rels, limit), signal)).map((r) => ({ s: str(r, 's'), t: str(r, 't'), d: str(r, 'd') }));
  }

  async induced(ids: readonly string[], limit: number, signal: AbortSignal): Promise<PlainEdge[]> {
    if (ids.length === 0) return [];
    return (await this.rows(Q.induced(ids, limit), signal)).map((r) => ({ s: str(r, 's'), t: str(r, 't'), d: str(r, 'd') }));
  }

  async communities(signal: AbortSignal): Promise<CommunityRow[]> {
    const byId = new Map<string, CommunityRow>();
    for (const r of await this.rows(Q.communities(), signal)) {
      const id = str(r, 'id');
      let c = byId.get(id);
      if (c === undefined) byId.set(id, (c = { id, label: optStr(r, 'hl') ?? optStr(r, 'lb') ?? id, kinds: new Map(), memberCount: 0 }));
      const n = num(r, 'n');
      c.kinds.set(str(r, 'k'), (c.kinds.get(str(r, 'k')) ?? 0) + n);
      c.memberCount += n;
    }
    return [...byId.values()];
  }

  /** Lowest community of each listed node, keyed by raw node id. */
  async communityOf(ids: readonly string[], signal: AbortSignal): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    for (const r of await this.chunked(ids, Q.communityOf, signal)) out.set(str(r, 'id'), str(r, 'cid'));
    return out;
  }
}

export function wireRel(raw: string): string {
  return wireId(raw);
}

