/**
 * Test support for the StoreGraphSource specs: builds real sqlite graph-store fixtures and opens them through a
 * recording `StoreOpener`. Not exported from `index.ts` and imported by specs only, so it is unreachable from the
 * runtime graph (AC-G76 asserts exactly that against the built dist).
 *
 * The base fixture mirrors the conformance reference graph (`createInMemoryGraphSource`): 200 nodes, 3 kinds, 3 rels,
 * 528 edges, one hub of degree 96, 6 communities linked by `MEMBER_OF`. Everything lives in a fresh temp directory;
 * no real memory/backlog store is ever opened (OD-1).
 *
 * `@nx/enforce-module-boundaries` is disabled here for the same reason as in `store-types.ts` (area:platform -> area:data is the
 * architecture-sanctioned edge the lint depConstraints do not yet allow).
 */
/* eslint-disable @nx/enforce-module-boundaries */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteAdapterImpl } from '@adhd/sox-store-adapter';
import type { StoreAdapter } from '@adhd/sox-store-adapter';
import { createGraphBackend } from '@adhd/sox-graph-store';
import type { TypePolicy } from '@adhd/sox-graph-store';
import { createGraphSourceError } from '../../contract/errors';
import type { ConformanceFixtureExpectations, GraphSource } from '../../contract/graph-source';
import { HARD_MAX_PAGE } from '../../contract/wire';
import { createInMemoryGraphSource, IN_MEMORY_FIXTURE } from '../../conformance/in-memory-source';
import { createOpenedStore } from './read-only';
import { createStoreGraphSource } from './store-graph-source';
import type { StoreGraphSourceConfig } from './store-graph-source';
import type { StoreOpenRequest, StoreOpener } from './types';

const permissive: TypePolicy = { validateKind() {}, validateRel() {} };
const NOW = '2026-01-01T00:00:00.000Z';

export interface FixtureOptions {
  /** Default true: 6 community nodes and their MEMBER_OF edges. */
  communities?: boolean;
  /** Insert real nodes in reverse order, so every rowid differs from the default build (AC-G70). */
  reverseInsertion?: boolean;
  /** Adds nodes/rels/kinds whose names contain `, | & %` (AC-G88). */
  hostileNames?: boolean;
}

export interface Fixture {
  dir: string;
  dbPath: string;
  expectations: ConformanceFixtureExpectations;
  /** uid of every real node, in creation order. */
  uids: string[];
  /** Writes behind the source's back (one doc node + one LINKS edge), like another process would. */
  mutate(): Promise<void>;
  /** Runs `fn` on a writable connection to the fixture file, then closes it. */
  withWriter<T>(fn: (adapter: StoreAdapter) => Promise<T>): Promise<T>;
  dispose(): void;
}

type Row = { sql: string; args: unknown[] };

const HOSTILE_NODES = [
  { uid: 'k,1', kind: 'ticket,type', name: 'comma node one' },
  { uid: 'k|2', kind: 'ticket,type', name: 'pipe node two' },
  { uid: 'k&3', kind: 'doc', name: 'amp node three' },
  { uid: 'k%4', kind: 'doc', name: 'percent node four' },
] as const;
const HOSTILE_EDGES = [
  ['k,1', 'DEPENDS,ON', 'k|2'],
  ['k|2', 'LINKS', 'k&3'],
  ['k&3', 'LINKS', 'k%4'],
] as const;

export async function buildFixture(options: FixtureOptions = {}): Promise<Fixture> {
  const withCommunities = options.communities ?? true;
  const dir = mkdtempSync(join(tmpdir(), 'graph-source-store-'));
  const dbPath = join(dir, 'store.db');

  // Source of truth for the shape: the conformance reference graph, read through its public contract.
  const ref = createInMemoryGraphSource();
  const signal = new AbortController().signal;
  const nodes = (await ref.listNodes({ limit: HARD_MAX_PAGE, signal })).nodes;
  const ids = nodes.map((n) => n.id);
  const edges = new Map<string, { src: string; rel: string; dst: string }>();
  for (let i = 0; i < ids.length; i += 50) {
    const part = ids.slice(i, i + 50);
    const r = await ref.edgesBetween({ fromIds: part, toIds: ids, signal });
    for (const e of r.edges) edges.set(e.id, { src: e.source, rel: e.rel, dst: e.target });
  }

  const writer = new SqliteAdapterImpl(dbPath);
  try {
    await createGraphBackend(writer, { typePolicy: permissive }).applySchema();
    const real = options.reverseInsertion === true ? [...nodes].reverse() : nodes;
    const nodeRows: Row[] = real.map((n) => ({
      sql: `INSERT INTO node (uid, kind, name, content, importance, t_created) VALUES (?, ?, ?, ?, ?, ?)`,
      args: [n.id, n.kind, n.label, `Body of ${n.label}`, n.importance ?? 0, NOW],
    }));
    if (options.hostileNames === true) {
      for (const h of HOSTILE_NODES) {
        nodeRows.push({ sql: `INSERT INTO node (uid, kind, name, content, importance, t_created) VALUES (?, ?, ?, ?, 0.1, ?)`, args: [h.uid, h.kind, h.name, `Body of ${h.name}`, NOW] });
      }
    }
    if (withCommunities) {
      for (let k = 0; k < 6; k += 1) {
        nodeRows.push({ sql: `INSERT INTO node (uid, kind, name, content, importance, t_created) VALUES (?, 'community', ?, '', 0.5, ?)`, args: [`community:c${k}`, `Community ${k}`, NOW] });
      }
    }
    await writer.executeMany(nodeRows);
    const { rows } = await writer.executeAll<{ uid: string; rowid: number }>('SELECT uid, rowid FROM node');
    const rowOf = new Map(rows.map((r) => [r.uid, r.rowid]));
    const need = (uid: string): number => {
      const row = rowOf.get(uid);
      if (row === undefined) throw createGraphSourceError('E_INTERNAL', `fixture: no node ${uid}`);
      return row;
    };
    const edgeRows: Row[] = [];
    const addEdge = (src: string, rel: string, dst: string): void => {
      edgeRows.push({ sql: `INSERT INTO edge (src, dst, rel, t_created) VALUES (?, ?, ?, ?)`, args: [need(src), need(dst), rel, NOW] });
    };
    for (const e of edges.values()) addEdge(e.src, e.rel, e.dst);
    if (options.hostileNames === true) for (const [s, r, d] of HOSTILE_EDGES) addEdge(s, r, d);
    if (withCommunities) {
      for (const n of nodes) if (n.communityId !== undefined) addEdge(n.id, 'MEMBER_OF', n.communityId);
      if (options.hostileNames === true) addEdge('k,1', 'MEMBER_OF', 'community:c0');
    }
    await writer.executeMany(edgeRows);
  } finally {
    await writer.close();
  }

  const extra = options.hostileNames === true ? { nodes: HOSTILE_NODES.length, edges: HOSTILE_EDGES.length } : { nodes: 0, edges: 0 };
  const expectations: ConformanceFixtureExpectations = {
    ...IN_MEMORY_FIXTURE,
    nodeCount: IN_MEMORY_FIXTURE.nodeCount + extra.nodes,
    edgeCount: IN_MEMORY_FIXTURE.edgeCount + extra.edges,
    hasCommunities: withCommunities,
  };

  const withWriter = async <T>(fn: (adapter: StoreAdapter) => Promise<T>): Promise<T> => {
    const adapter = new SqliteAdapterImpl(dbPath);
    try {
      return await fn(adapter);
    } finally {
      await adapter.close();
    }
  };
  return {
    dir,
    dbPath,
    expectations,
    uids: [...nodes.map((n) => n.id), ...(options.hostileNames === true ? HOSTILE_NODES.map((h) => h.uid) : [])],
    mutate: () =>
      withWriter(async (adapter) => {
        const added = await adapter.executeRun(`INSERT INTO node (uid, kind, name, content, importance, t_created) VALUES ('added-doc', 'doc', 'added doc', 'added', 0.2, ?)`, [NOW]);
        const target = await adapter.executeGet<{ rowid: number }>(`SELECT rowid FROM node WHERE uid = 'n001'`);
        await adapter.executeRun(`INSERT INTO edge (src, dst, rel, t_created) VALUES (?, ?, 'LINKS', ?)`, [Number(added.lastInsertRowid), target?.rowid ?? 1, NOW]);
      }),
    withWriter,
    dispose: () => rmSync(dir, { recursive: true, force: true }),
  };
}

export interface IEdgeQueryLike {
  src?: number;
  dst?: number;
  srcs?: readonly number[];
  dsts?: readonly number[];
  rel?: string;
  rels?: readonly string[];
  metadata?: unknown;
}

/** Everything the store saw, recorded beneath the read-only guard so writes that slipped past it would show. */
export class SqlRecorder {
  readonly verbs: string[] = [];
  readonly statements: string[] = [];
  /** The same statements with their bound arguments. */
  readonly queries: Array<{ sql: string; args: unknown[] }> = [];
  readonly opens: StoreOpenRequest[] = [];
  /** Every call that reached the read backend, in order. */
  readonly calls: Array<{ method: string; args: unknown[] }> = [];
  /** Rows each `backend.getEdges(...)` call returned, in call order. */
  readonly edgeRowCounts: number[] = [];
  closes = 0;

  /** Arguments of every `backend.getEdges(...)` call. */
  get edgeQueries(): IEdgeQueryLike[] {
    return this.calls.filter((c) => c.method === 'getEdges').map((c) => c.args[0] as IEdgeQueryLike);
  }

  /** Number of statements issued so far (the conformance `queryCount` probe). */
  get statementCount(): number {
    return this.statements.length;
  }

  writes(): string[] {
    return this.statements.filter((s) => /^\s*(INSERT|UPDATE|DELETE|CREATE|DROP|ALTER|REPLACE|VACUUM|ATTACH|DETACH|PRAGMA\b[^;]*=)/i.test(s));
  }

  /** Throws if a write statement or a write verb reached the adapter. */
  assertNoWrites(): void {
    const verbs = this.verbs.filter((v) => ['executeRun', 'exec', 'executeMany', 'transaction', 'pragmaSet', 'ensureFtsIndex', 'init'].includes(v));
    const writes = this.writes();
    if (verbs.length > 0 || writes.length > 0) {
      throw createGraphSourceError('E_INTERNAL', `store saw writes: verbs=[${verbs.join(',')}] statements=[${writes.join(' ; ')}]`);
    }
  }
}

/**
 * A `StoreOpener` over a sqlite fixture: opens with the requested `readonly` flag, wraps the adapter in a pass-through
 * recorder, then applies the production wiring (`createOpenedStore`: read-only guard + closed read backend).
 */
export function recordingOpener(recorder: SqlRecorder = new SqlRecorder(), overrides: { fullTextSearch?: boolean } = {}): StoreOpener {
  return async (request: StoreOpenRequest) => {
    recorder.opens.push(request);
    const adapter = new SqliteAdapterImpl(request.dbPath, { readonly: request.readonly });
    const spy = new Proxy(adapter, {
      get(target, prop): unknown {
        const value: unknown = Reflect.get(target, prop, target);
        if (typeof value !== 'function') return value;
        return (...args: unknown[]): unknown => {
          recorder.verbs.push(String(prop));
          if (typeof args[0] === 'string' && (prop === 'executeAll' || prop === 'executeGet' || prop === 'executeRun' || prop === 'exec')) {
            recorder.statements.push(args[0]);
            recorder.queries.push({ sql: args[0], args: Array.isArray(args[1]) ? (args[1] as unknown[]) : [] });
          }
          if (prop === 'close') recorder.closes += 1;
          return (value as (...a: unknown[]) => unknown).apply(target, args);
        };
      },
    }) as StoreAdapter;
    const opened = createOpenedStore(spy, (guarded) => createGraphBackend(guarded, { typePolicy: permissive }));
    const record = <A extends unknown[], R>(method: string, fn: (...args: A) => R) =>
      (...args: A): R => {
        recorder.calls.push({ method, args });
        return fn(...args);
      };
    const b = opened.backend;
    const capabilities = overrides.fullTextSearch === undefined ? b.capabilities : { ...b.capabilities, fullTextSearch: overrides.fullTextSearch };
    return {
      ...opened,
      backend: {
        capabilities,
        getNodeByUid: record('getNodeByUid', b.getNodeByUid),
        getNodesByIds: record('getNodesByIds', b.getNodesByIds),
        queryNodes: record('queryNodes', b.queryNodes),
        searchNodes: record('searchNodes', b.searchNodes),
        countBy: record('countBy', b.countBy),
        getEdges: record('getEdges', async (...args: Parameters<typeof b.getEdges>) => {
          const rows = await b.getEdges(...args);
          recorder.edgeRowCounts.push(rows.length);
          return rows;
        }),
      },
    };
  };
}

export const signal = (): AbortSignal => new AbortController().signal;

/** A StoreGraphSource over `fx` through the recording opener, with generous lifecycle defaults. */
export function sourceFor(fx: Fixture, recorder: SqlRecorder = new SqlRecorder(), extra: Partial<StoreGraphSourceConfig> & { fullTextSearch?: boolean } = {}): GraphSource {
  const { fullTextSearch, ...config } = extra;
  return createStoreGraphSource({
    id: 'fixture',
    label: 'Fixture store',
    dbPath: fx.dbPath,
    engine: 'sqlite',
    idleReleaseMs: 60_000,
    queryTimeoutMs: 30_000,
    opener: recordingOpener(recorder, fullTextSearch === undefined ? {} : { fullTextSearch }),
    ...config,
  });
}

/** Re-exported so specs reach the data libs through this one boundary-exempt module. */
export { SqliteAdapterImpl, createGraphBackend };
export type { StoreAdapter };
