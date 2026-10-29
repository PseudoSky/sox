/**
 * Camera controls for the rest of the app (the search box centres a picked node, the table's "Open in canvas", the
 * rail's community focus). Provided by `GraphCanvasStage`; consumers get `null` when no canvas is mounted. Every camera
 * move honours `prefers-reduced-motion` (7aa7ca41 AC-UI11).
 */
import { createContext, useContext } from 'react';
import type { NodeId } from '@adhd/sox-graph-source/wire';

export interface CanvasControls {
  centerOn(id: NodeId): void;
  fitAll(): void;
  zoom(direction: 'in' | 'out'): void;
}

export const CanvasControlsContext = createContext<CanvasControls | null>(null);

export function useCanvasControls(): CanvasControls | null {
  return useContext(CanvasControlsContext);
}
