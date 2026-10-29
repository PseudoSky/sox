/**
 * The graph store (UI-SPEC-states section 1): one zustand vanilla store holding the merged, windowed graph, the
 * selection/filter/view slices, the status slices that G-10 writes and G-9 renders, and the async actions that talk to
 * the API through an injected `GraphApi`.
 *
 * Request discipline:
 *  - every request takes `seq = ++seqCounter` at ISSUE time; merges are last-writer-wins by seq (merge.ts);
 *  - `setSource` bumps `epoch` and aborts every in-flight request; anything that comes back tagged with an older
 *    epoch is discarded, so a slow response from the previous source can never change state (9ff9ba0e AC-UI43);
 *  - at most `MAX_CONCURRENT_WINDOW_REQUESTS` window / edges-between requests run at once (AC-UI43);
 *  - a newer request for the same root key aborts the older one;
 *  - an exhausted `E_NETWORK` becomes the `offline` banner whose Retry re-issues the failed requests (AC-UI40).
 */
import type { EdgeId, FrontierStub, GraphWindow, NodeId, SourceId, SourceInfo, WireEdge } from '@adhd/sox-graph-source/wire';
import { createStore, type StoreApi } from 'zustand/vanilla';
import { isUiError, toUiError, type UiError } from '../api/errors';
import type { GraphApi } from '../api/graph-api';
import { NoopLayoutEngine, type LayoutEngine, type XY } from './layout-engine';
import {
  ANNOUNCE_MIN_INTERVAL_MS,
  DEFAULT_MAX_NODES,
  DEFAULT_MAX_PER_NODE,
  MAX_CONCURRENT_WINDOW_REQUESTS,
  MAX_IDS_PER_EDGE_QUERY,
  MEMBERS_PAGE_SIZE,
  OVERVIEW_PAGE_SIZE,
  VISIBLE_HARD_CAP,
  VISIBLE_SOFT_CAP,
} from './limits';
import { createLimiter } from './limiter';
import {
  collapseData,
  emptyGraphData,
  expansionsOwning,
  membersRootKey,
  mergeEdgesData,
  mergeWindowData,
  reconcileData,
  touchExpansion,
  withExpansion,
} from './merge';
import {
  DERIVED_BANNER_IDS,
  deriveWindowBanners,
  deriveWindowMeta,
  formatCount,
  selectServerFilters,
  selectVisibleGraph,
  sortBanners,
} from './selectors';
import type {
  Banner,
  CameraState,
  ExpandOptions,
  GraphData,
  GraphStoreState,
  RootKey,
  RootKind,
  RootSpec,
  StoredNode,
  ViewMode,
} from './types';

export interface GraphStoreActions {
  // ---- source / data ----
  /** Switch source (or clear with null): abort in flight, clear the graph, reset filters, load schema + overview. */
  setSource(id: SourceId | null, info?: SourceInfo): Promise<void>;
  loadOverview(cursor?: string): Promise<void>;
  loadMoreOverview(): Promise<void>;
  mergeWindow(win: GraphWindow, root: RootSpec, seq: number): void;
  reconcileRoot(key: RootKey, win: GraphWindow, seq: number): void;
  expandCommunity(id: NodeId): Promise<void>;
  loadMoreMembers(id: NodeId): Promise<void>;
  collapseCommunity(id: NodeId): void;
  expandNeighbourhood(id: NodeId, opts?: Partial<ExpandOptions> & { cursor?: string }): Promise<void>;
  pageStub(stub: FrontierStub & { root?: RootKey }): Promise<void>;
  revealEdgesBetween(fromIds: readonly NodeId[], toIds: readonly NodeId[]): Promise<void>;
  evictLru(): NodeId | null;
  /** Take the next request sequence number (also used by the refresh code, which issues its own requests). */
  nextSeq(): number;
  // ---- selection ----
  select(id: NodeId | null): void;
  selectEdge(id: EdgeId | null): void;
  hover(id: NodeId | null): void;
  focus(id: NodeId | null): void;
  pin(id: NodeId, pos: XY | null): void;
  // ---- filters / view ----
  toggleKind(kind: string): void;
  toggleRel(rel: string): void;
  soloKind(kind: string): void;
  resetFilters(): void;
  /** Replace both filters at once (URL restore). Values are de-duplicated and sorted. */
  setFilters(hiddenKinds: readonly string[], hiddenRels: readonly string[]): void;
  setApplyFiltersToServer(on: boolean): void;
  setSearchQuery(q: string): void;
  setCamera(c: CameraState): void;
  setView(v: ViewMode): void;
  setInspectorOpen(open: boolean): void;
  setRailOpen(open: boolean): void;
  setWebGl2Available(ok: boolean): void;
  setLayoutEngine(engine: LayoutEngine): void;
  // ---- status slices ----
  markFetched(t: number): void;
  markProbed(t: number): void;
  setRefreshing(on: boolean): void;
  pushBanner(b: Banner): void;
  dismissBanner(id: string): void;
  runBannerAction(id: string, action: string): Promise<void>;
  announce(text: string, politeness?: 'polite' | 'assertive'): void;
  clearError(scope: string): void;
  /** Re-issue the requests that failed with a retryable error (the offline banner's Retry). */
  retryFailed(): Promise<void>;
  /**
   * Report a failure that happened outside the store (the source list): records the error, raises the `offline` banner
   * for `E_NETWORK` and a `source-unavailable` banner for every other error, and registers `retry` for the Retry action.
   */
  reportFailure(scope: string, error: unknown, retry: () => Promise<void>): void;
  /** The counterpart of `reportFailure`: the work succeeded, so its error, retry and banners go away. */
  reportRecovered(scope: string): void;
}

export type GraphStoreValue = GraphStoreState & GraphStoreActions;
export type GraphStore = StoreApi<GraphStoreValue>;

export interface GraphStoreDeps {
  api: GraphApi;
  layoutEngine?: LayoutEngine;
  /** Wall clock for status timestamps only (never used by merges). */
  now?: () => number;
  windowConcurrency?: number;
  /** Byte budget per side of a `getEdgesBetween` query; unlimited when omitted (see `EDGE_QUERY_BYTE_BUDGET`). */
  edgeQueryByteBudget?: number;
}

export const DEFAULT_CAMERA: CameraState = { x: 0.5, y: 0.5, ratio: 1, angle: 0 };

export function pickGraphData(s: GraphData): GraphData {
  return {
    nodes: s.nodes,
    edges: s.edges,
    externalEdges: s.externalEdges,
    edgesBetweenTruncated: s.edgesBetweenTruncated,
    stubs: s.stubs,
    stubSeq: s.stubSeq,
    roots: s.roots,
    expansions: s.expansions,
  };
}

const encodedBytes = (id: string): number => encodeURIComponent(id).length;

/**
 * Split `ids` into runs of at most `maxCount` ids whose comma-joined, percent-encoded length also stays within
 * `maxBytes`. The byte budget defaults to unlimited, so the count alone decides until a caller supplies one; a single
 * id larger than the budget still travels alone rather than being dropped.
 */
export function chunkIds(
  ids: readonly string[],
  maxCount: number,
  maxBytes: number = Number.POSITIVE_INFINITY,
): string[][] {
  const out: string[][] = [];
  let run: string[] = [];
  let bytes = 0;
  for (const id of ids) {
    const cost = encodedBytes(id) + (run.length > 0 ? 1 : 0);
    if (run.length > 0 && (run.length >= maxCount || bytes + cost > maxBytes)) {
      out.push(run);
      run = [];
      bytes = 0;
    }
    bytes += encodedBytes(id) + (run.length > 0 ? 1 : 0);
    run.push(id);
  }
  if (run.length > 0) out.push(run);
  return out;
}

const sortedUnique = (xs: readonly string[]): string[] => [...new Set(xs)].sort();

export function neighbourhoodRootKey(nodeId: NodeId, o: Pick<ExpandOptions, 'depth' | 'direction' | 'rels' | 'kinds'>): RootKey {
  return `nbr:${nodeId}:${o.depth}:${o.direction}:${(o.rels ?? []).join(',')}:${(o.kinds ?? []).join(',')}`;
}

function initialState(layoutEngine: LayoutEngine): GraphStoreState {
  return {
    ...emptyGraphData(),
    activeSourceId: null,
    activeSource: null,
    schema: null,
    epoch: 0,
    seqCounter: 0,
    windowMeta: { truncated: false, watermark: null },
    selectedId: null,
    selectedEdgeId: null,
    hoveredId: null,
    keyboardFocusId: null,
    ghostNode: null,
    pinned: {},
    hiddenKinds: [],
    hiddenRels: [],
    applyFiltersToServer: true,
    searchQuery: '',
    view: 'graph',
    inspectorOpen: false,
    railOpen: true,
    camera: DEFAULT_CAMERA,
    webgl2Available: null,
    lastFetchedAt: null,
    refreshing: false,
    lastProbedAt: null,
    banners: [],
    dismissedBanners: {},
    announcements: [],
    layoutEngine,
    errors: {},
  };
}

/** A window request plus what to do with it once it has been merged. */
interface WindowJob {
  key: RootKey;
  spec: RootSpec;
  scope: string;
  load(signal: AbortSignal): Promise<GraphWindow>;
  /** Extra reducer applied in the same state update as the merge (e.g. recording an expansion). */
  apply?(data: GraphData, win: GraphWindow, seq: number): GraphData;
  /** Runs before the merge; return false to discard the window (the job then reports nothing). */
  admit?(win: GraphWindow): boolean;
  afterMerge?(win: GraphWindow): void;
}

export function createGraphStore(deps: GraphStoreDeps): GraphStore {
  const { api } = deps;
  const now = deps.now ?? Date.now;
  const limiter = createLimiter(deps.windowConcurrency ?? MAX_CONCURRENT_WINDOW_REQUESTS);

  let epochController = new AbortController();
  const rootControllers = new Map<RootKey, AbortController>();
  const failedOps = new Map<string, () => Promise<void>>();
  let announceCounter = 0;
  let lastPoliteAt = Number.NEGATIVE_INFINITY;
  let lastEvicted: NodeId | null = null;

  return createStore<GraphStoreValue>()((set, get) => {
    /** Apply a change, then recompute the derived window metadata and banners (functions of state only). */
    const update = (fn: (s: GraphStoreValue) => Partial<GraphStoreState>): void => {
      set((s) => {
        const patch = fn(s);
        const next = { ...s, ...patch };
        const windowMeta = deriveWindowMeta(next.roots);
        const eventBanners = next.banners.filter((b) => !DERIVED_BANNER_IDS.includes(b.id));
        const derived = deriveWindowBanners({ ...next, windowMeta }).filter(
          (b) => next.dismissedBanners[b.id] !== b.text,
        );
        return { ...patch, windowMeta, banners: sortBanners([...eventBanners, ...derived]) };
      });
    };

    const nextSeq = (): number => {
      const seq = get().seqCounter + 1;
      set({ seqCounter: seq });
      return seq;
    };

    const clearError = (scope: string): void => {
      if (get().errors[scope] === undefined) return;
      update((s) => {
        const errors = { ...s.errors };
        delete errors[scope];
        return { errors };
      });
    };

    const pushBanner = (b: Banner): void => {
      update((s) => ({ banners: [...s.banners.filter((x) => x.id !== b.id), b] }));
    };

    const removeBanner = (id: string): void => {
      if (!get().banners.some((b) => b.id === id)) return;
      update((s) => ({ banners: s.banners.filter((b) => b.id !== id) }));
    };

    const announce = (text: string, politeness: 'polite' | 'assertive' = 'polite'): void => {
      const t = now();
      if (politeness === 'polite') {
        if (t - lastPoliteAt < ANNOUNCE_MIN_INTERVAL_MS) return;
        lastPoliteAt = t;
      }
      announceCounter++;
      update((s) => ({
        announcements: [...s.announcements, { id: `a${announceCounter}`, text, politeness, at: t }].slice(-20),
      }));
    };

    /** Record a failed call: ignore aborts, remember retryable work, raise the matching banner. */
    const fail = (scope: string, e: unknown, retry?: () => Promise<void>, forceBanner = false): void => {
      const err: UiError = isUiError(e) ? e : toUiError(e);
      if (err.code === 'E_ABORTED') return;
      update((s) => ({ errors: { ...s.errors, [scope]: err } }));
      if (retry !== undefined && (err.retryable || forceBanner)) failedOps.set(scope, retry);
      if (err.code === 'E_NETWORK') {
        pushBanner({
          id: 'offline',
          kind: 'offline',
          severity: 'error',
          text: 'Cannot reach the server',
          actions: [{ id: 'retry', label: 'Retry' }],
          dismissible: false,
        });
      } else if (err.code === 'E_SOURCE_UNAVAILABLE' || err.code === 'E_SOURCE_BUSY' || forceBanner) {
        pushBanner({
          id: 'source-unavailable',
          kind: 'source-unavailable',
          severity: 'error',
          text: err.message,
          actions: [{ id: 'retry', label: 'Retry' }],
          dismissible: true,
        });
      }
    };

    const succeed = (scope: string): void => {
      failedOps.delete(scope);
      clearError(scope);
      if (failedOps.size === 0) {
        removeBanner('offline');
        removeBanner('source-unavailable');
      }
    };

    const protectedIds = (s: GraphStoreState): Set<NodeId> => {
      const ids = new Set<NodeId>(Object.keys(s.pinned));
      if (s.selectedId !== null) ids.add(s.selectedId);
      return ids;
    };

    const visibleCount = (): number => selectVisibleGraph(get()).nodes.length;

    /**
     * Expansions that eviction must not collapse: those owning the selected node or a pinned node, an expanded
     * community that is itself selected, and `extra` (the expansion whose window is being admitted).
     */
    const evictionKeep = (s: GraphStoreState, extra: ReadonlySet<NodeId>): Set<NodeId> => {
      const keep = new Set<NodeId>(extra);
      const data = pickGraphData(s);
      for (const id of protectedIds(s)) {
        for (const c of expansionsOwning(data, id)) keep.add(c);
        if (s.expansions[id] !== undefined) keep.add(id);
      }
      return keep;
    };

    const evictOne = (extra: ReadonlySet<NodeId>): NodeId | null => {
      const s = get();
      const keep = evictionKeep(s, extra);
      const candidates = Object.entries(s.expansions)
        .filter(([id]) => !keep.has(id))
        .sort(([ia, a], [ib, b]) => a.touched - b.touched || (ia < ib ? -1 : 1));
      const first = candidates[0];
      if (first === undefined) return null;
      const [id] = first;
      const label = s.nodes[id]?.label ?? id;
      collapse(id);
      lastEvicted = id;
      pushBanner({
        id: 'evicted',
        kind: 'evicted',
        severity: 'info',
        text: `Collapsed ${label} to stay under the node limit`,
        actions: [{ id: 'undo', label: 'Undo' }],
        dismissible: true,
      });
      announce(`Collapsed ${label} to stay under the node limit. Undo available.`);
      return id;
    };

    const evictLru = (): NodeId | null => evictOne(new Set());

    const collapse = (id: NodeId): void => {
      update((s) => ({ ...collapseData(pickGraphData(s), id, protectedIds(s)) }));
    };

    /**
     * Admission control for a window of `incoming` NEW nodes: above the soft cap the least recently used expansion
     * is collapsed (with an Undo); above the hard cap the window is refused with a banner (the pipeline discards it).
     */
    const admitIncoming = (win: GraphWindow, spec: RootSpec): boolean => {
      const s = get();
      const incoming = win.nodes.filter((n) => s.nodes[n.id] === undefined).length;
      if (incoming === 0) return true;
      if (visibleCount() + incoming > VISIBLE_HARD_CAP) {
        pushBanner({
          id: 'cap',
          kind: 'info',
          severity: 'error',
          text: `Cannot add ${formatCount(incoming)} nodes: the view would exceed ${formatCount(VISIBLE_HARD_CAP)} nodes. Collapse something first.`,
          dismissible: true,
        });
        return false;
      }
      // The community whose own members are being admitted is never the one that makes room for them.
      const admitting = new Set<NodeId>(spec.kind === 'members' ? [String(spec.params['nodeId'] ?? '')] : []);
      while (visibleCount() + incoming > VISIBLE_SOFT_CAP) {
        if (evictOne(admitting) === null) break;
      }
      return true;
    };

    const activeRels = (s: GraphStoreState): string[] | undefined => {
      if (s.hiddenRels.length === 0 || s.schema === null) return undefined;
      const hidden = new Set(s.hiddenRels);
      return s.schema.rels.map((r) => r.rel).filter((r) => !hidden.has(r));
    };

    const revealEdgesBetween = async (fromIds: readonly NodeId[], toIds: readonly NodeId[]): Promise<void> => {
      const start = get();
      const sourceId = start.activeSourceId;
      if (sourceId === null) return;
      const real = (ids: readonly NodeId[]): NodeId[] => sortedUnique(ids).filter((id) => {
        const n = start.nodes[id];
        return n !== undefined && n.meta === undefined;
      });
      const from = real(fromIds);
      const fromSet = new Set(from);
      const to = real(toIds).filter((id) => !fromSet.has(id));
      if (from.length === 0 || to.length === 0) return;
      const epoch = start.epoch;
      const signal = epochController.signal;
      const seq = nextSeq();
      const rels = activeRels(start);
      const pairs: Array<[NodeId[], NodeId[]]> = [];
      const budget = deps.edgeQueryByteBudget;
      for (const f of chunkIds(from, MAX_IDS_PER_EDGE_QUERY, budget)) {
        for (const t of chunkIds(to, MAX_IDS_PER_EDGE_QUERY, budget)) pairs.push([f, t]);
      }
      const run = async (): Promise<void> => {
        try {
          const results = await Promise.all(
            pairs.map(([f, t]) => limiter.run(() => api.getEdgesBetween(sourceId, f, t, rels, { signal }), signal)),
          );
          if (get().epoch !== epoch) return;
          const edges: WireEdge[] = results.flatMap((r) => r.edges);
          const truncated = results.some((r) => r.truncated);
          update((s) => ({ ...mergeEdgesData(pickGraphData(s), edges, seq, truncated) }));
          succeed('edges-between');
        } catch (e) {
          if (get().epoch !== epoch) return;
          fail('edges-between', e, run);
        }
      };
      await run();
    };

    /** The one pipeline every window request goes through. */
    const runWindowJob = async (job: WindowJob): Promise<void> => {
      const epoch = get().epoch;
      const sourceId = get().activeSourceId;
      if (sourceId === null) return;
      const seq = nextSeq();
      const ctrl = new AbortController();
      const forward = (): void => ctrl.abort();
      epochController.signal.addEventListener('abort', forward, { once: true });
      rootControllers.get(job.key)?.abort();
      rootControllers.set(job.key, ctrl);
      const retry = (): Promise<void> => runWindowJob(job);
      try {
        const win = await limiter.run(() => job.load(ctrl.signal), ctrl.signal);
        if (get().epoch !== epoch || ctrl.signal.aborted) return;
        if (job.admit !== undefined && !job.admit(win)) return;
        const before = get();
        const priorVisible = selectVisibleGraph(before).nodes.map((n) => n.id);
        const priorIds = new Set(Object.keys(before.nodes));
        update((s) => {
          let data = mergeWindowData(pickGraphData(s), win, job.spec, seq);
          if (job.apply !== undefined) data = job.apply(data, win, seq);
          return { ...data };
        });
        succeed(job.scope);
        const winIds = new Set(win.nodes.map((n) => n.id));
        const newIds = win.nodes.map((n) => n.id).filter((id) => !priorIds.has(id));
        job.afterMerge?.(win);
        if (newIds.length > 0) {
          await revealEdgesBetween(newIds, priorVisible.filter((id) => !winIds.has(id)));
        }
      } catch (e) {
        if (get().epoch !== epoch) return;
        fail(job.scope, e, retry);
      } finally {
        epochController.signal.removeEventListener('abort', forward);
        if (rootControllers.get(job.key) === ctrl) rootControllers.delete(job.key);
      }
    };

    const overviewKinds = (s: GraphStoreState): string[] | undefined => {
      // `kinds` narrows only the top-N fallback of sources WITHOUT communities; the server ignores it otherwise.
      if (s.activeSource === null || s.activeSource.capabilities.communities || s.schema === null) return undefined;
      return selectServerFilters(s).kinds;
    };

    const loadOverview = async (cursor?: string): Promise<void> => {
      const s = get();
      const sourceId = s.activeSourceId;
      if (sourceId === null) return;
      const kinds = overviewKinds(s);
      const spec: RootSpec = {
        key: 'overview',
        kind: 'overview',
        params: { limit: OVERVIEW_PAGE_SIZE, ...(kinds !== undefined && { kinds }) },
      };
      await runWindowJob({
        key: 'overview',
        scope: 'overview',
        spec,
        admit: (win) => admitIncoming(win, spec),
        load: (signal) =>
          api.getOverview(
            sourceId,
            { limit: OVERVIEW_PAGE_SIZE, ...(kinds !== undefined && { kinds }), ...(cursor !== undefined && { cursor }) },
            { signal },
          ),
        afterMerge: (win) => {
          markFetched(now());
          announce(`Loaded ${formatCount(win.nodes.length)} ${win.truncated ? 'items, more available' : 'items'}`);
        },
      });
    };

    const markFetched = (t: number): void => set({ lastFetchedAt: t });

    const loadSchema = async (): Promise<void> => {
      const sourceId = get().activeSourceId;
      if (sourceId === null) return;
      const epoch = get().epoch;
      const signal = epochController.signal;
      const run = async (): Promise<void> => {
        try {
          const schema = await api.getSchema(sourceId, { signal });
          if (get().epoch !== epoch) return;
          update(() => ({ schema }));
          succeed('schema');
        } catch (e) {
          if (get().epoch !== epoch) return;
          fail('schema', e, run);
        }
      };
      await run();
    };

    const expandCommunity = async (id: NodeId): Promise<void> => {
      const s = get();
      const sourceId = s.activeSourceId;
      if (sourceId === null || s.expansions[id] !== undefined) return;
      const key = membersRootKey(id);
      const spec: RootSpec = { key, kind: 'members', params: { nodeId: id, limit: MEMBERS_PAGE_SIZE } };
      await runWindowJob({
        key,
        scope: `root:${key}`,
        spec,
        load: (signal) => api.getCommunityMembers(sourceId, id, { limit: MEMBERS_PAGE_SIZE }, { signal }),
        admit: (win) => admitIncoming(win, spec),
        apply: (data, win, seq) =>
          withExpansion(data, id, win.nodes.map((n) => n.id), win.next, seq),
        afterMerge: (win) => {
          const label = get().nodes[id]?.label ?? id;
          announce(`Expanded ${label}: ${formatCount(win.nodes.length)} members added`);
        },
      });
    };

    const loadMoreMembers = async (id: NodeId): Promise<void> => {
      const s = get();
      const sourceId = s.activeSourceId;
      const exp = s.expansions[id];
      if (sourceId === null || exp?.next === undefined) return;
      const cursor = exp.next;
      const key = membersRootKey(id);
      const spec: RootSpec = { key, kind: 'members', params: { nodeId: id, limit: MEMBERS_PAGE_SIZE } };
      await runWindowJob({
        key,
        scope: `root:${key}`,
        spec,
        load: (signal) => api.getCommunityMembers(sourceId, id, { limit: MEMBERS_PAGE_SIZE, cursor }, { signal }),
        admit: (win) => admitIncoming(win, spec),
        apply: (data, win, seq) => withExpansion(data, id, win.nodes.map((n) => n.id), win.next, seq),
      });
    };

    const expandNeighbourhood = async (
      id: NodeId,
      opts: Partial<ExpandOptions> & { cursor?: string } = {},
    ): Promise<void> => {
      const s = get();
      const sourceId = s.activeSourceId;
      if (sourceId === null) return;
      const server = selectServerFilters(s);
      const options: ExpandOptions = {
        depth: opts.depth ?? 1,
        direction: opts.direction ?? 'both',
        ...((opts.rels ?? server.rels) !== undefined && { rels: opts.rels ?? server.rels }),
        ...((opts.kinds ?? server.kinds) !== undefined && { kinds: opts.kinds ?? server.kinds }),
        ...(opts.maxNodes !== undefined && { maxNodes: opts.maxNodes }),
      };
      const key = neighbourhoodRootKey(id, options);
      const maxNodes = options.maxNodes ?? DEFAULT_MAX_NODES;
      const spec: RootSpec = {
        key,
        kind: 'neighbourhood',
        params: {
          nodeId: id,
          depth: options.depth,
          direction: options.direction,
          rels: options.rels ?? [],
          kinds: options.kinds ?? [],
          maxNodes,
          maxPerNode: DEFAULT_MAX_PER_NODE,
        },
      };
      await runWindowJob({
        key,
        scope: `root:${key}`,
        spec,
        load: (signal) =>
          api.getNeighbourhood(
            sourceId,
            id,
            {
              depth: options.depth,
              direction: options.direction,
              maxNodes,
              maxPerNode: DEFAULT_MAX_PER_NODE,
              ...(options.rels !== undefined && { rels: options.rels }),
              ...(options.kinds !== undefined && { kinds: options.kinds }),
              ...(opts.cursor !== undefined && { cursor: opts.cursor }),
            },
            { signal },
          ),
        admit: (win) => admitIncoming(win, spec),
        afterMerge: (win) => {
          const label = get().nodes[id]?.label ?? id;
          announce(`Loaded ${formatCount(win.nodes.length)} nodes around ${label}`);
        },
      });
    };

    const pageStub = async (stub: FrontierStub & { root?: RootKey }): Promise<void> => {
      const s = get();
      if (stub.next === undefined) return;
      const root = stub.root !== undefined ? s.roots[stub.root] : undefined;
      const p = root?.params ?? {};
      const asList = (v: unknown): string[] | undefined =>
        Array.isArray(v) && v.length > 0 ? v.filter((x): x is string => typeof x === 'string') : undefined;
      const depth = p['depth'] === 2 || p['depth'] === 3 ? p['depth'] : 1;
      const direction = p['direction'] === 'in' || p['direction'] === 'out' ? p['direction'] : stub.direction;
      const rels = asList(p['rels']);
      const kinds = asList(p['kinds']);
      await expandNeighbourhood(stub.anchor, {
        depth,
        direction,
        cursor: stub.next,
        ...(rels !== undefined && { rels }),
        ...(kinds !== undefined && { kinds }),
        ...(typeof p['maxNodes'] === 'number' && { maxNodes: p['maxNodes'] }),
      });
    };

    const mergeWindow = (win: GraphWindow, root: RootSpec, seq: number): void => {
      update((s) => ({ ...mergeWindowData(pickGraphData(s), win, root, seq) }));
    };

    const reconcileRoot = (key: RootKey, win: GraphWindow, seq: number): void => {
      const existing = get().roots[key];
      const kind: RootKind =
        existing?.kind ?? (key === 'overview' ? 'overview' : key.startsWith('mem:') ? 'members' : 'neighbourhood');
      const spec: RootSpec = { key, kind, params: existing?.params ?? {} };
      update((s) => {
        const { data, removed } = reconcileData(pickGraphData(s), win, spec, seq);
        const ghost: StoredNode | undefined = removed.find((n) => n.id === s.selectedId);
        const stillThere = s.selectedId !== null && data.nodes[s.selectedId] !== undefined;
        return { ...data, ghostNode: ghost ?? (stillThere ? null : s.ghostNode) };
      });
    };

    const setSource = async (id: SourceId | null, info?: SourceInfo): Promise<void> => {
      epochController.abort();
      epochController = new AbortController();
      rootControllers.clear();
      failedOps.clear();
      lastEvicted = null;
      const prev = get();
      update(() => ({
        ...emptyGraphData(),
        activeSourceId: id,
        activeSource: info ?? null,
        schema: null,
        epoch: prev.epoch + 1,
        windowMeta: { truncated: false, watermark: null },
        selectedId: null,
        selectedEdgeId: null,
        hoveredId: null,
        keyboardFocusId: null,
        ghostNode: null,
        pinned: {},
        hiddenKinds: [],
        hiddenRels: [],
        inspectorOpen: false,
        banners: [],
        dismissedBanners: {},
        errors: {},
        refreshing: false,
        lastFetchedAt: null,
        lastProbedAt: null,
      }));
      if (id === null) return;
      await Promise.all([loadSchema(), loadOverview()]);
    };

    const toggleIn = (list: readonly string[], v: string): string[] =>
      list.includes(v) ? list.filter((x) => x !== v) : sortedUnique([...list, v]);

    return {
      ...initialState(deps.layoutEngine ?? new NoopLayoutEngine()),

      setSource,
      loadOverview,
      loadMoreOverview: async () => {
        const cursor = get().roots['overview']?.next;
        if (cursor !== undefined) await loadOverview(cursor);
      },
      mergeWindow,
      reconcileRoot,
      expandCommunity,
      loadMoreMembers,
      collapseCommunity: collapse,
      expandNeighbourhood,
      pageStub,
      revealEdgesBetween,
      evictLru,
      nextSeq,

      select: (id) => {
        const s = get();
        let data = pickGraphData(s);
        if (id !== null) {
          const seq = nextSeq();
          for (const c of expansionsOwning(data, id)) data = touchExpansion(data, c, seq);
        }
        update(() => ({
          ...data,
          selectedId: id,
          selectedEdgeId: null,
          ghostNode: id !== null && s.ghostNode?.id === id ? s.ghostNode : null,
          ...(id !== null && { inspectorOpen: true }),
        }));
      },
      selectEdge: (id) => update(() => ({ selectedEdgeId: id })),
      hover: (id) => set({ hoveredId: id }),
      focus: (id) => set({ keyboardFocusId: id }),
      pin: (id, pos) =>
        update((s) => {
          const pinned = { ...s.pinned };
          if (pos === null) delete pinned[id];
          else pinned[id] = pos;
          return { pinned };
        }),

      toggleKind: (kind) => update((s) => ({ hiddenKinds: toggleIn(s.hiddenKinds, kind) })),
      toggleRel: (rel) => update((s) => ({ hiddenRels: toggleIn(s.hiddenRels, rel) })),
      soloKind: (kind) =>
        update((s) => ({
          hiddenKinds: sortedUnique((s.schema?.kinds ?? []).map((k) => k.kind).filter((k) => k !== kind)),
        })),
      resetFilters: () => update(() => ({ hiddenKinds: [], hiddenRels: [] })),
      setFilters: (hiddenKinds, hiddenRels) =>
        update(() => ({ hiddenKinds: sortedUnique(hiddenKinds), hiddenRels: sortedUnique(hiddenRels) })),
      setApplyFiltersToServer: (on) => set({ applyFiltersToServer: on }),
      setSearchQuery: (q) => set({ searchQuery: q }),
      setCamera: (c) => set({ camera: c }),
      setView: (v) => {
        // Without WebGL2 there is no canvas to switch to.
        if (v === 'graph' && get().webgl2Available === false) return;
        set({ view: v });
      },
      setInspectorOpen: (open) => set({ inspectorOpen: open }),
      setRailOpen: (open) => set({ railOpen: open }),
      setWebGl2Available: (ok) => set(ok ? { webgl2Available: true } : { webgl2Available: false, view: 'table' }),
      setLayoutEngine: (engine) => set({ layoutEngine: engine }),

      markFetched,
      markProbed: (t) => set({ lastProbedAt: t }),
      setRefreshing: (on) => set({ refreshing: on }),
      pushBanner,
      dismissBanner: (id) =>
        update((s) => {
          const b = s.banners.find((x) => x.id === id);
          return {
            banners: s.banners.filter((x) => x.id !== id),
            dismissedBanners: b !== undefined ? { ...s.dismissedBanners, [id]: b.text } : s.dismissedBanners,
          };
        }),
      runBannerAction: async (id, action) => {
        if (action === 'retry') await get().retryFailed();
        else if (action === 'undo' && id === 'evicted' && lastEvicted !== null) {
          const target = lastEvicted;
          removeBanner('evicted');
          await expandCommunity(target);
        } else if (action === 'reset-filters') get().resetFilters();
      },
      announce,
      clearError,
      reportFailure: (scope, error, retry) => fail(scope, error, retry, true),
      reportRecovered: succeed,
      retryFailed: async () => {
        const ops = [...failedOps.values()];
        failedOps.clear();
        removeBanner('offline');
        removeBanner('source-unavailable');
        await Promise.all(ops.map((op) => op()));
      },
    };
  });
}

