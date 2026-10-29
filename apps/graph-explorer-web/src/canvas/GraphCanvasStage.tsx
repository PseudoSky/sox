/**
 * The store-connected stage for `AppSlots.stage` (G-11 mounts it). It selects exactly what the canvas needs from the
 * graph store and deliberately does NOT subscribe to `hoveredId` or `camera`: hover and camera moves must never
 * re-render the canvas tree (7aa7ca41 AC-UI7, AC-G44). `lod` is subscribed as a derived primitive, so the component
 * re-renders only when the level itself changes.
 *
 * Gesture mapping follows UI-SPEC-states section 5: click selects, double-click / Enter-on-meta / `e` expand,
 * `x` collapses the community the node belongs to, "+N more" pages the stub through `pageStub`.
 */
import { useCallback, useEffect, useMemo, useRef, type ReactElement } from 'react';
import type { FrontierStub, NodeId } from '@adhd/sox-graph-source/wire';
import type { UiError } from '../api/errors';
import { useGraphStore, useGraphStoreApi } from '../state/context';
import { selectVisibleCounts, selectVisibleGraph } from '../state/selectors';
import { useTheme } from '../app/theme';
import type { RendererAdapter } from './adapter/types';
import { CanvasControlsContext, type CanvasControls } from './controls';
import { GraphCanvas } from './GraphCanvas';
import { selectLod } from './lod';
import { createStyleBook } from './palette';
import { usePrefersReducedMotion } from './reduced-motion';
import { CAMERA_ANIMATION_MS } from './limits';
import type { PositionBook } from './positions';

export interface GraphCanvasStageProps {
  /** Builds the renderer; one per source epoch. Tests pass a `MockRendererAdapter`, the app `createSigmaAdapter`. */
  createRenderer: () => RendererAdapter;
  /** Ids to outline as search matches (from the search box). */
  searchMatchIds?: ReadonlySet<NodeId>;
  /** Test seam: called on every render of this component. */
  renderProbe?: () => void;
  /** Test seam: called on every render of the inner `GraphCanvas`. */
  canvasRenderProbe?: () => void;
  onBook?: (book: PositionBook) => void;
  /** `t` on the canvas: the shell (G-11) shows the table view. Omitted until the shell wires it; the key is then a no-op. */
  onToggleTable?: () => void;
  children?: ReactElement | null;
}

const NO_MATCHES: ReadonlySet<NodeId> = new Set();

export function GraphCanvasStage(props: GraphCanvasStageProps): ReactElement {
  props.renderProbe?.();
  const store = useGraphStoreApi();
  const epoch = useGraphStore((s) => s.epoch);
  const graph = useGraphStore(selectVisibleGraph);
  // Primitive selectors: an object-returning selector would be a new value on every read and loop forever.
  const shown = useGraphStore((s) => selectVisibleCounts(s).shown);
  const loaded = useGraphStore((s) => selectVisibleCounts(s).loaded);
  const schema = useGraphStore((s) => s.schema);
  const selectedId = useGraphStore((s) => s.selectedId);
  const keyboardFocusId = useGraphStore((s) => s.keyboardFocusId);
  const pinned = useGraphStore((s) => s.pinned);
  const layoutEngine = useGraphStore((s) => s.layoutEngine);
  const temporal = useGraphStore((s) => s.activeSource?.capabilities.temporal === true);
  const lod = useGraphStore(selectLod);
  const loadedOverview = useGraphStore((s) => s.roots['overview'] !== undefined);
  const overviewError = useGraphStore((s) => s.errors['overview']);
  const activeSourceId = useGraphStore((s) => s.activeSourceId);
  const { resolved: theme } = useTheme();
  const reducedMotion = usePrefersReducedMotion();
  const createRendererRef = useRef(props.createRenderer);
  createRendererRef.current = props.createRenderer;
  // One renderer per source epoch: a switch remounts the canvas with an empty position book.
  const renderer = useMemo(() => createRendererRef.current(), [epoch]);
  const styleBook = useMemo(() => createStyleBook(schema), [schema]);
  const pinnedIds = useMemo(() => new Set(Object.keys(pinned)), [pinned]);
  const initialCamera = useRef(store.getState().camera).current;
  const bookRef = useRef<PositionBook | null>(null);
  const rendererErrorRef = useRef<UiError | null>(null);

  const controls = useMemo<CanvasControls>(() => {
    const animate = (): { animate: boolean; durationMs?: number } =>
      reducedMotionRef.current ? { animate: false } : { animate: true, durationMs: CAMERA_ANIMATION_MS };
    return {
      centerOn: (id) => renderer.fitTo([id], { animate: animate().animate }),
      fitAll: () => renderer.fitTo('all', { animate: animate().animate }),
      zoom: (dir) => renderer.setCamera({ ratio: renderer.getCamera().ratio * (dir === 'in' ? 1 / 1.5 : 1.5) }, animate()),
    };
  }, [renderer]);
  const reducedMotionRef = useRef(reducedMotion);
  reducedMotionRef.current = reducedMotion;

  const community = useCallback((id: NodeId) => {
    const n = store.getState().nodes[id];
    return n === undefined ? undefined : { label: n.label, ...(n.meta !== undefined && { memberCount: n.meta.memberCount }) };
  }, [store]);

  const onSelect = useCallback((id: NodeId | null) => store.getState().select(id), [store]);
  const onHover = useCallback((id: NodeId | null) => store.getState().hover(id), [store]);
  const onFocus = useCallback((id: NodeId) => store.getState().focus(id), [store]);
  const announce = useCallback((text: string) => store.getState().announce(text), [store]);
  const onExpandRequest = useCallback(
    (id: NodeId) => {
      const n = store.getState().nodes[id];
      if (n === undefined) return;
      if (n.meta !== undefined) void store.getState().expandCommunity(id);
      else void store.getState().expandNeighbourhood(id);
    },
    [store],
  );
  const onCollapseRequest = useCallback(
    (id: NodeId) => {
      const s = store.getState();
      const community = s.nodes[id]?.communityId;
      if (community !== undefined && s.expansions[community] !== undefined) s.collapseCommunity(community);
    },
    [store],
  );
  const onStubActivate = useCallback((stub: FrontierStub) => void store.getState().pageStub(stub), [store]);
  const onCameraChange = useCallback((c: Parameters<ReturnType<typeof store.getState>['setCamera']>[0]) => store.getState().setCamera(c), [store]);
  const onDragEnd = useCallback((id: NodeId, pos: { x: number; y: number }) => store.getState().pin(id, pos), [store]);
  const onRendererError = useCallback(
    (e: UiError) => {
      rendererErrorRef.current = e;
      const s = store.getState();
      s.pushBanner({ id: 'renderer', kind: 'info', severity: 'error', text: `The graph canvas stopped: ${e.message}. The table view lists the same nodes.`, dismissible: true });
      s.setView('table');
    },
    [store],
  );

  useEffect(() => {
    return () => {
      bookRef.current = null;
    };
  }, [epoch]);
  const onBookProp = useRef(props.onBook);
  onBookProp.current = props.onBook;
  const onBook = useCallback((b: PositionBook) => {
    bookRef.current = b;
    onBookProp.current?.(b);
  }, []);

  const empty = activeSourceId !== null && loadedOverview && loaded === 0 && schema !== null && schema.nodeCount === 0;
  const filteredOut = loaded > 0 && shown === 0;
  return (
    <CanvasControlsContext.Provider value={controls}>
      <div className="gx-canvas-wrap" style={{ position: 'relative', width: '100%', height: '100%' }}>
        <GraphCanvas
          key={epoch}
          renderer={renderer}
          graph={graph}
          styleBook={styleBook}
          theme={theme}
          selection={{ selectedId, hoveredId: null, keyboardFocusId }}
          searchMatchIds={props.searchMatchIds ?? NO_MATCHES}
          camera={initialCamera}
          reducedMotion={reducedMotion}
          lod={lod}
          layoutEngine={layoutEngine}
          pinnedIds={pinnedIds}
          temporal={temporal}
          community={community}
          onSelect={onSelect}
          onHover={onHover}
          onFocus={onFocus}
          announce={announce}
          onExpandRequest={onExpandRequest}
          onCollapseRequest={onCollapseRequest}
          onStubActivate={onStubActivate}
          onCameraChange={onCameraChange}
          onDragEnd={onDragEnd}
          onRendererError={onRendererError}
          onBook={onBook}
          {...(props.onToggleTable !== undefined && { onToggleTable: props.onToggleTable })}
          {...(props.canvasRenderProbe !== undefined && { renderProbe: props.canvasRenderProbe })}
        />
        {activeSourceId !== null && !loadedOverview && overviewError === undefined && (
          <div className="gx-canvas-card" role="status" aria-busy="true" data-testid="canvas-loading">
            <div className="gx-spinner" aria-hidden="true" />
            <p>Loading overview</p>
          </div>
        )}
        {overviewError !== undefined && (
          <div className="gx-canvas-card" role="alert" data-testid="canvas-error">
            <p>The overview could not be loaded</p>
            <p className="gx-canvas-card__code">{overviewError.code}</p>
            <p>{overviewError.message}</p>
            {overviewError.retryable && (
              <button type="button" onClick={() => void store.getState().loadOverview()}>
                Retry
              </button>
            )}
          </div>
        )}
        {empty && (
          <div className="gx-canvas-card" role="status" data-testid="canvas-empty">
            <p>This source has no nodes</p>
          </div>
        )}
        {filteredOut && (
          <div className="gx-canvas-card" role="status" data-testid="canvas-filtered">
            <p>Everything is filtered out</p>
            <button type="button" onClick={() => store.getState().resetFilters()}>
              Reset filters
            </button>
          </div>
        )}
        {props.children}
      </div>
    </CanvasControlsContext.Provider>
  );
}
