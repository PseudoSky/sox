/**
 * The panels wired to the store and the data hooks, plus `createPanelSlots`, which packages them for the shell's
 * `slots` (header, banners, rail, inspector, statusBar, overlays). The pure views (SearchBox, NodeInspector, ...) take
 * the props of the components spec and know nothing about the store; everything stateful lives here.
 *
 * Work that belongs to the sibling items is injected, never reimplemented: `onRefresh` (G-10's `refreshRoots`),
 * `onCenterNode` (the canvas camera, G-8), and the canvas-owned status facts `lod` and `renderer`.
 */
import type { NodeId, SearchHit } from '@adhd/sox-graph-source/wire';
import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactElement } from 'react';
import { useShallow } from 'zustand/react/shallow';
import type { AppSlots } from '../app/GraphExplorerApp';
import { useTheme } from '../app/theme';
import { toUiError } from '../api/errors';
import { useNode, useNodeList, useSources } from '../api/hooks';
import { useGraphStore, useGraphStoreApi } from '../state/context';
import type { GraphStore } from '../state/store';
import {
  selectCanExpand,
  selectKindCounts,
  selectRelCounts,
  selectTruncationNotice,
  selectVisibleCounts,
  selectVisibleGraph,
} from '../state/selectors';
import { CommunityOverview } from './CommunityOverview';
import { FilterPanel } from './FilterPanel';
import { describeNode } from './format';
import { Legend } from './Legend';
import { NodeInspector } from './NodeInspector';
import { NodeTableView, type TableSortBy } from './NodeTableView';
import { SearchBox } from './SearchBox';
import { SourcePicker } from './SourcePicker';
import { BannerStack } from './status/BannerStack';
import { LiveAnnouncer } from './status/LiveAnnouncer';
import { RefreshControl } from './status/RefreshControl';
import { StatusBar } from './status/StatusBar';
import { createStyleBook, deriveKinds, deriveRels, type StyleBook } from './style-book';
import { ThemeToggle } from './ThemeToggle';
import { ViewToggle } from './ViewToggle';
import './panels.css';

export interface PanelOptions {
  /** G-10's `refreshRoots`. Without it the Refresh button is disabled. */
  onRefresh?: () => void | Promise<void>;
  /** Re-run the roots with the current filters; the FilterPanel button is absent without it. */
  onRefreshWithFilters?: () => void | Promise<void>;
  /** Move the camera onto a node (the canvas owns the camera). */
  onCenterNode?: (id: NodeId) => void;
  /** Second Esc in the search box: hand focus back to the canvas. */
  onReturnFocus?: () => void;
  /** Canvas-owned status facts. */
  lod?: 0 | 1 | 2 | 3;
  renderer?: string;
}

export function useStyleBook(): StyleBook {
  const schema = useGraphStore((s) => s.schema);
  return useMemo(() => createStyleBook(schema), [schema]);
}

// The keyboard-open signal crosses components (the table raises it, the inspector reacts), so it is a tiny external
// store: a counter the inspector reads. The inspector moves focus in an effect once the new node has committed, so no
// timer or animation frame is involved and nothing can fire after an unmount.
let inspectorFocusRequests = 0;
const inspectorFocusListeners = new Set<() => void>();
const subscribeInspectorFocus = (listener: () => void): (() => void) => {
  inspectorFocusListeners.add(listener);
  return () => inspectorFocusListeners.delete(listener);
};
const readInspectorFocusRequests = (): number => inspectorFocusRequests;

/** Ask the inspector to move focus to its heading (a node was opened from the keyboard). A no-op while nothing is selected. */
export function focusInspectorHeading(): void {
  inspectorFocusRequests += 1;
  for (const listener of [...inspectorFocusListeners]) listener();
}

/**
 * Run a store action that returns a promise without leaving a rejection unhandled. The store's own actions report their
 * failures themselves; a rejection that still escapes is recorded as a failure under `scope` (the store's error path,
 * which the panels already render) instead of vanishing into `void`.
 */
function guarded(store: GraphStore, scope: string, run: () => Promise<unknown>): Promise<void> {
  return run().then(
    () => undefined,
    (reason: unknown) => {
      store.getState().reportFailure(scope, reason, () => guarded(store, scope, run));
    },
  );
}

/** Load a node's neighbourhood (a community's members for a meta-node) with the panels' default window. */
function expandNode(store: GraphStore, id: NodeId): Promise<void> {
  const st = store.getState();
  const isCommunity = st.nodes[id]?.meta !== undefined;
  return guarded(store, isCommunity ? `root:mem:${id}` : `root:nbr:${id}:panel`, () =>
    isCommunity ? st.expandCommunity(id) : st.expandNeighbourhood(id, { depth: 1, direction: 'both' }),
  );
}

// ---------------------------------------------------------------- header

export function SourcePickerConnected(): ReactElement {
  const store = useGraphStoreApi();
  const sources = useSources();
  const activeSourceId = useGraphStore((s) => s.activeSourceId);
  const status = sources.isPending ? 'loading' : sources.isError ? 'error' : 'ready';
  return (
    <SourcePicker
      sources={sources.data ?? []}
      status={status}
      {...(sources.isError && { error: toUiError(sources.error) })}
      activeSourceId={activeSourceId}
      onSelect={(id) => {
        const info = sources.data?.find((s) => s.id === id);
        void store.getState().setSource(id, info);
      }}
      onRetry={() => {
        void sources.refetch();
      }}
    />
  );
}

export function SearchBoxConnected(props: Pick<PanelOptions, 'onCenterNode' | 'onReturnFocus'>): ReactElement {
  const store = useGraphStoreApi();
  const activeSourceId = useGraphStore((s) => s.activeSourceId);
  const supported = useGraphStore((s) => s.activeSource?.capabilities.search ?? false);
  const value = useGraphStore((s) => s.searchQuery);
  const schema = useGraphStore((s) => s.schema);
  const hiddenKinds = useGraphStore((s) => s.hiddenKinds);
  const applyToServer = useGraphStore((s) => s.applyFiltersToServer);
  const styleBook = useStyleBook();
  // Hidden kinds narrow the search exactly as they narrow neighbourhood requests (UI-SPEC-states section 2).
  // `undefined` is "no filter" (search every kind); an empty list is "every kind is hidden" (search nothing).
  const kinds = useMemo(() => {
    if (schema === null || !applyToServer || hiddenKinds.length === 0) return undefined;
    const hidden = new Set(hiddenKinds);
    return schema.kinds.filter((k) => !hidden.has(k.kind));
  }, [schema, applyToServer, hiddenKinds]);

  // The camera can only centre a node the graph holds, and the hit may lie outside the loaded window: select and focus
  // now, load its neighbourhood, and ask the camera to centre once the node is in the store.
  const pick = (hit: SearchHit): void => {
    const st = store.getState();
    const id = hit.node.id;
    st.select(id);
    st.focus(id);
    const load = (): Promise<unknown> =>
      hit.node.meta !== undefined ? store.getState().expandCommunity(id) : store.getState().expandNeighbourhood(id, { depth: 1, direction: 'both' });
    void guarded(store, hit.node.meta !== undefined ? `root:mem:${id}` : `root:nbr:${id}:search`, load).then(() => {
      if (store.getState().nodes[id] !== undefined) props.onCenterNode?.(id);
    });
  };

  return (
    <SearchBox
      sourceId={activeSourceId}
      supported={supported}
      {...(kinds !== undefined && { kinds })}
      value={value}
      onValueChange={(q) => store.getState().setSearchQuery(q)}
      onPick={pick}
      styleBook={styleBook}
      {...(props.onReturnFocus !== undefined && { onReturnFocus: props.onReturnFocus })}
    />
  );
}

export function ViewToggleConnected(): ReactElement {
  const store = useGraphStoreApi();
  const view = useGraphStore((s) => s.view);
  const webgl2 = useGraphStore((s) => s.webgl2Available);
  return <ViewToggle view={view} graphAvailable={webgl2 !== false} onChange={(v) => store.getState().setView(v)} />;
}

export function RefreshControlConnected(props: Pick<PanelOptions, 'onRefresh'>): ReactElement {
  const lastFetchedAt = useGraphStore((s) => s.lastFetchedAt);
  const refreshing = useGraphStore((s) => s.refreshing);
  const hasSource = useGraphStore((s) => s.activeSourceId !== null);
  const offline = useGraphStore((s) => s.banners.some((b) => b.kind === 'offline'));
  const { onRefresh } = props;
  return (
    <RefreshControl
      lastFetchedAt={lastFetchedAt}
      refreshing={refreshing}
      disabled={!hasSource || offline || onRefresh === undefined}
      onRefresh={() => {
        void onRefresh?.();
      }}
    />
  );
}

export function PanelsHeader(props: PanelOptions): ReactElement {
  return (
    <div className="gx-header__row">
      <SourcePickerConnected />
      <SearchBoxConnected {...(props.onCenterNode !== undefined && { onCenterNode: props.onCenterNode })} {...(props.onReturnFocus !== undefined && { onReturnFocus: props.onReturnFocus })} />
      <ViewToggleConnected />
      <ThemeToggle />
      <RefreshControlConnected {...(props.onRefresh !== undefined && { onRefresh: props.onRefresh })} />
    </div>
  );
}

// ---------------------------------------------------------------- rail

export function FilterPanelConnected(props: Pick<PanelOptions, 'onRefreshWithFilters'>): ReactElement {
  const store = useGraphStoreApi();
  const activeSourceId = useGraphStore((s) => s.activeSourceId);
  const schema = useGraphStore((s) => s.schema);
  const error = useGraphStore((s) => s.errors['schema']);
  const hiddenKinds = useGraphStore((s) => s.hiddenKinds);
  const hiddenRels = useGraphStore((s) => s.hiddenRels);
  const applyToServer = useGraphStore((s) => s.applyFiltersToServer);
  const kindCounts = useGraphStore(useShallow(selectKindCounts));
  const relCounts = useGraphStore(useShallow(selectRelCounts));
  const hiddenKindSet = useMemo(() => new Set(hiddenKinds), [hiddenKinds]);
  const hiddenRelSet = useMemo(() => new Set(hiddenRels), [hiddenRels]);
  const status = schema !== null ? 'success' : error !== undefined ? 'error' : activeSourceId === null ? 'idle' : 'loading';
  const { onRefreshWithFilters } = props;
  return (
    <FilterPanel
      schema={{ status, ...(schema !== null && { data: schema }), ...(error !== undefined && { error }) }}
      visibleKindCounts={kindCounts}
      visibleRelCounts={relCounts}
      hiddenKinds={hiddenKindSet}
      hiddenRels={hiddenRelSet}
      onToggleKind={(k) => store.getState().toggleKind(k)}
      onToggleRel={(r) => store.getState().toggleRel(r)}
      onSoloKind={(k) => store.getState().soloKind(k)}
      onReset={() => store.getState().resetFilters()}
      applyToServer={applyToServer}
      onToggleApplyToServer={(on) => store.getState().setApplyFiltersToServer(on)}
      {...(onRefreshWithFilters !== undefined && { onRefreshWithFilters: () => void onRefreshWithFilters() })}
      onRetry={() => void store.getState().retryFailed()}
    />
  );
}

export function CommunityOverviewConnected(props: Pick<PanelOptions, 'onCenterNode'>): ReactElement {
  const store = useGraphStoreApi();
  const nodes = useGraphStore((s) => s.nodes);
  const expansions = useGraphStore((s) => s.expansions);
  const supported = useGraphStore((s) => s.activeSource?.capabilities.communities ?? false);
  const overview = useGraphStore((s) => s.roots['overview']);
  const error = useGraphStore((s) => s.errors['overview']);
  const schema = useGraphStore((s) => s.schema);
  const [loadingMore, setLoadingMore] = useState(false);
  const communities = useMemo(() => Object.values(nodes).filter((n) => n.meta !== undefined), [nodes]);
  const expandedIds = useMemo(() => new Set(Object.keys(expansions)), [expansions]);
  const total = useMemo(() => {
    const kinds = new Set(communities.map((c) => c.kind));
    if (schema === null || kinds.size === 0) return undefined;
    return schema.kinds.filter((k) => kinds.has(k.kind)).reduce((n, k) => n + k.count, 0);
  }, [communities, schema]);
  return (
    <CommunityOverview
      supported={supported}
      communities={communities}
      expandedIds={expandedIds}
      {...(total !== undefined && { total })}
      hasMore={overview?.next !== undefined}
      loadingMore={loadingMore}
      loading={overview === undefined && error === undefined}
      {...(error !== undefined && { error })}
      onToggle={(id) => {
        const st = store.getState();
        if (st.expansions[id] !== undefined) st.collapseCommunity(id);
        else void expandNode(store, id);
      }}
      onFocus={(id) => {
        store.getState().focus(id);
        props.onCenterNode?.(id);
      }}
      onLoadMore={() => {
        setLoadingMore(true);
        void guarded(store, 'overview', () => store.getState().loadMoreOverview()).then(() => setLoadingMore(false));
      }}
    />
  );
}

export function LegendConnected(): ReactElement {
  const schema = useGraphStore((s) => s.schema);
  const kindCounts = useGraphStore(useShallow(selectKindCounts));
  const relCounts = useGraphStore(useShallow(selectRelCounts));
  const styleBook = useStyleBook();
  const { resolved } = useTheme();
  const kinds = useMemo(() => schema?.kinds ?? deriveKinds(kindCounts), [schema, kindCounts]);
  const rels = useMemo(() => schema?.rels ?? deriveRels(relCounts), [schema, relCounts]);
  const presentKinds = useMemo(() => new Set(Object.keys(kindCounts)), [kindCounts]);
  const presentRels = useMemo(() => new Set(Object.keys(relCounts)), [relCounts]);
  return <Legend kinds={kinds} rels={rels} styleBook={styleBook} theme={resolved} presentKinds={presentKinds} presentRels={presentRels} />;
}

export function PanelsRail(props: PanelOptions): ReactElement {
  return (
    <div className="gx-rail__stack">
      <FilterPanelConnected {...(props.onRefreshWithFilters !== undefined && { onRefreshWithFilters: props.onRefreshWithFilters })} />
      <CommunityOverviewConnected {...(props.onCenterNode !== undefined && { onCenterNode: props.onCenterNode })} />
      <LegendConnected />
    </div>
  );
}

// ---------------------------------------------------------------- inspector

export function NodeInspectorConnected(): ReactElement {
  const store = useGraphStoreApi();
  const sourceId = useGraphStore((s) => s.activeSourceId);
  const selectedId = useGraphStore((s) => s.selectedId);
  const preview = useGraphStore((s) => (s.selectedId === null ? null : (s.nodes[s.selectedId] ?? (s.ghostNode?.id === s.selectedId ? s.ghostNode : null))));
  const removed = useGraphStore((s) => s.selectedId !== null && s.ghostNode?.id === s.selectedId);
  const edge = useGraphStore((s) => {
    if (s.selectedEdgeId === null) return null;
    const direct = s.edges[s.selectedEdgeId];
    if (direct !== undefined) return direct;
    for (const list of Object.values(s.externalEdges)) {
      const e = list.find((x) => x.id === s.selectedEdgeId);
      if (e !== undefined) return e;
    }
    return null;
  });
  const hiddenRels = useGraphStore((s) => s.hiddenRels);
  const hiddenRelSet = useMemo(() => new Set(hiddenRels), [hiddenRels]);
  const styleBook = useStyleBook();
  const detail = useNode(sourceId, selectedId);
  const communityId = detail.data?.node.communityId ?? preview?.communityId;
  const communityNode = useGraphStore((s) => (communityId === undefined ? undefined : s.nodes[communityId]));
  const communityExpanded = useGraphStore((s) => communityId !== undefined && s.expansions[communityId] !== undefined);
  const isExpanded = useGraphStore((s) => {
    if (s.selectedId === null) return false;
    if (s.expansions[s.selectedId] !== undefined) return true;
    const prefix = `nbr:${s.selectedId}:`;
    return Object.keys(s.roots).some((k) => k.startsWith(prefix));
  });
  const blocked = useGraphStore(useShallow((s) => (s.selectedId === null ? { can: true } : selectCanExpand(s, s.selectedId))));
  const expandError = useGraphStore((s) => {
    if (s.selectedId === null) return undefined;
    const prefixes = [`root:nbr:${s.selectedId}:`, `root:mem:${s.selectedId}`];
    return Object.entries(s.errors).find(([scope]) => prefixes.some((p) => scope.startsWith(p)))?.[1];
  });
  const [pending, setPending] = useState<NodeId | null>(null);

  // E_NOT_FOUND ("This node no longer exists", UI-SPEC-states section 4): the selection is kept so the inspector can
  // keep saying so; the next selection or Close replaces it.
  const query = {
    status: detail.isPending ? (detail.fetchStatus === 'idle' ? ('idle' as const) : ('loading' as const)) : detail.isError ? ('error' as const) : ('success' as const),
    ...(detail.data !== undefined && { data: detail.data }),
    ...(detail.isError && { error: toUiError(detail.error) }),
  };

  const focusToken = useSyncExternalStore(subscribeInspectorFocus, readInspectorFocusRequests, readInspectorFocusRequests);

  // Closing returns focus to whatever had it when the node was opened. A selection made while nothing held focus (a
  // canvas click leaves <body> active) has no opener, so a stale one from an earlier selection is forgotten.
  const opener = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (selectedId === null) return;
    const el = document.activeElement;
    if (el instanceof HTMLElement && el !== document.body) {
      if (!el.closest('[data-testid="node-inspector"]')) opener.current = el;
    } else {
      opener.current = null;
    }
  }, [selectedId]);

  const navigate = (id: NodeId): void => {
    const st = store.getState();
    st.select(id);
    void expandNode(store, id);
  };

  return (
    <NodeInspector
      sourceId={sourceId ?? ''}
      nodeId={selectedId}
      preview={preview}
      query={query}
      {...(communityNode !== undefined && communityId !== undefined && { community: { id: communityId, label: communityNode.label, expanded: communityExpanded } })}
      selectedEdge={edge}
      styleBook={styleBook}
      onNavigate={navigate}
      onExpand={(id, opts) => {
        const st = store.getState();
        setPending(id);
        const isCommunity = st.nodes[id]?.meta !== undefined;
        const scope = isCommunity ? `root:mem:${id}` : `root:nbr:${id}:inspector`;
        void guarded(store, scope, () => (isCommunity ? st.expandCommunity(id) : st.expandNeighbourhood(id, opts))).then(() =>
          setPending((p) => (p === id ? null : p)),
        );
      }}
      onCollapse={(id) => store.getState().collapseCommunity(id)}
      onClose={() => {
        const st = store.getState();
        st.select(null);
        st.setInspectorOpen(false);
        const el = opener.current;
        if (el !== null && el.isConnected) el.focus();
      }}
      onRetry={() => {
        void detail.refetch();
      }}
      isExpanded={isExpanded}
      expandPending={pending !== null && pending === selectedId}
      {...(!blocked.can && blocked.reason !== undefined && { expandBlocked: blocked.reason })}
      {...(expandError !== undefined && { expandError })}
      hiddenRels={hiddenRelSet}
      removed={removed}
      focusToken={focusToken}
    />
  );
}

// ---------------------------------------------------------------- stage (table) and status

export function NodeTableStage(): ReactElement {
  const store = useGraphStoreApi();
  const graph = useGraphStore((s) => selectVisibleGraph(s));
  const nodes = useGraphStore((s) => s.nodes);
  const selectedId = useGraphStore((s) => s.selectedId);
  const sourceId = useGraphStore((s) => s.activeSourceId);
  const schema = useGraphStore((s) => s.schema);
  const styleBook = useStyleBook();
  const [sortBy, setSortBy] = useState<TableSortBy>('label');
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('asc');
  const [browseKind, setBrowseKind] = useState<string | null>(null);
  const list = useNodeList(sourceId, browseKind);

  const browsed = useMemo(() => (list.data?.pages ?? []).flatMap((p) => p.nodes), [list.data]);
  const inWindow = useMemo(() => new Set(Object.keys(nodes)), [nodes]);
  const rows = useMemo(() => {
    if (browsed.length === 0) return graph.nodes;
    const seen = new Set(graph.nodes.map((n) => n.id));
    return [...graph.nodes, ...browsed.filter((n) => !seen.has(n.id))];
  }, [graph.nodes, browsed]);

  return (
    <div className="gx-table-stage">
      <NodeTableView
        rows={rows}
        selectedId={selectedId}
        styleBook={styleBook}
        sortBy={sortBy}
        sortDir={sortDir}
        onSort={(by) => {
          if (by === sortBy) setSortDir((d) => (d === 'asc' ? 'desc' : 'asc'));
          else {
            setSortBy(by);
            setSortDir('asc');
          }
        }}
        inWindow={inWindow}
        onSelect={(id, via) => {
          const st = store.getState();
          st.select(id);
          const n = st.nodes[id] ?? rows.find((r) => r.id === id);
          if (n !== undefined) st.announce(`Selected ${describeNode(n)}`);
          if (via === 'keyboard') focusInspectorHeading();
        }}
        onExpand={(id) => {
          void expandNode(store, id);
        }}
        {...(schema !== null && { browseKinds: schema.kinds.map((k) => k.kind) })}
        onBrowseKind={setBrowseKind}
        {...(browseKind !== null && {
          browse: { kind: browseKind, hasMore: list.hasNextPage, loading: list.isFetchingNextPage, onLoadMore: () => void list.fetchNextPage() },
        })}
      />
    </div>
  );
}

export function StatusBarConnected(props: Pick<PanelOptions, 'lod' | 'renderer'>): ReactElement {
  const counts = useGraphStore(useShallow(selectVisibleCounts));
  const notice = useGraphStore(useShallow(selectTruncationNotice));
  return (
    <StatusBar
      shown={counts.shown}
      loaded={counts.loaded}
      {...(counts.storeTotal !== undefined && { storeTotal: counts.storeTotal })}
      truncatedAnchors={notice.hiddenAnchors}
      {...(props.lod !== undefined && { lod: props.lod })}
      {...(props.renderer !== undefined && { renderer: props.renderer })}
    />
  );
}

export function BannerStackConnected(): ReactElement {
  const store = useGraphStoreApi();
  const banners = useGraphStore((s) => s.banners);
  return (
    <BannerStack
      banners={banners}
      onDismiss={(id) => store.getState().dismissBanner(id)}
      onAction={(id, action) => {
        void store.getState().runBannerAction(id, action);
      }}
    />
  );
}

export function LiveAnnouncerConnected(): ReactElement {
  const announcements = useGraphStore((s) => s.announcements);
  return <LiveAnnouncer announcements={announcements} />;
}

/** The slots the shell mounts the panels through. The stage slot is shared with the canvas: see `NodeTableStage`. */
export function createPanelSlots(options: PanelOptions = {}): Pick<AppSlots, 'header' | 'banners' | 'rail' | 'inspector' | 'statusBar' | 'overlays'> {
  return {
    header: <PanelsHeader {...options} />,
    banners: <BannerStackConnected />,
    rail: <PanelsRail {...options} />,
    inspector: <NodeInspectorConnected />,
    statusBar: <StatusBarConnected {...(options.lod !== undefined && { lod: options.lod })} {...(options.renderer !== undefined && { renderer: options.renderer })} />,
    overlays: <LiveAnnouncerConnected />,
  };
}
