/**
 * `MockRendererAdapter` (7aa7ca41 AC-UI2): implements `RendererAdapter` without WebGL, records every call, holds the
 * rendered graph in memory and lets a test fire the renderer events. Every `GraphCanvas` vitest runs against it.
 */
import type { NodeId } from '@adhd/sox-graph-source/wire';
import type { CameraState } from '../../state/types';
import { nearestInDirection } from './geometry';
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
}

export class MockRendererAdapter implements RendererAdapter {
  readonly capabilities: RendererCapabilities = {
    id: 'mock',
    maxComfortableNodes: 2000,
    edgeDash: true,
    hulls: true,
    nodeShapes: ['circle', 'square', 'diamond', 'triangle'],
    webgl2Required: false,
  };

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

  constructor(private readonly options: MockRendererOptions = {}) {}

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

  graphToClient(p: XYPoint): XYPoint {
    const o = this.options.clientOrigin ?? { x: 0, y: 0 };
    return { x: p.x + o.x, y: p.y + o.y };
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
}
