/**
 * The renderer seam (UI-SPEC-components section 3). Everything above `src/canvas/adapter/**` talks to a renderer only
 * through these types; sigma (or cytoscape, the documented fallback) is imported by exactly one module,
 * `adapter/sigma.ts` (7aa7ca41 AC-UI1). The adapter is dumb: it draws resolved visuals and emits events.
 */
import type { EdgeId, NodeId, StyleHint } from '@adhd/sox-graph-source/wire';
import type { CameraState } from '../../state/types';
import type { UiError } from '../../api/errors';

export type { CameraState, UiError };
export type NodeShape = 'circle' | 'square' | 'diamond' | 'triangle';
export type XYPoint = { x: number; y: number };

export interface StyleBook {
  node(kind: string): { colorSlot: number; shape: NodeShape; sizeBy: NonNullable<StyleHint['sizeBy']> };
  rel(rel: string): { colorSlot: number; dashed: boolean };
  hullSlot(communityId: NodeId): number;
}

export type RenderNodeState = 'default' | 'selected' | 'neighbor' | 'dimmed' | 'match' | 'focused';

export interface RenderNode {
  id: NodeId;
  x: number;
  y: number;
  /** px radius, resolved by the style book plus importance / memberCount. */
  size: number;
  colorSlot: number;
  shape: NodeShape;
  /** null = LOD says hide (the adapter never decides). */
  label: string | null;
  /** Ring + count badge. */
  meta: boolean;
  state: RenderNodeState;
  /** `WireNode.validTo` is in the past: drawn at alpha 0.45 with a hollow centre. */
  expired: boolean;
  pinned: boolean;
}

export interface RenderEdge {
  id: EdgeId;
  source: NodeId;
  target: NodeId;
  colorSlot: number;
  width: number;
  dashed: boolean;
  arrow: boolean;
  hidden: boolean;
  dimmed: boolean;
}

export interface RenderHull {
  id: NodeId;
  label: string;
  slot: number;
  memberIds: NodeId[];
}

export interface GraphDelta {
  addNodes?: RenderNode[];
  updateNodes?: Array<Partial<RenderNode> & { id: NodeId }>;
  removeNodes?: NodeId[];
  addEdges?: RenderEdge[];
  updateEdges?: Array<Partial<RenderEdge> & { id: EdgeId }>;
  removeEdges?: EdgeId[];
}

export interface RendererCapabilities {
  id: 'sigma' | 'cytoscape' | 'mock';
  /** Informs the LOD soft cap. */
  maxComfortableNodes: number;
  edgeDash: boolean;
  hulls: boolean;
  nodeShapes: readonly NodeShape[];
  webgl2Required: boolean;
  /**
   * The renderer itself labels the hovered node (sigma forces `isHovered` labels visible). The canvas then keeps one label
   * slot free so the hovered node can never push the drawn labels past the level budget (AC-G43, AC-UI6).
   */
  forcesHoverLabel: boolean;
}

export interface RendererEvents {
  onNodeClick(id: NodeId, e: { shift: boolean; meta: boolean }): void;
  onNodeDoubleClick(id: NodeId): void;
  onNodeHover(id: NodeId | null, clientX: number, clientY: number): void;
  onNodeDragEnd(id: NodeId, pos: { x: number; y: number }): void;
  onStageClick(): void;
  onCameraChange(c: CameraState): void;
  onContextLost(): void;
}

export interface ThemeTokens {
  bg: string;
  text: string;
  edge: string;
  focus: string;
  palette: readonly string[];
}

export type Direction = 'up' | 'down' | 'left' | 'right';

export interface RendererAdapter {
  readonly capabilities: RendererCapabilities;
  /** Throws UiError{code:'E_INTERNAL'} with message 'WEBGL2_UNAVAILABLE' if the context cannot be created. */
  mount(el: HTMLElement, events: RendererEvents, theme: ThemeTokens): void;
  /** Idempotent; frees the GL context. */
  destroy(): void;
  /** Batched; one repaint. */
  apply(delta: GraphDelta): void;
  setTheme(t: ThemeTokens): void;
  setHulls(h: readonly RenderHull[]): void;
  setCamera(c: Partial<CameraState>, opts: { animate: boolean; durationMs?: number }): void;
  getCamera(): CameraState;
  fitTo(ids: readonly NodeId[] | 'all', opts: { animate: boolean }): void;
  graphToClient(p: XYPoint): XYPoint;
  nodePositions(): ReadonlyMap<NodeId, XYPoint>;
  setPositions(p: ReadonlyMap<NodeId, XYPoint>): void;
  /** Keyboard navigation. */
  nearestInDirection(from: NodeId, dir: Direction): NodeId | null;
  /**
   * Pan (never zoom) the camera just enough that `id` is on screen; a node already inside the viewport leaves the
   * camera untouched. Used after every keyboard-focus move, because `nearestInDirection` searches all nodes (AC-UI45).
   */
  ensureVisible(id: NodeId, opts: { animate: boolean }): void;
  /**
   * The node under a pointer at (`x`, `y`), css px relative to the canvas element, or null. The single source of truth for
   * pointer targets (7aa7ca41 AC-UI54): hover, click, double-click, drag-start and the context menu all resolve through it. It is
   * a CPU nearest-node hit-test (`hit-test.ts`, hit radius `max(drawn radius, MIN_HIT_RADIUS_PX)`), never the renderer's
   * WebGL picking buffer.
   */
  pickNode(x: number, y: number): NodeId | null;
  screenshot?(): Promise<Blob>;
}

/** The `UiError` an adapter throws from `mount` when WebGL2 is unavailable. */
export const WEBGL2_UNAVAILABLE_MESSAGE = 'WEBGL2_UNAVAILABLE';
export function webgl2UnavailableError(): UiError {
  return { code: 'E_INTERNAL', message: WEBGL2_UNAVAILABLE_MESSAGE, retryable: false };
}
