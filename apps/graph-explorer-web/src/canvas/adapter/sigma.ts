/**
 * The sigma v4 implementation of `RendererAdapter` (G-0 decision, SPIKE-viz.md: sigma 4.0.3 + graphology 0.26.0). This is
 * the ONLY module in the app that imports `sigma` (7aa7ca41 AC-UI1); `@react-sigma/core` is deliberately not used: the
 * adapter mounts imperatively (`mount(el, ...)`), so no React wrapper can re-create the Sigma instance on a re-render
 * (SPIKE-viz fallback trigger 3 cannot occur).
 *
 * Mapping decisions the spec leaves to the adapter:
 *  - Per-node colour, shape, size, opacity and label visibility are plain graphology attributes bound by `styles`
 *    (declarative v4 styling); theme changes rewrite the colour attributes, they never rebuild the instance.
 *  - Hover (+2 px, label shown) uses sigma's own `isHovered` state, so hovering never leaves the renderer (AC-UI7).
 *  - Hulls, the meta-node ring, the expired hollow centre, the pinned badge and the selected / focused rings are drawn
 *    on one 2D overlay canvas redrawn after each sigma render (sigma has no border layer). Hull fill therefore sits
 *    above the WebGL layer at 8% alpha rather than below it; the visual difference is imperceptible at that alpha.
 *  - Pointer targets are NOT resolved by sigma's WebGL picking buffer (7aa7ca41 AC-UI54; it measured 1-33 percent for small nodes,
 *    0.7 percent for the size-2 dots at LOD 0). `pickNode` is a CPU nearest-node hit-test (hit-test.ts) over a uniform grid of
 *    the screen-projected nodes, rebuilt lazily when the camera, the container size or the node geometry changed. It feeds:
 *      hover       container pointermove / pointerleave -> `onNodeHover` and sigma's `isHovered` style state (sigma's own GPU hover
 *                  resolver is switched off, so two nodes can never be drawn hovered);
 *      click, double-click, drag-start, context menu
 *                  sigma's mouse captor resolves every one of them with `getHitAtPosition`; that instance method is replaced by
 *                  `pickNode`, so sigma's own click / dblclick / down / up / rightClick routing, drag session and
 *                  `nodeDragEnd` keep working on the CPU answer. enterNode / leaveNode / the GPU read are never consulted.
 *    The grid rebuild costs one projection of every node, so it is lazy (nothing is built while the camera animates and no one
 *    asks) and the hover path reuses a stale index for at most CAMERA_MIRROR_THROTTLE_MS (100 ms, the camera mirror throttle);
 *    click-family resolution always rebuilds first, so a click can never land on a stale answer.
 *    Failure mode: a sigma upgrade that renames `internals.hoverResolver` leaves GPU hover running next to the CPU one (a second
 *    node drawn hovered); `silenceGpuHover` warns when it cannot find it.
 *  - Dashed edges are not drawn (`capabilities.edgeDash` is false): rel stays readable through colour, the legend,
 *    the inspector and the table, as UI-SPEC section 5 allows for WebGL sigma.
 */
import Graph from 'graphology';
import Sigma from 'sigma';
import { extremityArrow, layerFill, pathLine, sdfCircle, sdfDiamond, sdfSquare, sdfTriangle } from 'sigma/rendering';
import type { NodeId } from '@adhd/sox-graph-source/wire';
import type { CameraState } from '../../state/types';
import { CAMERA_ANIMATION_MS, CAMERA_MIRROR_THROTTLE_MS, DIMMED_ALPHA, EDGE_ALPHA, EXPIRED_ALPHA, HULL_FILL_ALPHA, HULL_PADDING_PX, HULL_STROKE_ALPHA, HULL_STROKE_PX } from '../limits';
import { boundsOf, centroid, convexHull, nearestInDirection, padPolygon } from './geometry';
import { buildHitIndex, type HitIndex, type HitPoint } from './hit-test';
import {
  webgl2UnavailableError,
  type Direction,
  type GraphDelta,
  type RenderEdge,
  type RenderHull,
  type RenderNode,
  type RendererAdapter,
  type RendererCapabilities,
  type RendererEvents,
  type ThemeTokens,
  type XYPoint,
} from './types';

interface NodeAttrs {
  x: number;
  y: number;
  size: number;
  color: string;
  label: string;
  shape: string;
  opacity: number;
  labelVisibility: 'auto' | 'visible' | 'hidden';
}
interface EdgeAttrs {
  size: number;
  color: string;
  opacity: number;
  hidden: boolean;
  arrow: boolean;
}

const FONT = 'system-ui, -apple-system, "Segoe UI", Roboto, sans-serif';
const OVERLAY_ID = 'gx-overlay';

export const SIGMA_CAPABILITIES: RendererCapabilities = {
  id: 'sigma',
  maxComfortableNodes: 5000,
  edgeDash: false,
  hulls: true,
  nodeShapes: ['circle', 'square', 'diamond', 'triangle'],
  webgl2Required: true,
  // `labelVisibility` below shows any `isHovered` node's label whatever the label reducer decided.
  forcesHoverLabel: true,
};

/** A node closer than this to the viewport edge (px) is not "safely on screen" for keyboard navigation. */
const VISIBLE_MARGIN_PX = 24;

/**
 * Call counters for the tier-P harness, which runs this adapter against real sigma in Chrome and needs to prove that a
 * hover costs no graph write and no full refresh. Nothing in the app passes one.
 */
export interface SigmaProbe {
  /** sigma's own `refresh()` (a full re-evaluation of every node and edge). */
  refresh(): void;
  /** sigma's own `scheduleRender()` (an incremental repaint). */
  scheduleRender(): void;
  /** One finished sigma render (the `afterRender` event). */
  render(): void;
  /**
   * Hands the harness sigma's own picking read (`getHitAtPosition`, a viewport position inside the container -> the topmost
   * pickable hit, or null), so it can ask "which node does sigma resolve here" without going through mouse events.
   */
  hitTest?(hit: (p: { x: number; y: number }) => { kind: string; key: string } | null): void;
  /**
   * One pointer-driven `pickNode` (hover path): `ms` is the whole call, `rebuild` is non-null when it also rebuilt the hit-test
   * index (`ms` of the rebuild alone, node count indexed).
   */
  pointerPick?(ms: number, rebuild: { ms: number; nodes: number } | null): void;
}

export interface SigmaAdapterOptions {
  /**
   * sigma hides every edge while the camera moves, which is what keeps big windows at frame rate. `true` is the shipped
   * behaviour; a frame-rate measurement sets `false` to time frames with the edges drawn.
   */
  hideEdgesOnMove?: boolean;
  /**
   * Resolution divisor of sigma's picking framebuffer. The shipped value is 1 (full resolution); sigma's own default is 2,
   * which leaves a size-3 node (LOD 1) a 0-4 css px^2 pickable footprint at dpr 1. Exposed only so the tier-P harness can
   * reproduce the defect (red run); nothing in the app passes it.
   */
  pickingDownSizingRatio?: number;
  probe?: SigmaProbe;
}

function hexToRgba(hex: string, alpha: number): string {
  const h = hex.replace('#', '');
  const n = parseInt(h.length === 3 ? h.split('').map((c) => c + c).join('') : h, 16);
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${alpha})`;
}

/** Probes for WebGL2 and releases the probe context straight away (browsers cap live contexts, and every mount probes). */
function webgl2Available(): boolean {
  try {
    const gl = document.createElement('canvas').getContext('webgl2');
    if (gl == null) return false;
    gl.getExtension('WEBGL_lose_context')?.loseContext();
    return true;
  } catch (error) {
    console.warn('graph-explorer: WebGL2 probe failed', error);
    return false;
  }
}

/** A pushed hull with everything the overlay would otherwise recompute every frame. */
interface HullEntry {
  hull: RenderHull;
  /** Convex hull of the members, graph coordinates. */
  polygon: XYPoint[];
  /** Padded outline in viewport coordinates, valid while `view.key` equals the current camera / size / geometry key. */
  view: { key: string; outline: XYPoint[]; label: XYPoint } | null;
  colors: { fill: string; stroke: string } | null;
}

class SigmaAdapter implements RendererAdapter {
  readonly capabilities = SIGMA_CAPABILITIES;
  private readonly graph = new Graph<NodeAttrs, EdgeAttrs>({ type: 'directed', multi: true, allowSelfLoops: false });
  private readonly nodes = new Map<NodeId, RenderNode>();
  /**
   * Every edge the caller asked for, drawn or not. An edge whose endpoint is not (yet) in the graph is kept here and in
   * `waiting` and is placed the moment that endpoint arrives: GraphCanvas's snapshot counts an applied edge as done and
   * never sends it again.
   */
  private readonly edges = new Map<string, RenderEdge>();
  private readonly waiting = new Map<NodeId, Set<string>>();
  private sigma: Sigma<NodeAttrs, EdgeAttrs> | null = null;
  private el: HTMLElement | null = null;
  private overlay: HTMLCanvasElement | null = null;
  private theme: ThemeTokens | null = null;
  private hulls: HullEntry[] = [];
  private hullsByNode = new Map<NodeId, HullEntry[]>();
  private decorated = new Set<NodeId>();
  private cameraListener: ((s: CameraState) => void) | null = null;
  /** Bumped whenever a node is added, removed or moved: sigma's graph -> viewport mapping depends on the graph's extent. */
  private geometryVersion = 0;
  private clientRectCache: DOMRect | null = null;
  // ---- pointer picking (7aa7ca41 AC-UI54) ----
  private events: RendererEvents | null = null;
  /** Bumped whenever a node is added, removed, resized, re-meta'd or moved: the hit index is only valid for one value. */
  private pickVersion = 0;
  private hitIndex: HitIndex | null = null;
  private hitKey = '';
  private hitBuiltAt = 0;
  private hoveredId: NodeId | null = null;
  private lastPointer: { clientX: number; clientY: number; buttons: number; touch: boolean } | null = null;
  private reevalTimer: ReturnType<typeof setTimeout> | null = null;
  private pointerCleanup: (() => void) | null = null;

  constructor(private readonly options: SigmaAdapterOptions = {}) {}

  private color(slot: number): string {
    const p = this.theme?.palette ?? [];
    return p[slot % Math.max(1, p.length)] ?? '#888888';
  }

  private nodeAttrs(n: RenderNode): NodeAttrs {
    return {
      x: n.x,
      y: n.y,
      size: n.size,
      color: this.color(n.colorSlot),
      label: n.label ?? '',
      shape: n.shape,
      opacity: n.state === 'dimmed' ? DIMMED_ALPHA : n.expired ? EXPIRED_ALPHA : 1,
      labelVisibility: n.label === null ? 'hidden' : n.state === 'selected' || n.state === 'focused' ? 'visible' : 'auto',
    };
  }

  private edgeAttrs(e: RenderEdge): EdgeAttrs {
    return { size: e.width, color: this.color(e.colorSlot), opacity: e.dimmed ? DIMMED_ALPHA / 2 : EDGE_ALPHA, hidden: e.hidden, arrow: e.arrow };
  }

  private isDecorated(n: RenderNode): boolean {
    return n.meta || n.expired || n.pinned || n.state === 'selected' || n.state === 'focused' || n.state === 'match';
  }

  mount(el: HTMLElement, events: RendererEvents, theme: ThemeTokens): void {
    if (this.sigma !== null) return;
    if (!webgl2Available()) throw webgl2UnavailableError();
    this.theme = theme;
    this.el = el;
    const self = this;
    const sigma = new Sigma<NodeAttrs, EdgeAttrs>(this.graph, el, {
      primitives: {
        nodes: { shapes: [sdfCircle(), sdfSquare(), sdfTriangle(), sdfDiamond()], layers: [layerFill()] },
        edges: { paths: [pathLine()], extremities: [extremityArrow()] },
      },
      styles: {
        nodes: {
          x: { attribute: 'x' },
          y: { attribute: 'y' },
          shape: { attribute: 'shape' },
          color: { attribute: 'color' },
          size: (a: NodeAttrs, state: { isHovered: boolean }) => a.size + (state.isHovered ? 2 : 0),
          opacity: { attribute: 'opacity' },
          label: { attribute: 'label' },
          labelColor: () => self.theme?.text ?? '#888888',
          labelFont: FONT,
          labelVisibility: (a: NodeAttrs, state: { isHovered: boolean }) => (state.isHovered ? 'visible' : a.labelVisibility),
        },
        edges: {
          color: { attribute: 'color' },
          size: { attribute: 'size' },
          opacity: { attribute: 'opacity' },
          visibility: (a: EdgeAttrs) => (a.hidden ? 'hidden' : 'visible'),
          // `extremityArrow()` registers under the name 'arrow' (sigma/rendering); 'none' is the default head.
          head: (a: EdgeAttrs) => (a.arrow ? 'arrow' : 'none'),
        },
        stage: { background: () => self.theme?.bg ?? '#ffffff' },
      },
      settings: {
        renderEdgeLabels: false,
        enableNodeDrag: true,
        hideEdgesOnMove: this.options.hideEdgesOnMove ?? true,
        // 736d9428 (HIGH): sigma 4 resolves hover and click by reading ONE pixel of a picking framebuffer rendered at
        // 1/pickingDownSizingRatio resolution, and its default is 2. A size-3 node (LOD 1, render-model.ts importance 0 -> 3)
        // then owns a 0-4 css px^2 footprint at dpr 1. Measured in Chrome (tier-P, 1,500-node window, LOD 1, dpr 1, 40 aimed
        // node centres): ratio 2 -> 11/40 hover and 11/40 click; ratio 1 -> 38/40 and 38/40. Full-resolution picking costs
        // frame time only in the picking pass; AC-G41 is re-measured at ratio 1 (perf/out/ac-g41.json).
        pickingDownSizingRatio: this.options.pickingDownSizingRatio ?? 1,
      },
    });
    this.sigma = sigma;
    this.events = events;
    this.attachProbe(sigma);
    this.silenceGpuHover(sigma);
    // sigma's mouse captor resolves click / dblclick / down / up / rightClick (and so the drag session) through this one read.
    (sigma as unknown as { getHitAtPosition: (p: XYPoint) => { kind: string; key: string } | null }).getHitAtPosition = (p) => {
      const id = this.pickNode(p.x, p.y);
      return id === null ? null : { kind: 'node', key: id };
    };

    const overlay = sigma.createCanvas(OVERLAY_ID, { style: { position: 'absolute', inset: '0', pointerEvents: 'none' } });
    overlay.setAttribute('aria-hidden', 'true');
    this.overlay = overlay;
    sigma.on('afterRender', () => this.drawOverlay());

    sigma.on('clickNode', ({ node, event }) => {
      const o = event.original;
      events.onNodeClick(node, { shift: 'shiftKey' in o && o.shiftKey, meta: 'metaKey' in o && (o.metaKey || o.ctrlKey) });
    });
    sigma.on('doubleClickNode', ({ node, preventSigmaDefault }) => {
      preventSigmaDefault();
      events.onNodeDoubleClick(node);
    });
    this.bindPointer(el);
    sigma.on('clickStage', () => events.onStageClick());
    sigma.on('nodeDragEnd', ({ node }) => {
      const x = this.graph.getNodeAttribute(node, 'x');
      const y = this.graph.getNodeAttribute(node, 'y');
      const cur = this.nodes.get(node);
      if (cur !== undefined) this.nodes.set(node, { ...cur, x, y });
      this.geometryVersion++;
      this.pickVersion++;
      this.refreshHullsFor([node]);
      events.onNodeDragEnd(node, { x, y });
    });
    sigma.on('webglContextLost', () => events.onContextLost());
    this.cameraListener = (s) => {
      events.onCameraChange({ x: s.x, y: s.y, ratio: s.ratio, angle: s.angle });
      this.scheduleHoverReeval();
    };
    sigma.getCamera().on('updated', this.cameraListener);
  }

  destroy(): void {
    this.waiting.clear();
    const sigma = this.sigma;
    if (sigma === null) return;
    this.sigma = null;
    this.pointerCleanup?.();
    this.pointerCleanup = null;
    if (this.reevalTimer !== null) clearTimeout(this.reevalTimer);
    this.reevalTimer = null;
    this.events = null;
    this.hitIndex = null;
    this.hoveredId = null;
    this.lastPointer = null;
    if (this.cameraListener !== null) sigma.getCamera().off('updated', this.cameraListener);
    this.cameraListener = null;
    sigma.kill();
    this.overlay = null;
    this.el = null;
    this.graph.clear();
    this.nodes.clear();
    this.edges.clear();
    this.waiting.clear();
    this.decorated.clear();
    this.hulls = [];
    this.hullsByNode.clear();
    this.clientRectCache = null;
  }

  /** Counts sigma's own repaint work for the tier-P harness; a no-op unless a probe was given. */
  private attachProbe(sigma: Sigma<NodeAttrs, EdgeAttrs>): void {
    const probe = this.options.probe;
    if (probe === undefined) return;
    // `getHitAtPosition` is public at runtime but private in sigma's typings; the harness is its only caller.
    // sigma's own (GPU) picking read, captured before `mount` replaces `getHitAtPosition` with the CPU `pickNode`.
    const read = (sigma as unknown as { getHitAtPosition?: (p: XYPoint) => { kind: string; key: string } | null }).getHitAtPosition;
    if (read !== undefined) {
      const gpuHit = read.bind(sigma);
      probe.hitTest?.((p) => gpuHit(p));
    }
    const refresh = sigma.refresh.bind(sigma);
    sigma.refresh = (...args: Parameters<typeof sigma.refresh>) => {
      probe.refresh();
      return refresh(...args);
    };
    const scheduleRender = sigma.scheduleRender.bind(sigma);
    sigma.scheduleRender = (...args: Parameters<typeof sigma.scheduleRender>) => {
      probe.scheduleRender();
      return scheduleRender(...args);
    };
    sigma.on('afterRender', () => probe.render());
  }

  /** Places `e` in the graph when both endpoints exist; otherwise leaves it waiting for the missing one. */
  private placeEdge(e: RenderEdge): void {
    const g = this.graph;
    const missing = [e.source, e.target].filter((id) => !g.hasNode(id));
    if (missing.length > 0) {
      for (const id of missing) {
        const set = this.waiting.get(id);
        if (set === undefined) this.waiting.set(id, new Set([e.id]));
        else set.add(e.id);
      }
      return;
    }
    if (g.hasEdge(e.id)) g.replaceEdgeAttributes(e.id, this.edgeAttrs(e));
    else g.addDirectedEdgeWithKey(e.id, e.source, e.target, this.edgeAttrs(e));
  }

  /** Stops tracking edge `key`: out of the wanted set and out of every `waiting` set that names it. */
  private forgetEdge(key: string): void {
    const e = this.edges.get(key);
    this.edges.delete(key);
    if (e === undefined) return;
    for (const end of [e.source, e.target]) {
      const set = this.waiting.get(end);
      if (set === undefined) continue;
      set.delete(key);
      if (set.size === 0) this.waiting.delete(end);
    }
  }

  /** Test seam: ids that still have edges waiting for them (the bookkeeping must not retain ids that are gone for good). */
  waitingIds(): NodeId[] {
    return [...this.waiting.keys()];
  }

  /** A node arrived: place the edges that were waiting for it. */
  private releaseWaitingEdges(id: NodeId): void {
    const ids = this.waiting.get(id);
    if (ids === undefined) return;
    this.waiting.delete(id);
    for (const eid of ids) {
      const e = this.edges.get(eid);
      if (e !== undefined) this.placeEdge(e);
    }
  }

  apply(delta: GraphDelta): void {
    const g = this.graph;
    // Ids whose graph position (or existence) changed: only hulls with one of them as a member are recomputed.
    const moved = new Set<NodeId>();
    for (const n of delta.addNodes ?? []) {
      const known = this.nodes.get(n.id);
      if (known === undefined || known.x !== n.x || known.y !== n.y) moved.add(n.id);
      if (known === undefined || known.x !== n.x || known.y !== n.y || known.size !== n.size || known.meta !== n.meta) this.pickVersion++;
      this.nodes.set(n.id, n);
      if (g.hasNode(n.id)) g.replaceNodeAttributes(n.id, this.nodeAttrs(n));
      else g.addNode(n.id, this.nodeAttrs(n));
      if (this.isDecorated(n)) this.decorated.add(n.id);
      else this.decorated.delete(n.id);
    }
    for (const u of delta.updateNodes ?? []) {
      const cur = this.nodes.get(u.id);
      if (cur === undefined || !g.hasNode(u.id)) continue;
      const next: RenderNode = { ...cur, ...u };
      if (next.x !== cur.x || next.y !== cur.y) moved.add(u.id);
      if (next.x !== cur.x || next.y !== cur.y || next.size !== cur.size || next.meta !== cur.meta) this.pickVersion++;
      this.nodes.set(u.id, next);
      g.replaceNodeAttributes(u.id, this.nodeAttrs(next));
      if (this.isDecorated(next)) this.decorated.add(u.id);
      else this.decorated.delete(u.id);
    }
    for (const id of delta.removeNodes ?? []) {
      if (g.hasNode(id)) {
        // graphology drops the incident edges with the node; keep the ones still wanted so they return with it. O(degree).
        // The entry lives only while one of those edges is still wanted: `removeEdges` (which diffRender sends in the same
        // delta once the node leaves the snapshot) prunes it through `forgetEdge`, so a node removed for good leaves nothing.
        g.forEachEdge(id, (key) => {
          const set = this.waiting.get(id);
          if (set === undefined) this.waiting.set(id, new Set([key]));
          else set.add(key);
        });
        g.dropNode(id);
        moved.add(id);
        this.pickVersion++;
        if (this.hoveredId === id) this.setHovered(null, 0, 0);
      }
      this.nodes.delete(id);
      this.decorated.delete(id);
    }
    for (const n of delta.addNodes ?? []) this.releaseWaitingEdges(n.id);
    for (const e of delta.addEdges ?? []) {
      if (e.source === e.target) continue;
      this.edges.set(e.id, e);
      this.placeEdge(e);
    }
    for (const u of delta.updateEdges ?? []) {
      const cur = this.edges.get(u.id);
      if (cur === undefined) continue;
      const next: RenderEdge = { ...cur, ...u };
      this.edges.set(u.id, next);
      if (g.hasEdge(u.id)) g.replaceEdgeAttributes(u.id, this.edgeAttrs(next));
    }
    for (const id of delta.removeEdges ?? []) {
      if (g.hasEdge(id)) g.dropEdge(id);
      this.forgetEdge(id);
    }
    if (moved.size > 0) {
      this.geometryVersion++;
      this.refreshHullsFor(moved);
    }
    this.sigma?.scheduleRender();
  }

  setTheme(t: ThemeTokens): void {
    this.theme = t;
    for (const [id, n] of this.nodes) if (this.graph.hasNode(id)) this.graph.replaceNodeAttributes(id, this.nodeAttrs(n));
    for (const [id, e] of this.edges) if (this.graph.hasEdge(id)) this.graph.replaceEdgeAttributes(id, this.edgeAttrs(e));
    for (const entry of this.hulls) entry.colors = null;
    // Sigma re-evaluates the stage style only on a graph-state change and `refreshStageStyle` is private, so a theme
    // switch sets the container background itself (measured in a real browser by src/canvas/perf/run.mjs).
    if (this.el !== null) this.el.style.backgroundColor = t.bg;
    this.sigma?.refresh();
  }

  private hullPolygon(h: RenderHull): XYPoint[] {
    const pts: XYPoint[] = [];
    for (const id of h.memberIds) {
      const n = this.nodes.get(id);
      if (n !== undefined) pts.push({ x: n.x, y: n.y });
    }
    return convexHull(pts);
  }

  /** Recomputes the polygon of every hull that has one of `ids` as a member (a hull's members change position with them). */
  private refreshHullsFor(ids: Iterable<NodeId>): void {
    const touched = new Set<HullEntry>();
    for (const id of ids) for (const entry of this.hullsByNode.get(id) ?? []) touched.add(entry);
    for (const entry of touched) {
      entry.polygon = this.hullPolygon(entry.hull);
      entry.view = null;
    }
  }

  setHulls(h: readonly RenderHull[]): void {
    this.hulls = h.map((hull): HullEntry => ({ hull, polygon: this.hullPolygon(hull), view: null, colors: null }));
    this.hullsByNode = new Map();
    for (const entry of this.hulls) {
      for (const id of entry.hull.memberIds) {
        const list = this.hullsByNode.get(id);
        if (list === undefined) this.hullsByNode.set(id, [entry]);
        else list.push(entry);
      }
    }
    this.sigma?.scheduleRender();
  }

  setCamera(c: Partial<CameraState>, opts: { animate: boolean; durationMs?: number }): void {
    const cam = this.sigma?.getCamera();
    if (cam === undefined) return;
    if (opts.animate) {
      cam.animate(c, opts.durationMs !== undefined ? { duration: opts.durationMs } : {}).catch((error: unknown) => {
        console.warn('graph-explorer: camera animation failed', error);
      });
    } else {
      cam.cancelAnimation();
      cam.setState(c);
    }
  }

  getCamera(): CameraState {
    const s = this.sigma?.getCamera().getState();
    return s === undefined ? { x: 0.5, y: 0.5, ratio: 1, angle: 0 } : { x: s.x, y: s.y, ratio: s.ratio, angle: s.angle };
  }

  fitTo(ids: readonly NodeId[] | 'all', opts: { animate: boolean }): void {
    const sigma = this.sigma;
    if (sigma === null) return;
    const known = ids === 'all' ? [] : ids.filter((id) => this.graph.hasNode(id));
    if (ids === 'all' || known.length === 0) {
      this.setCamera({ x: 0.5, y: 0.5, ratio: 1, angle: 0 }, opts);
      return;
    }
    const framed = known.map((id) => sigma.graphToFramedGraph({ x: this.graph.getNodeAttribute(id, 'x'), y: this.graph.getNodeAttribute(id, 'y') }));
    const b = boundsOf(framed);
    if (b === null) return;
    const span = Math.max(b.maxX - b.minX, b.maxY - b.minY);
    this.setCamera({ x: (b.minX + b.maxX) / 2, y: (b.minY + b.maxY) / 2, ratio: Math.min(1, Math.max(0.02, span * 1.25, known.length === 1 ? 0.1 : 0)) }, opts);
  }

  /**
   * The container rect, read once per synchronous batch: callers project hundreds of points in one go (stub buttons, the
   * focus-level label filter) and a `getBoundingClientRect` per point forces layout each time. The memo is dropped at the
   * next microtask, so a later task always sees a fresh rect (the page may have scrolled or resized in between).
   */
  private clientRect(el: HTMLElement): DOMRect {
    if (this.clientRectCache === null) {
      this.clientRectCache = el.getBoundingClientRect();
      queueMicrotask(() => {
        this.clientRectCache = null;
      });
    }
    return this.clientRectCache;
  }

  graphToClient(p: XYPoint): XYPoint {
    const sigma = this.sigma;
    if (sigma === null || this.el === null) return { x: p.x, y: p.y };
    const v = sigma.graphToViewport(p);
    const r = this.clientRect(this.el);
    return { x: r.left + v.x, y: r.top + v.y };
  }

  nodePositions(): ReadonlyMap<NodeId, XYPoint> {
    const out = new Map<NodeId, XYPoint>();
    this.graph.forEachNode((id, a) => out.set(id, { x: a.x, y: a.y }));
    return out;
  }

  setPositions(p: ReadonlyMap<NodeId, XYPoint>): void {
    const moved: NodeId[] = [];
    for (const [id, pos] of p) {
      if (!this.graph.hasNode(id)) continue;
      this.graph.mergeNodeAttributes(id, { x: pos.x, y: pos.y });
      const cur = this.nodes.get(id);
      if (cur !== undefined) this.nodes.set(id, { ...cur, x: pos.x, y: pos.y });
      moved.push(id);
    }
    if (moved.length > 0) {
      this.geometryVersion++;
      this.pickVersion++;
      this.refreshHullsFor(moved);
    }
    this.sigma?.scheduleRender();
  }

  ensureVisible(id: NodeId, opts: { animate: boolean }): void {
    const sigma = this.sigma;
    if (sigma === null || !this.graph.hasNode(id)) return;
    const at = { x: this.graph.getNodeAttribute(id, 'x'), y: this.graph.getNodeAttribute(id, 'y') };
    const v = sigma.graphToViewport(at);
    const { width, height } = sigma.getDimensions();
    if (v.x >= VISIBLE_MARGIN_PX && v.x <= width - VISIBLE_MARGIN_PX && v.y >= VISIBLE_MARGIN_PX && v.y <= height - VISIBLE_MARGIN_PX) return;
    // The camera lives in sigma's framed-graph space (as in `fitTo`); centring changes x / y only, never the zoom.
    const framed = sigma.graphToFramedGraph(at);
    this.setCamera({ x: framed.x, y: framed.y }, opts.animate ? { animate: true, durationMs: CAMERA_ANIMATION_MS } : { animate: false });
  }

  nearestInDirection(from: NodeId, dir: Direction): NodeId | null {
    const sigma = this.sigma;
    if (sigma === null) return nearestInDirection(this.nodePositions(), from, dir);
    // Screen axes (y grows downward), so "up" means up on the screen whatever the graph's own y orientation is.
    const screen = new Map<NodeId, XYPoint>();
    this.graph.forEachNode((id, a) => screen.set(id, sigma.graphToViewport({ x: a.x, y: a.y })));
    return nearestInDirection(screen, from, dir);
  }


  // ---- pointer picking (7aa7ca41 AC-UI54) ----

  /**
   * Switches off sigma's GPU hover resolver (an async read of the picking framebuffer per pointer move and per rendered frame):
   * hover is driven by `pickNode` instead, and leaving both running would draw two nodes as hovered. The resolver is private
   * API, so a missing one is reported rather than assumed.
   */
  private silenceGpuHover(sigma: Sigma<NodeAttrs, EdgeAttrs>): void {
    const resolver = (sigma as unknown as { internals?: { hoverResolver?: { request?: () => void } } }).internals?.hoverResolver;
    if (resolver === undefined || typeof resolver.request !== 'function') {
      console.warn('graph-explorer: sigma hover resolver not found; GPU hover stays on next to the CPU pick (two nodes may draw as hovered)');
      return;
    }
    resolver.request = () => undefined;
  }

  /** Screen-space view of every node sigma draws; draw order is graph insertion order (sigma sets no zIndex here). */
  private hitPoints(sigma: Sigma<NodeAttrs, EdgeAttrs>): HitPoint[] {
    const points: HitPoint[] = [];
    let order = 0;
    for (const [id, n] of this.nodes) {
      order++;
      if (!this.graph.hasNode(id)) continue;
      const v = sigma.graphToViewport({ x: this.graph.getNodeAttribute(id, 'x'), y: this.graph.getNodeAttribute(id, 'y') });
      points.push({ id, x: v.x, y: v.y, drawnRadius: sigma.scaleSize(n.size), zIndex: 0, order, meta: n.meta });
    }
    return points;
  }

  /**
   * Makes `hitIndex` current. `allowStale` (the hover path) keeps an index younger than the camera mirror throttle, because a
   * rebuild projects every node and a pan would otherwise pay it on every pointer move; a trailing re-evaluation then corrects
   * the hover. Returns the rebuild's cost when one happened.
   */
  private ensureHitIndex(sigma: Sigma<NodeAttrs, EdgeAttrs>, allowStale: boolean): { ms: number; nodes: number } | null {
    const cam = sigma.getCamera().getState();
    const { width, height } = sigma.getDimensions();
    // sigma maps graph -> viewport through the node extent it measured at its LAST render, so the extent is part of the key: an
    // index built between an `apply` and the frame that renders it would otherwise outlive the frame that moves every node.
    const bbox = (sigma as unknown as { getBBox?: () => { x: readonly [number, number]; y: readonly [number, number] } }).getBBox?.();
    const extent = bbox === undefined ? '' : `${bbox.x[0]},${bbox.x[1]},${bbox.y[0]},${bbox.y[1]}`;
    const key = `${cam.x}|${cam.y}|${cam.ratio}|${cam.angle}|${width}x${height}|${extent}|${this.pickVersion}`;
    if (this.hitIndex !== null && key === this.hitKey) return null;
    const now = performance.now();
    if (allowStale && this.hitIndex !== null && now - this.hitBuiltAt < CAMERA_MIRROR_THROTTLE_MS) {
      this.scheduleHoverReeval();
      return null;
    }
    const points = this.hitPoints(sigma);
    this.hitIndex = buildHitIndex(points, { width, height });
    this.hitKey = key;
    this.hitBuiltAt = performance.now();
    return { ms: this.hitBuiltAt - now, nodes: points.length };
  }

  pickNode(x: number, y: number): NodeId | null {
    const sigma = this.sigma;
    if (sigma === null) return null;
    this.ensureHitIndex(sigma, false);
    return this.hitIndex?.query(x, y) ?? null;
  }

  private setHovered(id: NodeId | null, clientX: number, clientY: number): void {
    if (id === this.hoveredId) return;
    const sigma = this.sigma;
    const prev = this.hoveredId;
    this.hoveredId = id;
    if (sigma !== null) {
      if (prev !== null && this.graph.hasNode(prev)) sigma.setNodeState(prev, { isHovered: false });
      if (id !== null && this.graph.hasNode(id)) sigma.setNodeState(id, { isHovered: true });
    }
    this.events?.onNodeHover(id, clientX, clientY);
  }

  /** Hover for a pointer at client position (`clientX`, `clientY`); times the pick for the tier-P probe. */
  private hoverAt(clientX: number, clientY: number): void {
    const sigma = this.sigma;
    const el = this.el;
    if (sigma === null || el === null) return;
    const t0 = performance.now();
    const r = this.clientRect(el);
    const rebuild = this.ensureHitIndex(sigma, true);
    const id = this.hitIndex?.query(clientX - r.left, clientY - r.top) ?? null;
    this.options.probe?.pointerPick?.(performance.now() - t0, rebuild);
    this.setHovered(id, clientX, clientY);
  }

  /** The camera moved or the index went stale under a resting pointer: re-resolve hover once the throttle window has passed. */
  private scheduleHoverReeval(): void {
    if (this.reevalTimer !== null || this.lastPointer === null) return;
    this.reevalTimer = setTimeout(() => {
      this.reevalTimer = null;
      const p = this.lastPointer;
      if (p === null || this.sigma === null || (p.buttons !== 0 && !p.touch)) return;
      this.hoverAt(p.clientX, p.clientY);
    }, CAMERA_MIRROR_THROTTLE_MS);
  }

  private bindPointer(el: HTMLElement): void {
    const onMove = (e: PointerEvent): void => {
      const touch = e.pointerType === 'touch';
      this.lastPointer = { clientX: e.clientX, clientY: e.clientY, buttons: e.buttons, touch };
      // a held button is a stage pan or a node drag: hover is not re-resolved until it is released
      if (e.buttons !== 0 && !touch) return;
      this.hoverAt(e.clientX, e.clientY);
    };
    const onLeave = (): void => {
      this.lastPointer = null;
      this.setHovered(null, 0, 0);
    };
    el.addEventListener('pointermove', onMove, { passive: true });
    el.addEventListener('pointerleave', onLeave, { passive: true });
    this.pointerCleanup = () => {
      el.removeEventListener('pointermove', onMove);
      el.removeEventListener('pointerleave', onLeave);
    };
  }

  private drawOverlay(): void {
    const sigma = this.sigma;
    const canvas = this.overlay;
    if (sigma === null || canvas === null) return;
    const ctx = canvas.getContext('2d');
    if (ctx === null) return;
    const { width, height } = sigma.getDimensions();
    const dpr = window.devicePixelRatio || 1;
    if (canvas.width !== Math.round(width * dpr) || canvas.height !== Math.round(height * dpr)) {
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
      canvas.style.width = `${width}px`;
      canvas.style.height = `${height}px`;
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);
    const theme = this.theme;
    if (theme === null) return;
    ctx.font = `12px ${FONT}`;
    ctx.textAlign = 'center';
    const cam = sigma.getCamera().getState();
    const viewKey = `${cam.x}|${cam.y}|${cam.ratio}|${cam.angle}|${width}x${height}|${this.geometryVersion}`;
    for (const entry of this.hulls) {
      if (entry.polygon.length < 3) continue;
      if (entry.view === null || entry.view.key !== viewKey) {
        const outline = padPolygon(entry.polygon.map((p) => sigma.graphToViewport(p)), HULL_PADDING_PX);
        entry.view = { key: viewKey, outline, label: centroid(outline) };
      }
      if (entry.colors === null) {
        const base = this.color(entry.hull.slot);
        entry.colors = { fill: hexToRgba(base, HULL_FILL_ALPHA), stroke: hexToRgba(base, HULL_STROKE_ALPHA) };
      }
      const { outline, label } = entry.view;
      ctx.beginPath();
      outline.forEach((p, i) => (i === 0 ? ctx.moveTo(p.x, p.y) : ctx.lineTo(p.x, p.y)));
      ctx.closePath();
      ctx.fillStyle = entry.colors.fill;
      ctx.fill();
      ctx.lineWidth = HULL_STROKE_PX;
      ctx.strokeStyle = entry.colors.stroke;
      ctx.stroke();
      ctx.fillStyle = theme.text;
      ctx.fillText(entry.hull.label, label.x, label.y);
    }
    for (const id of this.decorated) {
      const n = this.nodes.get(id);
      if (n === undefined || !this.graph.hasNode(id)) continue;
      const p = sigma.graphToViewport({ x: this.graph.getNodeAttribute(id, 'x'), y: this.graph.getNodeAttribute(id, 'y') });
      if (p.x < -40 || p.y < -40 || p.x > width + 40 || p.y > height + 40) continue;
      const r = sigma.scaleSize(n.size);
      const kind = this.color(n.colorSlot);
      if (n.meta) {
        ctx.lineWidth = 2;
        ctx.strokeStyle = kind;
        ctx.beginPath();
        ctx.arc(p.x, p.y, r + 3, 0, Math.PI * 2);
        ctx.stroke();
      }
      if (n.expired) {
        ctx.fillStyle = theme.bg;
        ctx.beginPath();
        ctx.arc(p.x, p.y, r * 0.5, 0, Math.PI * 2);
        ctx.fill();
      }
      if (n.state === 'selected') this.ring(ctx, p, r + 3, 3, theme.focus);
      if (n.state === 'focused') {
        this.ring(ctx, p, r + 4, 2, theme.bg);
        this.ring(ctx, p, r + 6, 4, theme.focus);
      }
      if (n.state === 'match') {
        ctx.setLineDash([4, 3]);
        this.ring(ctx, p, r + 3, 2, theme.focus);
        ctx.setLineDash([]);
      }
      if (n.pinned) {
        ctx.fillStyle = theme.text;
        ctx.fillRect(p.x + r * 0.7, p.y - r * 0.7 - 4, 4, 4);
      }
    }
  }

  private ring(ctx: CanvasRenderingContext2D, p: XYPoint, radius: number, width: number, color: string): void {
    ctx.lineWidth = width;
    ctx.strokeStyle = color;
    ctx.beginPath();
    ctx.arc(p.x, p.y, radius, 0, Math.PI * 2);
    ctx.stroke();
  }
}

export function createSigmaAdapter(options: SigmaAdapterOptions = {}): RendererAdapter {
  return new SigmaAdapter(options);
}
