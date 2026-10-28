// Typed styling tables: one place maps node kind -> shape/colour/size and edge rel -> colour.
// Colours are the validated categorical-slot pattern (dark theme); shape adds a second, colour-blind-safe channel.
import { sdfCircle, sdfDiamond, sdfSquare, sdfTriangle, layerFill, pathLine, extremityArrow } from 'sigma/rendering';
import type { EdgeRel, NodeKind } from './fixture';

export const KIND_SHAPE: Record<NodeKind, string> = {
  function: 'circle', class: 'square', file: 'triangle', module: 'diamond',
  memory: 'circle', entity: 'square', issue: 'triangle', community: 'diamond',
};
export const KIND_COLOR: Record<NodeKind, string> = {
  function: '#4e9af1', class: '#f0883e', file: '#3fb950', module: '#d2a8ff',
  memory: '#ff7b72', entity: '#e3b341', issue: '#56d4dd', community: '#ffffff',
};
export const REL_COLOR: Record<EdgeRel, string> = {
  CALLS: '#4e9af1', IMPORTS: '#8b949e', DEFINES: '#3fb950', REFERENCES: '#e3b341', LINKS: '#ff7b72',
};

const shapes = [sdfCircle(), sdfSquare(), sdfTriangle(), sdfDiamond()];

export const primitives = {
  nodes: { shapes, layers: [layerFill()] },
  edges: { paths: [pathLine()], extremities: [extremityArrow()] },
};

export const styles = {
  nodes: [
    {
      shape: { attribute: 'kind', dict: KIND_SHAPE },
      color: { attribute: 'kind', dict: KIND_COLOR },
      size: { attribute: 'size' },
      label: { attribute: 'label' },
      labelColor: '#c9d1d9',
    },
  ],
  edges: [{ color: { attribute: 'rel', dict: REL_COLOR }, size: 1, opacity: 0.4 }],
  stage: { background: '#0f1218' },
};
