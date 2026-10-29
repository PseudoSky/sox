/** Builders shared by the canvas specs (no test-framework import, so the production type-check can include it). */
import type { FrontierStub, WireEdge, WireNode } from '@adhd/sox-graph-source/wire';
import type { VisibleGraph } from '../state/selectors';
import type { StoredEdge, StoredNode, StoredStub } from '../state/types';
import { createLayoutEngine, inlineRunner } from './layout/engine';
import { createStyleBook } from './palette';
import type { GraphCanvasProps } from './GraphCanvas';
import { MockRendererAdapter } from './adapter/mock';

export const wnode = (id: string, over: Partial<WireNode> = {}): WireNode => ({ id, kind: 'entity', label: id, ...over });
export const wmeta = (id: string, memberCount: number, over: Partial<WireNode> = {}): WireNode =>
  wnode(id, { kind: 'community', label: `Community ${id}`, meta: { memberCount, memberKinds: {} }, ...over });
export const wedge = (source: string, target: string, over: Partial<WireEdge> = {}): WireEdge => {
  const rel = over.rel ?? 'RELATES_TO';
  return { id: `${source}|${rel}|${target}`, source, target, rel, ...over };
};
export const wstub = (anchor: string, hiddenCount: number, over: Partial<FrontierStub> = {}): FrontierStub => ({
  anchor,
  hiddenCount,
  direction: 'both',
  byRel: {},
  next: `cursor-${anchor}`,
  ...over,
});

const stored = (n: WireNode): StoredNode => ({ ...n, seq: 1, owners: ['overview'], lastTouched: 1 });

export function visibleGraph(nodes: readonly WireNode[], edges: readonly WireEdge[] = [], stubs: readonly FrontierStub[] = []): VisibleGraph {
  return {
    nodes: nodes.map(stored),
    edges: edges.map((e): StoredEdge => ({ ...e, seq: 1, owners: ['overview'] })),
    stubs: stubs.map((s): StoredStub => ({ ...s, seq: 1, root: 'overview' })),
  };
}

export const noop = (): void => undefined;

/** Complete props around a mock renderer and an inline (worker-free) FA2 engine; override what a spec cares about. */
export function canvasProps(over: Partial<GraphCanvasProps> & Pick<GraphCanvasProps, 'graph'>): GraphCanvasProps & { renderer: MockRendererAdapter } {
  const renderer = (over.renderer as MockRendererAdapter | undefined) ?? new MockRendererAdapter();
  return {
    styleBook: createStyleBook(null),
    theme: 'light',
    selection: { selectedId: null, hoveredId: null, keyboardFocusId: null },
    searchMatchIds: new Set(),
    camera: { x: 0.5, y: 0.5, ratio: 1, angle: 0 },
    reducedMotion: false,
    lod: 2,
    layoutEngine: createLayoutEngine(inlineRunner),
    onSelect: noop,
    onHover: noop,
    onFocus: noop,
    announce: noop,
    onExpandRequest: noop,
    onCollapseRequest: noop,
    onStubActivate: noop,
    onCameraChange: noop,
    onDragEnd: noop,
    onRendererError: noop,
    ...over,
    renderer,
  };
}
