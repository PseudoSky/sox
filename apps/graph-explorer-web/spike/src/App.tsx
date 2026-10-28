import type React from 'react';
import { SigmaContainer, useSigma } from '@react-sigma/core';
import '@react-sigma/core/lib/style.css';
import type Graph from 'graphology';
import { useEffect, useMemo } from 'react';
import type Sigma from 'sigma';
import { expandMeta, snapshot, type ExpandOptions, type ExpandResult } from './expand';
import { buildFixture, EDGE_RELS, NODE_KINDS, type EdgeAttrs, type NodeAttrs } from './fixture';
import { primitives, styles } from './theme';

export interface SpikeApi {
  sigma: Sigma;
  graph: Graph<NodeAttrs, EdgeAttrs>;
  expand: (metaId: string, opts?: ExpandOptions) => ExpandResult;
  /** sigma-resolved display data per node, read back from the renderer (not from our own tables). */
  displayOf: (id: string) => { shape?: string | undefined; color: string; size: number };
  edgeDisplayOf: (id: string) => { color: string };
  positionsOf: (ids: string[]) => Array<[number, number]>;
  counts: () => { nodes: number; edges: number; kinds: number; rels: number; meta: number };
}
declare global {
  interface Window {
    __spike?: SpikeApi;
    __ready?: boolean;
    __lastExpand?: ExpandResult | undefined;
  }
}

function Bridge({ graph }: { graph: Graph<NodeAttrs, EdgeAttrs> }): null {
  const sigma = useSigma<NodeAttrs, EdgeAttrs>();
  useEffect(() => {
    window.__spike = {
      sigma: sigma as unknown as Sigma,
      graph,
      expand: (metaId, opts) => {
        const r = expandMeta(graph, metaId, opts);
        sigma.refresh();
        return r;
      },
      displayOf: (id) => {
        const d = sigma.getNodeDisplayData(id);
        if (!d) throw new Error(`no display data for ${id}`);
        return { shape: d.shape, color: d.color, size: d.size };
      },
      edgeDisplayOf: (id) => {
        const d = sigma.getEdgeDisplayData(id);
        if (!d) throw new Error(`no display data for edge ${id}`);
        return { color: d.color };
      },
      positionsOf: (ids) => ids.map((id) => {
        const d = sigma.getNodeDisplayData(id);
        if (!d) throw new Error(`no display data for ${id}`);
        return [d.x, d.y];
      }),
      counts: () => ({
        nodes: graph.order,
        edges: graph.size,
        kinds: new Set(graph.mapNodes((_n, a) => a.kind)).size,
        rels: new Set(graph.mapEdges((_e, a) => a.rel)).size,
        meta: graph.filterNodes((_n, a) => a.meta).length,
      }),
    };
    // Click on a meta-node swaps it for its members (the real UI will call getCommunityMembers here).
    const onClick = ({ node }: { node: string }): void => {
      if (graph.hasNode(node) && graph.getNodeAttribute(node, 'meta')) {
        window.__lastExpand = window.__spike?.expand(node);
      }
    };
    sigma.on('clickNode', onClick);
    window.__ready = true;
    void snapshot;
    return () => {
      sigma.off('clickNode', onClick);
      delete window.__spike;
      window.__ready = false;
    };
  }, [sigma, graph]);
  return null;
}

export function App(): React.JSX.Element {
  const graph = useMemo(() => buildFixture(), []);
  return (
    <>
      <SigmaContainer
        graph={graph}
        style={{ width: '100%', height: '100%' }}
        options={{ primitives, styles, settings: { renderEdgeLabels: false } }}
      >
        <Bridge graph={graph} />
      </SigmaContainer>
      <div
        role="note"
        style={{ position: 'fixed', top: 8, left: 8, color: '#c9d1d9', font: '12px system-ui', pointerEvents: 'none' }}
      >
        {NODE_KINDS.length} kinds / {EDGE_RELS.length} rels
      </div>
    </>
  );
}
