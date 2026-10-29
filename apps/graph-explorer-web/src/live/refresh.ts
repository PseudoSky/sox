/**
 * Manual refresh (080bc7ba AC-G49, AC-G51; UI-SPEC-states section 6): refetch the root windows of the ACTIVE source and
 * merge each one through the store's guarded `reconcileRoot` (stale seqs ignored, later pages of a paginated root kept).
 * Request/response only: no socket, no timer.
 *
 * Per run, in this order: invalidate the `listSources` / `getSchema` queries of every source and the `overview` / `nodes`
 * queries of the active source (and `getNode` of the selected node; a node selected while the run is in flight is
 * invalidated when the roots are done); fetch up to `REFRESH_MAX_ROOTS` roots two at a time; reconcile each response; hand the new nodes to
 * the injected `LayoutEngine.place` (never `layoutAll`); write `refreshing`, `lastFetchedAt`, banners and announcements.
 */
import type { GraphWindow, NodeId, SourceId, WireNode } from '@adhd/sox-graph-source/wire';
import type { QueryClient } from '@tanstack/react-query';
import { toUiError, type UiError } from '../api/errors';
import type { GraphApi } from '../api/graph-api';
import type { XY } from '../state/layout-engine';
import { createLimiter } from '../state/limiter';
import { DEFAULT_MAX_NODES, DEFAULT_MAX_PER_NODE, MEMBERS_PAGE_SIZE, OVERVIEW_PAGE_SIZE, VISIBLE_HARD_CAP } from '../state/limits';
import { formatCount, selectVisibleGraph } from '../state/selectors';
import type { GraphStore } from '../state/store';
import type { GraphStoreState, RootRecord, StoredNode } from '../state/types';
import { revealNewEdges } from './edge-budget';

/** Root fetches in flight at once. */
export const REFRESH_CONCURRENCY = 2;
/** Most recently used roots refreshed after the overview and the selected node's root. */
export const REFRESH_RECENT_ROOTS = 10;
/** Roots beyond this many are dropped from a refresh (they refetch when the user next touches them). */
export const REFRESH_MAX_ROOTS = 12;
/** New nodes at or above this share of the loaded nodes suggest a Re-layout. */
export const RELAYOUT_FRACTION = 0.1;
/** Time the layout engine may spend placing new nodes. */
export const PLACE_BUDGET_MS = 250;

/** The part of the TanStack `QueryClient` the refresh needs (a recording fake in tests). */
export type QueryInvalidator = Pick<QueryClient, 'invalidateQueries'>;

/** Query-key prefixes of the data hooks (`src/api/hooks.tsx`); a prefix covers every source and watermark. */
export const SOURCES_QUERY_KEY = ['sources'] as const;
export const SCHEMA_QUERY_KEY = ['schema'] as const;
export const overviewQueryKey = (sourceId: SourceId): readonly string[] => ['overview', sourceId];
export const nodeListQueryKey = (sourceId: SourceId): readonly string[] => ['nodes', sourceId];
export const nodeQueryKey = (sourceId: SourceId, nodeId: NodeId): readonly string[] => ['node', sourceId, nodeId];

export interface RefreshResult {
  /**
   * `refreshed`: every selected root was refetched. `partial`: no request failed but some roots were not merged (see
   * `skippedRoots`). `skipped`: no active source. `aborted`: the source changed mid-run. `failed`: at least one root
   * did not refetch.
   */
  status: 'refreshed' | 'partial' | 'failed' | 'skipped' | 'aborted';
  refreshed: string[];
  /** Roots left out of the merge: over the visible hard cap, or not reconstructible from their stored parameters. */
  skippedRoots: string[];
  failed: UiError[];
  added: number;
  removed: number;
  /** New nodes are at least `RELAYOUT_FRACTION` of the loaded graph: offer a "Re-layout". */
  relayoutSuggested: boolean;
  /** What `LayoutEngine.place` returned for the new nodes (the canvas applies it to its position book). */
  placed: ReadonlyMap<NodeId, XY>;
  layoutError?: UiError;
}

export interface RefresherDeps {
  store: GraphStore;
  api: GraphApi;
  invalidator: QueryInvalidator;
  /** Wall clock for `lastFetchedAt`. */
  now?: () => number;
}

export interface RefreshOptions {
  /** Wall clock for this run's `lastFetchedAt`; overrides the one the refresher was created with. */
  now?: () => number;
}

export interface Refresher {
  /** Concurrent calls within one epoch share a single run (the first caller's `now` decides that run's clock). */
  refreshRoots(opts?: RefreshOptions): Promise<RefreshResult>;
}

const asNumber = (v: unknown): number | undefined => (typeof v === 'number' ? v : undefined);
const asString = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
const asList = (v: unknown): string[] | undefined => {
  if (!Array.isArray(v)) return undefined;
  const list = v.filter((x): x is string => typeof x === 'string');
  return list.length > 0 ? list : undefined;
};

/** Overview first, then the root holding the selected node, then the most recently used roots; at most 12 in all. */
export function selectRefreshRoots(s: GraphStoreState): RootRecord[] {
  const byKey = new Map(Object.values(s.roots).map((r) => [r.key, r]));
  const out: RootRecord[] = [];
  const add = (r: RootRecord | undefined): void => {
    if (r !== undefined && !out.includes(r)) out.push(r);
  };
  add(byKey.get('overview'));
  const selected = s.selectedId !== null ? s.nodes[s.selectedId] : undefined;
  add(selected?.owners.map((o) => byKey.get(o)).find((r) => r !== undefined));
  const recent = [...byKey.values()]
    .filter((r) => !out.includes(r))
    .sort((a, b) => b.lastUsed - a.lastUsed || (a.key < b.key ? -1 : 1))
    .slice(0, REFRESH_RECENT_ROOTS);
  for (const r of recent) add(r);
  return out.slice(0, REFRESH_MAX_ROOTS);
}

/** Re-issue the request a root was loaded with (first page, same parameters). `undefined`: not reconstructible. */
function loadRoot(api: GraphApi, sourceId: SourceId, rec: RootRecord, signal: AbortSignal): Promise<GraphWindow> | undefined {
  const p = rec.params;
  switch (rec.kind) {
    case 'overview': {
      const kinds = asList(p['kinds']);
      return api.getOverview(sourceId, { limit: asNumber(p['limit']) ?? OVERVIEW_PAGE_SIZE, ...(kinds !== undefined && { kinds }) }, { signal });
    }
    case 'members': {
      const nodeId = asString(p['nodeId']);
      if (nodeId === undefined) return undefined;
      return api.getCommunityMembers(sourceId, nodeId, { limit: asNumber(p['limit']) ?? MEMBERS_PAGE_SIZE }, { signal });
    }
    case 'neighbourhood': {
      const nodeId = asString(p['nodeId']);
      if (nodeId === undefined) return undefined;
      const rels = asList(p['rels']);
      const kinds = asList(p['kinds']);
      const depth = p['depth'] === 2 || p['depth'] === 3 ? p['depth'] : 1;
      const direction = p['direction'] === 'in' || p['direction'] === 'out' ? p['direction'] : 'both';
      return api.getNeighbourhood(
        sourceId,
        nodeId,
        {
          depth,
          direction,
          maxNodes: asNumber(p['maxNodes']) ?? DEFAULT_MAX_NODES,
          maxPerNode: asNumber(p['maxPerNode']) ?? DEFAULT_MAX_PER_NODE,
          ...(rels !== undefined && { rels }),
          ...(kinds !== undefined && { kinds }),
        },
        { signal },
      );
    }
  }
}

/**
 * Nodes already in the store keep the position they have: the server's seed `x` / `y` of a refetched window must not
 * move anything the user (or the layout) has already placed.
 */
function keepPositions(win: GraphWindow, loaded: Readonly<Record<NodeId, StoredNode>>): GraphWindow {
  let changed = false;
  const nodes = win.nodes.map((n) => {
    const prev = loaded[n.id];
    if (prev === undefined || (prev.x === n.x && prev.y === n.y)) return n;
    changed = true;
    const kept: WireNode = { ...n };
    delete kept.x;
    delete kept.y;
    if (prev.x !== undefined) kept.x = prev.x;
    if (prev.y !== undefined) kept.y = prev.y;
    return kept;
  });
  return changed ? { ...win, nodes } : win;
}

/** Trace an error that has no UI path left (the store's own error / banner path is what threw). */
function trace(what: string, error: unknown): void {
  console.warn(`graph-explorer: ${what}`, error);
}

export function createRefresher(deps: RefresherDeps): Refresher {
  const { store, api, invalidator } = deps;
  const defaultNow = deps.now ?? Date.now;
  let inFlight: { epoch: number; promise: Promise<RefreshResult> } | null = null;

  const run = async (now: () => number): Promise<RefreshResult> => {
    const s0 = store.getState();
    const sourceId = s0.activeSourceId;
    const empty: RefreshResult = { status: 'skipped', refreshed: [], skippedRoots: [], failed: [], added: 0, removed: 0, relayoutSuggested: false, placed: new Map() };
    if (sourceId === null) return empty;
    const epoch = s0.epoch;
    const current = (): boolean => store.getState().epoch === epoch;
    const ctrl = new AbortController();
    const unsubscribe = store.subscribe((s) => {
      if (s.epoch !== epoch) ctrl.abort();
    });
    const limiter = createLimiter(REFRESH_CONCURRENCY);
    const loadedBefore = new Set(Object.keys(s0.nodes));
    const incoming = new Map<NodeId, WireNode>();
    const refreshed: string[] = [];
    const skippedRoots: string[] = [];
    const failed: UiError[] = [];
    const record = (e: unknown): void => {
      const err = toUiError(e);
      if (err.code !== 'E_ABORTED') failed.push(err);
    };

    s0.setRefreshing(true);
    try {
      const invalidatedNodes = new Set<NodeId>();
      /** `getNode` of whatever is selected NOW; a node already invalidated in this run is not invalidated twice. */
      const invalidateSelected = async (): Promise<void> => {
        const selected = store.getState().selectedId;
        if (selected === null || invalidatedNodes.has(selected)) return;
        invalidatedNodes.add(selected);
        await invalidator.invalidateQueries({ queryKey: nodeQueryKey(sourceId, selected) });
      };
      const invalidate = async (): Promise<void> => {
        await Promise.all([
          invalidator.invalidateQueries({ queryKey: SOURCES_QUERY_KEY }),
          invalidator.invalidateQueries({ queryKey: SCHEMA_QUERY_KEY }),
          invalidator.invalidateQueries({ queryKey: overviewQueryKey(sourceId) }),
          invalidator.invalidateQueries({ queryKey: nodeListQueryKey(sourceId) }),
          invalidateSelected(),
        ]);
      };

      const refreshOne = async (rec: RootRecord): Promise<void> => {
        const seq = store.getState().nextSeq();
        const request = loadRoot(api, sourceId, rec, ctrl.signal);
        if (request === undefined) {
          skippedRoots.push(rec.key);
          return;
        }
        const win = await request;
        if (!current() || ctrl.signal.aborted) return;
        const st = store.getState();
        const fresh = win.nodes.filter((n) => st.nodes[n.id] === undefined);
        if (fresh.length > 0 && selectVisibleGraph(st).nodes.length + fresh.length > VISIBLE_HARD_CAP) {
          st.pushBanner({
            id: 'cap',
            kind: 'info',
            severity: 'error',
            text: `Cannot add ${formatCount(fresh.length)} nodes: the view would exceed ${formatCount(VISIBLE_HARD_CAP)} nodes. Collapse something first.`,
            dismissible: true,
          });
          skippedRoots.push(rec.key);
          return;
        }
        const priorVisible = selectVisibleGraph(st).nodes.map((n) => n.id);
        st.reconcileRoot(rec.key, keepPositions(win, st.nodes), seq);
        const reconciled = store.getState();
        // A guarded reconcile ignores a response older than what the root already holds (an expansion that raced this
        // refresh landed a newer seq): then this refresh merged nothing and added nothing.
        if (reconciled.roots[rec.key]?.seq !== seq) return;
        refreshed.push(rec.key);
        const added = fresh.filter((n) => reconciled.nodes[n.id]?.seq === seq);
        for (const n of added) incoming.set(n.id, n);
        if (added.length > 0) {
          const inWindow = new Set(win.nodes.map((n) => n.id));
          await revealNewEdges(store, added.map((n) => n.id), priorVisible.filter((id) => !inWindow.has(id)));
        }
      };

      const guarded = async (task: () => Promise<void>): Promise<void> => {
        try {
          await task();
        } catch (e) {
          record(e);
        }
      };
      await Promise.all([
        guarded(invalidate),
        ...selectRefreshRoots(s0).map((rec) => guarded(() => limiter.run(() => refreshOne(rec), ctrl.signal))),
      ]);
      if (!current()) return { ...empty, status: 'aborted' };
      await guarded(invalidateSelected);

      const st = store.getState();
      const removed = [...loadedBefore].filter((id) => st.nodes[id] === undefined).length;
      const fraction = loadedBefore.size === 0 ? 1 : incoming.size / loadedBefore.size;
      let placed: ReadonlyMap<NodeId, XY> = new Map();
      let layoutError: UiError | undefined;
      if (incoming.size > 0) {
        const ids = new Set(incoming.keys());
        try {
          placed = await st.layoutEngine.place({
            incoming: [...incoming.values()],
            edges: Object.values(st.edges).filter((e) => ids.has(e.source) || ids.has(e.target)),
            pinned: new Map(Object.entries(st.pinned)),
            signal: ctrl.signal,
            budgetMs: PLACE_BUDGET_MS,
            animate: false,
          });
        } catch (e) {
          layoutError = toUiError(e);
          if (current()) store.getState().announce('Could not position the new nodes', 'assertive');
        }
      }
      if (!current()) return { ...empty, status: 'aborted' };

      const status: RefreshResult['status'] = failed.length > 0 ? 'failed' : skippedRoots.length > 0 ? 'partial' : 'refreshed';
      const result: RefreshResult = {
        status,
        refreshed,
        skippedRoots,
        failed,
        added: incoming.size,
        removed,
        relayoutSuggested: incoming.size > 0 && fraction >= RELAYOUT_FRACTION,
        placed,
        ...(layoutError !== undefined && { layoutError }),
      };
      const cur = store.getState();
      const retry = async (): Promise<void> => {
        await refreshRoots({ now });
      };
      if (status === 'refreshed') {
        cur.markFetched(now());
        cur.reportRecovered('refresh');
        cur.announce(`Refreshed: ${formatCount(result.added)} nodes added, ${formatCount(removed)} removed`);
      } else if (status === 'partial') {
        // Not a fresh fetch of the whole graph: `lastFetchedAt` stays, and the announcement says what was left out.
        cur.announce(
          `Refreshed ${formatCount(refreshed.length)} of ${formatCount(refreshed.length + skippedRoots.length)} views: ${formatCount(skippedRoots.length)} not updated`,
          'assertive',
        );
      } else {
        const first = failed[0] as UiError;
        cur.reportFailure('refresh', first, retry);
      }
      return result;
    } catch (e) {
      // Not a root or invalidation failure (those are recorded above): a bug in a store action. Surface it.
      if (current()) {
        try {
          store.getState().reportFailure('refresh', e, async () => {
            await refreshRoots({ now });
          });
        } catch (reportError) {
          trace('could not report a refresh failure', reportError);
        }
      }
      return { ...empty, status: 'failed', failed: [toUiError(e)] };
    } finally {
      unsubscribe();
      if (current()) {
        try {
          store.getState().setRefreshing(false);
        } catch (clearError) {
          trace('could not clear the refreshing flag', clearError);
        }
      }
    }
  };

  const refreshRoots = (opts: RefreshOptions = {}): Promise<RefreshResult> => {
    const epoch = store.getState().epoch;
    if (inFlight !== null && inFlight.epoch === epoch) return inFlight.promise;
    const entry = { epoch, promise: run(opts.now ?? defaultNow) };
    inFlight = entry;
    // `run` reports its own failures and does not reject; if a store action it relies on throws anyway, trace it so
    // the settle handler (which frees the single-flight slot) can never leave an unhandled rejection behind.
    const settled = (): void => {
      if (inFlight === entry) inFlight = null;
    };
    entry.promise.then(settled, (e: unknown) => {
      settled();
      trace('a refresh run rejected', e);
    });
    return entry.promise;
  };

  return { refreshRoots };
}
