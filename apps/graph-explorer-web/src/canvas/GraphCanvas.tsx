/**
 * `GraphCanvas` (UI-SPEC-components section 2): renders a `VisibleGraph` through an injected `RendererAdapter`, decides
 * LOD labels, places new nodes through the `LayoutEngine` with every existing node pinned, and surfaces renderer events
 * as callbacks. It never imports a renderer library (7aa7ca41 AC-UI1) and never re-renders for hover or camera moves
 * (AC-UI7): hover goes renderer -> `HoverController` -> `NodeTooltip`, the camera goes renderer -> throttled callback.
 *
 * Data flow per sync: positions come from the `PositionBook`; nodes the book has never seen are placed by
 * `layoutAll` (first paint) or `place` (pinned = everything already placed, anchor = the replaced meta-node), the result
 * goes through `mergePositions` so pre-existing nodes cannot move (AC-G42, AC-UI4), and the render model is diffed into
 * the minimal `GraphDelta`.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from 'react';
import type { FrontierStub, NodeId, WireNode } from '@adhd/sox-graph-source/wire';
import type { UiError } from '../api/errors';
import type { LayoutEngine, XY } from '../state/layout-engine';
import type { VisibleGraph } from '../state/selectors';
import type { CameraState } from '../state/types';
import type { RendererAdapter, RendererEvents, StyleBook } from './adapter/types';
import { createFrameBus } from './bus';
import { CANVAS_INSTRUCTIONS, CANVAS_INSTRUCTIONS_ID, CanvasKeyboardLayer, type KeyboardNode } from './CanvasKeyboardLayer';
import { diffRender, emptySnapshot, isEmptyDelta, type RenderSnapshot } from './delta';
import { createHoverController } from './hover';
import { labelReducer } from './labels';
import { disposeLayoutEngine } from './layout/engine';
import { CAMERA_ANIMATION_MS, CAMERA_MIRROR_THROTTLE_MS, PLACE_BUDGET_MS } from './limits';
import { NodeTooltip } from './NodeTooltip';
import { anchorFor, mergePositions, seedAround } from './layout/merge';
import type { LodLevel } from './lod';
import { themeTokens } from './palette';
import { PositionBook } from './positions';
import { buildRenderEdges, buildRenderNodes, neighbourSet, selectExpiredIds, selectHulls, type CommunityInfo, type RenderContext } from './render-model';
import { StubAffordances } from './StubAffordances';
import './canvas.css';

export interface GraphCanvasProps {
  renderer: RendererAdapter;
  graph: VisibleGraph;
  styleBook: StyleBook;
  theme: 'light' | 'dark';
  selection: { selectedId: NodeId | null; hoveredId: NodeId | null; keyboardFocusId: NodeId | null };
  searchMatchIds: ReadonlySet<NodeId>;
  camera: CameraState;
  reducedMotion: boolean;
  lod: LodLevel;
  onSelect(id: NodeId | null, via: 'pointer' | 'keyboard' | 'search'): void;
  onHover(id: NodeId | null): void;
  onExpandRequest(id: NodeId): void;
  onCollapseRequest(id: NodeId): void;
  onStubActivate(stub: FrontierStub): void;
  onCameraChange(c: CameraState): void;
  onDragEnd(id: NodeId, pos: { x: number; y: number }): void;
  onRendererError(e: UiError): void;
  // ---- additions the spec leaves implicit (all injected, none global) ----
  /** Places nodes the position book has not seen. */
  layoutEngine: LayoutEngine;
  /** Keyboard-focus changes (the virtual cursor). */
  onFocus(id: NodeId): void;
  /** Screen-reader announcements for keyboard moves. */
  announce(text: string): void;
  pinnedIds?: ReadonlySet<NodeId>;
  /** Source capability `temporal`: only then are past-`validTo` nodes drawn expired. */
  temporal?: boolean;
  /** Label / member count of a community meta-node for hull captions, even while it is hidden by an expansion. */
  community?: (id: NodeId) => CommunityInfo | undefined;
  /** Wall clock for `validTo`; injectable so a spec can pin "now". */
  now?: () => number;
  /** Test seam: called on every render of this component. */
  renderProbe?: () => void;
  /** Hands the position book to the stage (camera controls) and to specs that read placed positions. */
  onBook?: (book: PositionBook) => void;
  /**
   * `t` on the canvas asks the shell to show the table view. The table is not part of the canvas: G-11 (the app shell)
   * wires this to `store.setView('table')`. Until then the shortcut is a no-op.
   */
  onToggleTable?: () => void;
}

const EMPTY_SET: ReadonlySet<NodeId> = new Set();

function isAbort(e: unknown): boolean {
  return e instanceof DOMException && e.name === 'AbortError';
}

export function GraphCanvas(props: GraphCanvasProps): ReactElement {
  props.renderProbe?.();
  const { renderer } = props;
  const propsRef = useRef(props);
  propsRef.current = props;
  const groupRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const book = useMemo(() => new PositionBook(), []);
  const bus = useMemo(() => createFrameBus(), []);
  const hover = useMemo(() => createHoverController(), []);
  const snapshot = useRef<RenderSnapshot>(emptySnapshot());
  const hullKey = useRef('');
  const controller = useRef<AbortController | null>(null);
  const firstApply = useRef(true);
  /** The latest label/render pass, set once the first layout has settled; the camera handler re-runs it at LOD 3. */
  const redrawRef = useRef<(() => void) | null>(null);
  const scheduleRelabelRef = useRef<() => void>(() => undefined);
  const nodeIndex = useRef(new Map<NodeId, WireNode>());
  const [mountError, setMountError] = useState<UiError | null>(null);

  nodeIndex.current = useMemo(() => new Map(props.graph.nodes.map((n) => [n.id, n] as const)), [props.graph.nodes]);

  const moveCamera = useCallback(
    (c: Partial<CameraState>): void => {
      const reduced = propsRef.current.reducedMotion;
      renderer.setCamera(c, reduced ? { animate: false } : { animate: true, durationMs: CAMERA_ANIMATION_MS });
    },
    [renderer],
  );

  // ---- mount / destroy ----
  useEffect(() => {
    const host = stageRef.current;
    if (host === null) return undefined;
    let last = 0;
    let trailing: ReturnType<typeof setTimeout> | null = null;
    let relabelTimer: ReturnType<typeof setTimeout> | null = null;
    let pending: CameraState | null = null;
    const flush = (): void => {
      // A leading-edge flush (wait <= 0) can run while an older trailing timer is still armed; that timer would fire
      // inside the next throttle window and mirror twice, so it dies with the flush that supersedes it.
      if (trailing !== null) {
        clearTimeout(trailing);
        trailing = null;
      }
      if (pending !== null) {
        last = Date.now();
        propsRef.current.onCameraChange(pending);
        pending = null;
      }
    };
    // At the focus LOD labels go to the nodes inside the viewport, so a camera move must redo that pass. Trailing-throttled
    // (never leading): the renderer's projection is only current once it has rendered the new camera.
    scheduleRelabelRef.current = (): void => {
      if (relabelTimer !== null || propsRef.current.lod !== 3) return;
      relabelTimer = setTimeout(() => {
        relabelTimer = null;
        if (propsRef.current.lod === 3) redrawRef.current?.();
      }, CAMERA_MIRROR_THROTTLE_MS);
    };
    const events: RendererEvents = {
      onNodeClick(id, mods) {
        if (mods.shift || mods.meta) {
          const p = book.get(id);
          if (p !== undefined) propsRef.current.onDragEnd(id, p);
          return;
        }
        propsRef.current.onSelect(id, 'pointer');
      },
      onNodeDoubleClick: (id) => propsRef.current.onExpandRequest(id),
      onNodeHover(id, x, y) {
        hover.hover(id, x, y);
        propsRef.current.onHover(id);
      },
      onNodeDragEnd(id, pos) {
        book.set(id, pos);
        bus.emit();
        propsRef.current.onDragEnd(id, pos);
      },
      onStageClick: () => propsRef.current.onSelect(null, 'pointer'),
      onCameraChange(c) {
        bus.emit();
        // The tooltip is anchored to a pointer position that the camera has just moved away from.
        hover.hide();
        scheduleRelabelRef.current();
        pending = c;
        const wait = CAMERA_MIRROR_THROTTLE_MS - (Date.now() - last);
        if (wait <= 0) flush();
        else if (trailing === null) trailing = setTimeout(flush, wait);
      },
      onContextLost: () =>
        propsRef.current.onRendererError({ code: 'E_INTERNAL', message: 'WEBGL_CONTEXT_LOST', retryable: false }),
    };
    try {
      renderer.mount(host, events, themeTokens(propsRef.current.theme));
      setMountError(null);
    } catch (error) {
      const ui: UiError =
        typeof error === 'object' && error !== null && 'code' in error && 'message' in error
          ? (error as UiError)
          : { code: 'E_INTERNAL', message: error instanceof Error ? error.message : String(error), retryable: false };
      console.warn('graph-explorer: the renderer could not start', error);
      setMountError(ui);
      propsRef.current.onRendererError(ui);
    }
    snapshot.current = emptySnapshot();
    hullKey.current = '';
    firstApply.current = true;
    return () => {
      if (trailing !== null) clearTimeout(trailing);
      if (relabelTimer !== null) clearTimeout(relabelTimer);
      scheduleRelabelRef.current = () => undefined;
      redrawRef.current = null;
      controller.current?.abort();
      hover.dispose();
      renderer.destroy();
    };
  }, [renderer, book, bus, hover]);

  useEffect(() => {
    propsRef.current.onBook?.(book);
  }, [book]);

  // ---- theme (never relayouts or refetches: UI-SPEC section 5) ----
  const themeApplied = useRef(props.theme);
  useEffect(() => {
    if (themeApplied.current === props.theme) return;
    themeApplied.current = props.theme;
    renderer.setTheme(themeTokens(props.theme));
  }, [renderer, props.theme]);

  // ---- sync graph -> renderer ----
  const { graph, styleBook, lod, searchMatchIds, pinnedIds, temporal, community, layoutEngine } = props;
  const { selectedId, keyboardFocusId } = props.selection;

  // The store owns the engine and it outlives this component (a source switch remounts the canvas), so disposal only
  // releases what the engine holds (its idle worker); the next job lazily starts a new one.
  useEffect(() => () => disposeLayoutEngine(layoutEngine), [layoutEngine]);

  // Hulls depend on membership only (positions are read by the renderer), so a selection / focus / search change must
  // not regroup every node: recompute when the nodes, the style book or the community lookup change.
  const hullPlan = useMemo(() => {
    const hulls = selectHulls(graph.nodes, styleBook, community);
    return { hulls, key: hulls.map((h) => `${h.id}:${h.slot}:${h.label}:${h.memberIds.join(',')}`).join('|') };
  }, [graph.nodes, styleBook, community]);
  useEffect(() => {
    if (mountError !== null) return undefined;
    controller.current?.abort();
    const ac = new AbortController();
    controller.current = ac;

    const draw = (): void => {
      const now = (propsRef.current.now ?? Date.now)();
      const positions = book.snapshot();
      // The initial camera goes in before anything reads the projection, or the first viewport-filtered label pass would
      // run against the renderer's default camera.
      const firstPaint = firstApply.current && graph.nodes.some((n) => positions.has(n.id));
      if (firstPaint) {
        firstApply.current = false;
        renderer.setCamera(propsRef.current.camera, { animate: false });
      }
      const neighbours = neighbourSet(graph.edges, selectedId);
      const labels = labelReducer(graph.nodes, {
        lod,
        selectedId,
        hoveredId: null,
        focusedId: keyboardFocusId,
        matchIds: searchMatchIds,
        neighborIds: neighbours,
        inViewport: viewportFilter(renderer, stageRef.current, book, lod),
        reserve: renderer.capabilities.forcesHoverLabel ? 1 : 0,
      });
      const ctx: RenderContext = {
        styleBook,
        lod,
        labels,
        positions,
        selectedId,
        keyboardFocusId,
        searchMatchIds,
        pinnedIds: pinnedIds ?? EMPTY_SET,
        expiredIds: selectExpiredIds(graph.nodes, temporal === true, now),
      };
      const { delta, next } = diffRender(snapshot.current, buildRenderNodes(graph, ctx), buildRenderEdges(graph, ctx));
      snapshot.current = next;
      if (!isEmptyDelta(delta)) renderer.apply(delta);
      if (hullPlan.key !== hullKey.current) {
        hullKey.current = hullPlan.key;
        renderer.setHulls(hullPlan.hulls);
      }
      bus.emit();
      // The renderer's projection is only current after its first render of the nodes just applied.
      if (firstPaint) scheduleRelabelRef.current();
    };

    const missing = graph.nodes.filter((n) => !book.has(n.id));
    if (missing.length === 0) {
      draw();
      redrawRef.current = draw;
      return () => {
        ac.abort();
        if (redrawRef.current === draw) redrawRef.current = null;
      };
    }
    void (async () => {
      try {
        const existing = book.snapshot();
        const firstPaint = existing.size === 0;
        const placed = firstPaint
          ? await layoutEngine.layoutAll({ nodes: graph.nodes, edges: graph.edges, signal: ac.signal })
          : await layoutEngine.place({
              incoming: missing,
              edges: graph.edges,
              pinned: existing,
              anchor: anchorFor(missing, graph.edges, existing) ?? { x: 0, y: 0 },
              signal: ac.signal,
              budgetMs: PLACE_BUDGET_MS,
              animate: !propsRef.current.reducedMotion,
            });
        if (ac.signal.aborted) return;
        const { added } = mergePositions(book.snapshot(), placed);
        book.setMany(added);
        // A node the engine returned nothing for still has to be drawn: seed it beside the anchor.
        const left = missing.filter((n) => !book.has(n.id)).map((n) => n.id);
        if (left.length > 0) book.setMany(seedAround(anchorFor(missing, graph.edges, existing) ?? { x: 0, y: 0 }, left));
        draw();
        redrawRef.current = draw;
      } catch (error) {
        if (isAbort(error) || ac.signal.aborted) return;
        console.warn('graph-explorer: layout failed', error);
        const fallback = seedAround(anchorFor(missing, graph.edges, book.snapshot()) ?? { x: 0, y: 0 }, missing.map((n) => n.id));
        book.setMany(mergePositions(book.snapshot(), fallback).added);
        draw();
        redrawRef.current = draw;
      }
    })();
    return () => {
      ac.abort();
      if (redrawRef.current !== null) redrawRef.current = null;
    };
  }, [renderer, graph, styleBook, lod, selectedId, keyboardFocusId, searchMatchIds, pinnedIds, temporal, layoutEngine, hullPlan, book, bus, mountError]);

  // ---- derived values for the keyboard layer, tooltip and stubs ----
  const keyboardNodes = useMemo<KeyboardNode[]>(
    () => graph.nodes.map((n) => ({ id: n.id, label: n.label, kind: n.kind, degree: n.degree, meta: n.meta !== undefined })),
    [graph.nodes],
  );
  const neighbourIds = useCallback((id: NodeId): NodeId[] => [...neighbourSet(propsRef.current.graph.edges, id)], []);
  const origin = useCallback((): { left: number; top: number; width: number; height: number } => {
    const r = groupRef.current?.getBoundingClientRect();
    return { left: r?.left ?? 0, top: r?.top ?? 0, width: r?.width ?? 0, height: r?.height ?? 0 };
  }, []);
  const ensureVisible = useCallback(
    (id: NodeId): void => renderer.ensureVisible(id, { animate: !propsRef.current.reducedMotion }),
    [renderer],
  );
  const lookup = useCallback((id: NodeId) => {
    const n = nodeIndex.current.get(id);
    if (n === undefined) return undefined;
    const c = n.communityId !== undefined ? (propsRef.current.community?.(n.communityId)?.label ?? n.communityId) : undefined;
    return { label: n.label, kind: n.kind, degree: n.degree, community: renderer.capabilities.hulls ? undefined : c };
  }, [renderer]);
  const positionOf = useCallback((id: NodeId): XY | undefined => book.get(id), [book]);
  const labelOf = useCallback((id: NodeId): string => nodeIndex.current.get(id)?.label ?? id, []);

  return (
    <CanvasKeyboardLayer
      renderer={renderer}
      focusId={keyboardFocusId}
      selectedId={selectedId}
      nodes={keyboardNodes}
      neighbourIds={neighbourIds}
      describedBy={CANVAS_INSTRUCTIONS_ID}
      hostRef={groupRef}
      onFocus={props.onFocus}
      onSelect={props.onSelect}
      onExpand={props.onExpandRequest}
      onCollapse={props.onCollapseRequest}
      announce={props.announce}
      moveCamera={moveCamera}
      ensureVisible={ensureVisible}
      {...(props.onToggleTable !== undefined && { onToggleTable: props.onToggleTable })}
    >
      <p id={CANVAS_INSTRUCTIONS_ID} className="gx-visually-hidden">
        {CANVAS_INSTRUCTIONS}
      </p>
      <div ref={stageRef} className="gx-canvas__stage" aria-hidden="true" />
      <StubAffordances
        stubs={graph.stubs}
        renderer={renderer}
        bus={bus}
        positionOf={positionOf}
        labelOf={labelOf}
        origin={origin}
        reducedMotion={props.reducedMotion}
        onActivate={props.onStubActivate}
      />
      <NodeTooltip controller={hover} lookup={lookup} origin={origin} reducedMotion={props.reducedMotion} />
    </CanvasKeyboardLayer>
  );
}

/**
 * At the focus level labels go to nodes inside the viewport ("all labels in viewport up to 150"); elsewhere there is no
 * filter. An unsized container (jsdom, or not yet laid out) disables the filter rather than hiding every label.
 */
function viewportFilter(
  renderer: RendererAdapter,
  host: HTMLElement | null,
  book: PositionBook,
  lod: LodLevel,
): ((id: NodeId) => boolean) | undefined {
  if (lod < 3 || host === null) return undefined;
  const r = host.getBoundingClientRect();
  if (r.width === 0 || r.height === 0) return undefined;
  return (id) => {
    const p = book.get(id);
    if (p === undefined) return false;
    const c = renderer.graphToClient(p);
    return c.x >= r.left && c.x <= r.right && c.y >= r.top && c.y <= r.bottom;
  };
}
