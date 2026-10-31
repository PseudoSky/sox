/**
 * `MockRendererAdapter` (7aa7ca41 AC-UI2): implements `RendererAdapter` without WebGL, records every call, holds the
 * rendered graph in memory and lets a test fire the renderer events. Every `GraphCanvas` vitest runs against it.
 */
import type { NodeId } from '@adhd/sox-graph-source/wire';
import type { CameraState } from '../../state/types';
import { nearestInDirection } from './geometry';
import { hitTest, type HitPoint } from './hit-test';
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

export interface MockCall {
  method: string;
  args: unknown[];
}

export interface MockRendererOptions {
  /** `mount` throws the WEBGL2_UNAVAILABLE UiError, as a real adapter without a GL context does. */
  failMount?: boolean;
  /** Fixed client offset added by `graphToClient` (default 0,0). */
  clientOrigin?: XYPoint;
  /**
   * Makes the mock camera-aware: `graphToViewport` becomes `(p - camera.xy) / ratio + size / 2` (graph units, a flat 2D
   * simplification of sigma's framed graph) and `ensureVisible` pans for real. Without it projection is the identity.
   */
  viewport?: { width: number; height: number };
  /** Reports `capabilities.forcesHoverLabel` (sigma does; the default mock does not). */
  forcesHoverLabel?: boolean;
}

/** Margin (viewport px) inside which a node counts as "not safely on screen" for `ensureVisible`. */
const VISIBLE_MARGIN_PX = 24;

export class MockRendererAdapter implements RendererAdapter {
  readonly capabilities: RendererCapabilities;

  readonly calls: MockCall[] = [];
  readonly nodes = new Map<NodeId, RenderNode>();
  readonly edges = new Map<string, RenderEdge>();
  hulls: readonly RenderHull[] = [];
  theme: ThemeTokens | null = null;
  mounted = false;
  destroyed = false;
  destroyCount = 0;
  private camera: CameraState = { x: 0.5, y: 0.5, ratio: 1, angle: 0 };
  private events: RendererEvents | null = null;
  private hovered: NodeId | null = null;
  /** Node a pointer-down picked (the drag-start target), until `emit.dragEnd` or the next pointer-down. */
  dragTarget: NodeId | null = null;

  constructor(private readonly options: MockRendererOptions = {}) {
    this.capabilities = {
      id: 'mock',
      maxComfortableNodes: 2000,
      edgeDash: true,
      hulls: true,
      nodeShapes: ['circle', 'square', 'diamond', 'triangle'],
      webgl2Required: false,
      forcesHoverLabel: options.forcesHoverLabel === true,
    };
  }

  private record(method: string, ...args: unknown[]): void {
    this.calls.push({ method, args });
  }

  callsTo(method: string): MockCall[] {
    return this.calls.filter((c) => c.method === method);
  }

  mount(el: HTMLElement, events: RendererEvents, theme: ThemeTokens): void {
    this.record('mount', el, theme);
    if (this.options.failMount === true) throw webgl2UnavailableError();
    this.events = events;
    this.theme = theme;
    this.mounted = true;
    this.destroyed = false;
  }

  destroy(): void {
    this.record('destroy');
    if (this.destroyed) return;
    this.destroyed = true;
    this.destroyCount++;
    this.mounted = false;
    this.events = null;
    this.nodes.clear();
    this.edges.clear();
    this.hulls = [];
    this.hovered = null;
    this.dragTarget = null;
  }

  apply(delta: GraphDelta): void {
    this.record('apply', delta);
    for (const n of delta.addNodes ?? []) this.nodes.set(n.id, { ...n });
    for (const u of delta.updateNodes ?? []) {
      const cur = this.nodes.get(u.id);
      if (cur !== undefined) this.nodes.set(u.id, { ...cur, ...u });
    }
    for (const id of delta.removeNodes ?? []) {
      this.nodes.delete(id);
      for (const [eid, e] of this.edges) if (e.source === id || e.target === id) this.edges.delete(eid);
    }
    for (const e of delta.addEdges ?? []) {
      if (this.nodes.has(e.source) && this.nodes.has(e.target)) this.edges.set(e.id, { ...e });
    }
    for (const u of delta.updateEdges ?? []) {
      const cur = this.edges.get(u.id);
      if (cur !== undefined) this.edges.set(u.id, { ...cur, ...u });
    }
    for (const id of delta.removeEdges ?? []) this.edges.delete(id);
  }

  setTheme(t: ThemeTokens): void {
    this.record('setTheme', t);
    this.theme = t;
  }

  setHulls(h: readonly RenderHull[]): void {
    this.record('setHulls', h);
    this.hulls = h;
  }

  setCamera(c: Partial<CameraState>, opts: { animate: boolean; durationMs?: number }): void {
    this.record('setCamera', c, opts);
    this.camera = { ...this.camera, ...c };
  }

  getCamera(): CameraState {
    return { ...this.camera };
  }

  fitTo(ids: readonly NodeId[] | 'all', opts: { animate: boolean }): void {
    this.record('fitTo', ids, opts);
  }

  /** Camera-aware only when `options.viewport` is set; the identity otherwise. */
  graphToViewport(p: XYPoint): XYPoint {
    const vp = this.options.viewport;
    if (vp === undefined) return { x: p.x, y: p.y };
    return { x: (p.x - this.camera.x) / this.camera.ratio + vp.width / 2, y: (p.y - this.camera.y) / this.camera.ratio + vp.height / 2 };
  }

  graphToClient(p: XYPoint): XYPoint {
    const o = this.options.clientOrigin ?? { x: 0, y: 0 };
    const v = this.graphToViewport(p);
    return { x: v.x + o.x, y: v.y + o.y };
  }

  ensureVisible(id: NodeId, opts: { animate: boolean }): void {
    this.record('ensureVisible', id, opts);
    const vp = this.options.viewport;
    const n = this.nodes.get(id);
    if (vp === undefined || n === undefined) return;
    const v = this.graphToViewport(n);
    const inside = v.x >= VISIBLE_MARGIN_PX && v.x <= vp.width - VISIBLE_MARGIN_PX && v.y >= VISIBLE_MARGIN_PX && v.y <= vp.height - VISIBLE_MARGIN_PX;
    if (inside) return;
    this.camera = { ...this.camera, x: n.x, y: n.y };
    this.events?.onCameraChange({ ...this.camera });
  }

  nodePositions(): ReadonlyMap<NodeId, XYPoint> {
    const out = new Map<NodeId, XYPoint>();
    for (const [id, n] of this.nodes) out.set(id, { x: n.x, y: n.y });
    return out;
  }

  setPositions(p: ReadonlyMap<NodeId, XYPoint>): void {
    this.record('setPositions', p);
    for (const [id, pos] of p) {
      const n = this.nodes.get(id);
      if (n !== undefined) this.nodes.set(id, { ...n, x: pos.x, y: pos.y });
    }
  }

  nearestInDirection(from: NodeId, dir: Direction): NodeId | null {
    this.record('nearestInDirection', from, dir);
    return nearestInDirection(this.nodePositions(), from, dir);
  }

  /** CPU hit-test over the nodes as projected by `graphToViewport` (identity unless `options.viewport` is set). */
  pickNode(x: number, y: number): NodeId | null {
    this.record('pickNode', x, y);
    if (!this.mounted) return null;
    const points: HitPoint[] = [];
    let order = 0;
    for (const [id, n] of this.nodes) {
      order++;
      const v = this.graphToViewport(n);
      points.push({ id, x: v.x, y: v.y, drawnRadius: n.size, zIndex: 0, order, meta: n.meta });
    }
    return hitTest(points, x, y);
  }

  // ---- test controls: fire the renderer events a real adapter would emit ----
  emit = {
    click: (id: NodeId, mods: { shift?: boolean; meta?: boolean } = {}): void =>
      this.events?.onNodeClick(id, { shift: mods.shift === true, meta: mods.meta === true }),
    doubleClick: (id: NodeId): void => this.events?.onNodeDoubleClick(id),
    hover: (id: NodeId | null, x = 0, y = 0): void => this.events?.onNodeHover(id, x, y),
    dragEnd: (id: NodeId, pos: XYPoint): void => this.events?.onNodeDragEnd(id, pos),
    stageClick: (): void => this.events?.onStageClick(),
    camera: (c: CameraState): void => {
      this.camera = { ...c };
      this.events?.onCameraChange({ ...c });
    },
    contextLost: (): void => this.events?.onContextLost(),
  };

  /**
   * Pointer helpers that behave like a real adapter: every node target is resolved by `pickNode` at the given canvas-relative
   * position (7aa7ca41 AC-UI54), then reported through the same events. `move` fires `onNodeHover` only when the picked node
   * changes. Each returns the node the pointer resolved to.
   */
  pointer = {
    move: (x: number, y: number, clientX: number = x, clientY: number = y): NodeId | null => {
      const id = this.pickNode(x, y);
      if (id !== this.hovered) {
        this.hovered = id;
        this.events?.onNodeHover(id, clientX, clientY);
      }
      return id;
    },
    leave: (): void => {
      if (this.hovered === null) return;
      this.hovered = null;
      this.events?.onNodeHover(null, 0, 0);
    },
    click: (x: number, y: number, mods: { shift?: boolean; meta?: boolean } = {}): NodeId | null => {
      const id = this.pickNode(x, y);
      if (id === null) this.events?.onStageClick();
      else this.events?.onNodeClick(id, { shift: mods.shift === true, meta: mods.meta === true });
      return id;
    },
    doubleClick: (x: number, y: number): NodeId | null => {
      const id = this.pickNode(x, y);
      if (id !== null) this.events?.onNodeDoubleClick(id);
      return id;
    },
    /** Pointer-down: the node a drag would start on (null = a stage pan). */
    down: (x: number, y: number): NodeId | null => {
      this.dragTarget = this.pickNode(x, y);
      return this.dragTarget;
    },
    /** Right-click / long-press target: the node the context menu would open for. */
    contextMenu: (x: number, y: number): NodeId | null => this.pickNode(x, y),
  };
}
