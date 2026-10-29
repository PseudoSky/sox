/**
 * Render-model diff: turns "what should be drawn" into the minimal `GraphDelta` for the adapter. Idempotent: diffing
 * identical input yields an empty delta, so a re-render that changed nothing costs the renderer nothing.
 */
import type { EdgeId, NodeId } from '@adhd/sox-graph-source/wire';
import type { GraphDelta, RenderEdge, RenderNode } from './adapter/types';

export interface RenderSnapshot {
  nodes: Map<NodeId, RenderNode>;
  edges: Map<EdgeId, RenderEdge>;
}

export const emptySnapshot = (): RenderSnapshot => ({ nodes: new Map(), edges: new Map() });

function changed<T extends object>(prev: T, next: T): Array<keyof T> {
  const keys: Array<keyof T> = [];
  for (const k of Object.keys(next) as Array<keyof T>) {
    if (prev[k] !== next[k]) keys.push(k);
  }
  return keys;
}

function partial<T extends object>(next: T, keys: ReadonlyArray<keyof T>): Partial<T> {
  const out: Partial<T> = {};
  for (const k of keys) out[k] = next[k];
  return out;
}

export function isEmptyDelta(d: GraphDelta): boolean {
  return (
    (d.addNodes?.length ?? 0) === 0 &&
    (d.updateNodes?.length ?? 0) === 0 &&
    (d.removeNodes?.length ?? 0) === 0 &&
    (d.addEdges?.length ?? 0) === 0 &&
    (d.updateEdges?.length ?? 0) === 0 &&
    (d.removeEdges?.length ?? 0) === 0
  );
}

/** Returns the delta and the snapshot the renderer will hold after applying it. */
export function diffRender(
  prev: RenderSnapshot,
  nodes: readonly RenderNode[],
  edges: readonly RenderEdge[],
): { delta: GraphDelta; next: RenderSnapshot } {
  const next = emptySnapshot();
  const delta: GraphDelta = {};
  const push = <K extends keyof GraphDelta>(key: K, value: NonNullable<GraphDelta[K]>[number]): void => {
    ((delta[key] ??= [] as unknown as NonNullable<GraphDelta[K]>) as unknown[]).push(value);
  };
  for (const n of nodes) {
    next.nodes.set(n.id, n);
    const before = prev.nodes.get(n.id);
    if (before === undefined) push('addNodes', n);
    else {
      const keys = changed(before, n);
      if (keys.length > 0) push('updateNodes', { id: n.id, ...partial(n, keys) });
    }
  }
  for (const id of prev.nodes.keys()) if (!next.nodes.has(id)) push('removeNodes', id);
  for (const e of edges) {
    next.edges.set(e.id, e);
    const before = prev.edges.get(e.id);
    if (before === undefined) push('addEdges', e);
    else {
      const keys = changed(before, e);
      if (keys.length > 0) push('updateEdges', { id: e.id, ...partial(e, keys) });
    }
  }
  for (const id of prev.edges.keys()) if (!next.edges.has(id)) push('removeEdges', id);
  return { delta, next };
}
