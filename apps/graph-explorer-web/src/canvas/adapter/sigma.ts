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
 *  - Dashed edges are not drawn (`capabilities.edgeDash` is false): rel stays readable through colour, the legend,
 *    the inspector and the table, as UI-SPEC section 5 allows for WebGL sigma.
 */
import Graph from 'graphology';
import Sigma from 'sigma';
import { extremityArrow, layerFill, pathLine, sdfCircle, sdfDiamond, sdfSquare, sdfTriangle } from 'sigma/rendering';
import type { NodeId } from '@adhd/sox-graph-source/wire';
import type { CameraState } from '../../state/types';
import { DIMMED_ALPHA, EDGE_ALPHA, EXPIRED_ALPHA, HULL_FILL_ALPHA, HULL_PADDING_PX, HULL_STROKE_ALPHA, HULL_STROKE_PX } from '../limits';
import { boundsOf, centroid, convexHull, nearestInDirection, padPolygon } from './geometry';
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
};

function hexToRgba(hex: string, alpha: number): string {
  const h = hex.replace('#', '');
  const n = parseInt(h.length === 3 ? h.split('').map((c) => c + c).join('') : h, 16);
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${alpha})`;
}

function webgl2Available(): boolean {
  try {
    return document.createElement('canvas').getContext('webgl2') != null;
  } catch (error) {
    console.warn('graph-explorer: WebGL2 probe failed', error);
    return false;
  }
}

class SigmaAdapter implements RendererAdapter {
  readonly capabilities = SIGMA_CAPABILITIES;
  private readonly graph = new Graph<NodeAttrs, EdgeAttrs>({ type: 'directed', multi: true, allowSelfLoops: false });
  private readonly nodes = new Map<NodeId, RenderNode>();
  private readonly edges = new Map<string, RenderEdge>();
  private sigma: Sigma<NodeAttrs, EdgeAttrs> | null = null;
  private el: HTMLElement | null = null;
  private overlay: HTMLCanvasElement | null = null;
  private theme: ThemeTokens | null = null;
  private hulls: Array<{ hull: RenderHull; polygon: XYPoint[] }> = [];
  private decorated = new Set<NodeId>();
  private cameraListener: ((s: CameraState) => void) | null = null;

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
      settings: { renderEdgeLabels: false, enableNodeDrag: true, hideEdgesOnMove: true },
    });
    this.sigma = sigma;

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
    sigma.on('enterNode', ({ node, event }) => {
      const o = event.original;
      const r = el.getBoundingClientRect();
      events.onNodeHover(node, 'clientX' in o ? o.clientX : r.left + event.x, 'clientY' in o ? o.clientY : r.top + event.y);
    });
    sigma.on('leaveNode', () => events.onNodeHover(null, 0, 0));
    sigma.on('clickStage', () => events.onStageClick());
    sigma.on('nodeDragEnd', ({ node }) => {
      const x = this.graph.getNodeAttribute(node, 'x');
      const y = this.graph.getNodeAttribute(node, 'y');
      const cur = this.nodes.get(node);
      if (cur !== undefined) this.nodes.set(node, { ...cur, x, y });
      events.onNodeDragEnd(node, { x, y });
    });
    sigma.on('webglContextLost', () => events.onContextLost());
    this.cameraListener = (s) => events.onCameraChange({ x: s.x, y: s.y, ratio: s.ratio, angle: s.angle });
    sigma.getCamera().on('updated', this.cameraListener);
  }

  destroy(): void {
    const sigma = this.sigma;
    if (sigma === null) return;
    this.sigma = null;
    if (this.cameraListener !== null) sigma.getCamera().off('updated', this.cameraListener);
    this.cameraListener = null;
    sigma.kill();
    this.overlay = null;
    this.el = null;
    this.graph.clear();
    this.nodes.clear();
    this.edges.clear();
    this.decorated.clear();
    this.hulls = [];
  }

  apply(delta: GraphDelta): void {
    const g = this.graph;
    for (const n of delta.addNodes ?? []) {
      this.nodes.set(n.id, n);
      if (g.hasNode(n.id)) g.replaceNodeAttributes(n.id, this.nodeAttrs(n));
      else g.addNode(n.id, this.nodeAttrs(n));
      if (this.isDecorated(n)) this.decorated.add(n.id);
    }
    for (const u of delta.updateNodes ?? []) {
      const cur = this.nodes.get(u.id);
      if (cur === undefined || !g.hasNode(u.id)) continue;
      const next: RenderNode = { ...cur, ...u };
      this.nodes.set(u.id, next);
      g.replaceNodeAttributes(u.id, this.nodeAttrs(next));
      if (this.isDecorated(next)) this.decorated.add(u.id);
      else this.decorated.delete(u.id);
    }
    for (const id of delta.removeNodes ?? []) {
      if (g.hasNode(id)) g.dropNode(id);
      this.nodes.delete(id);
      this.decorated.delete(id);
      for (const [eid, e] of this.edges) if (e.source === id || e.target === id) this.edges.delete(eid);
    }
    for (const e of delta.addEdges ?? []) {
      if (!g.hasNode(e.source) || !g.hasNode(e.target) || e.source === e.target) continue;
      this.edges.set(e.id, e);
      if (g.hasEdge(e.id)) g.replaceEdgeAttributes(e.id, this.edgeAttrs(e));
      else g.addDirectedEdgeWithKey(e.id, e.source, e.target, this.edgeAttrs(e));
    }
    for (const u of delta.updateEdges ?? []) {
      const cur = this.edges.get(u.id);
      if (cur === undefined || !g.hasEdge(u.id)) continue;
      const next: RenderEdge = { ...cur, ...u };
      this.edges.set(u.id, next);
      g.replaceEdgeAttributes(u.id, this.edgeAttrs(next));
    }
    for (const id of delta.removeEdges ?? []) {
      if (g.hasEdge(id)) g.dropEdge(id);
      this.edges.delete(id);
    }
    this.hulls = this.hulls.map(({ hull }) => ({ hull, polygon: this.hullPolygon(hull) }));
    this.sigma?.scheduleRender();
  }

  setTheme(t: ThemeTokens): void {
    this.theme = t;
    for (const [id, n] of this.nodes) if (this.graph.hasNode(id)) this.graph.replaceNodeAttributes(id, this.nodeAttrs(n));
    for (const [id, e] of this.edges) if (this.graph.hasEdge(id)) this.graph.replaceEdgeAttributes(id, this.edgeAttrs(e));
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

  setHulls(h: readonly RenderHull[]): void {
    this.hulls = h.map((hull) => ({ hull, polygon: this.hullPolygon(hull) }));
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

  graphToClient(p: XYPoint): XYPoint {
    const sigma = this.sigma;
    if (sigma === null || this.el === null) return { x: p.x, y: p.y };
    const v = sigma.graphToViewport(p);
    const r = this.el.getBoundingClientRect();
    return { x: r.left + v.x, y: r.top + v.y };
  }

  nodePositions(): ReadonlyMap<NodeId, XYPoint> {
    const out = new Map<NodeId, XYPoint>();
    this.graph.forEachNode((id, a) => out.set(id, { x: a.x, y: a.y }));
    return out;
  }

  setPositions(p: ReadonlyMap<NodeId, XYPoint>): void {
    for (const [id, pos] of p) {
      if (!this.graph.hasNode(id)) continue;
      this.graph.mergeNodeAttributes(id, { x: pos.x, y: pos.y });
      const cur = this.nodes.get(id);
      if (cur !== undefined) this.nodes.set(id, { ...cur, x: pos.x, y: pos.y });
    }
    this.sigma?.scheduleRender();
  }

  nearestInDirection(from: NodeId, dir: Direction): NodeId | null {
    const sigma = this.sigma;
    if (sigma === null) return nearestInDirection(this.nodePositions(), from, dir);
    // Screen axes (y grows downward), so "up" means up on the screen whatever the graph's own y orientation is.
    const screen = new Map<NodeId, XYPoint>();
    this.graph.forEachNode((id, a) => screen.set(id, sigma.graphToViewport({ x: a.x, y: a.y })));
    return nearestInDirection(screen, from, dir);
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
    for (const { hull, polygon } of this.hulls) {
      if (polygon.length < 3) continue;
      const poly = padPolygon(polygon.map((p) => sigma.graphToViewport(p)), HULL_PADDING_PX);
      const base = this.color(hull.slot);
      ctx.beginPath();
      poly.forEach((p, i) => (i === 0 ? ctx.moveTo(p.x, p.y) : ctx.lineTo(p.x, p.y)));
      ctx.closePath();
      ctx.fillStyle = hexToRgba(base, HULL_FILL_ALPHA);
      ctx.fill();
      ctx.lineWidth = HULL_STROKE_PX;
      ctx.strokeStyle = hexToRgba(base, HULL_STROKE_ALPHA);
      ctx.stroke();
      const c = centroid(poly);
      ctx.fillStyle = theme.text;
      ctx.fillText(hull.label, c.x, c.y);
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

export function createSigmaAdapter(): RendererAdapter {
  return new SigmaAdapter();
}
