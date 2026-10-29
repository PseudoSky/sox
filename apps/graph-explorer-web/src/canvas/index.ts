/**
 * Public surface of the canvas (G-8). The shell (G-11) mounts `SigmaGraphCanvasStage` in `AppSlots.stage` and passes
 * `createFa2LayoutEngine()` as `layoutEngine`; the Legend (G-9) must derive its entries from `createStyleBook`.
 */
export { GraphCanvas, type GraphCanvasProps } from './GraphCanvas';
export { GraphCanvasStage, type GraphCanvasStageProps } from './GraphCanvasStage';
export { SigmaGraphCanvasStage } from './sigma-stage';
export { CanvasControlsContext, useCanvasControls, type CanvasControls } from './controls';
export { createStyleBook, shapeFor, themeTokens, LIGHT_PALETTE, DARK_PALETTE } from './palette';
export { lodFor, selectLod, type LodLevel } from './lod';
export { labelReducer, labelBudget, LABEL_BUDGETS } from './labels';
export { createFa2LayoutEngine } from './layout';
export { mergePositions, seedAround } from './layout/merge';
export { MockRendererAdapter } from './adapter/mock';
export { runRendererAdapterContract } from './adapter/contract';
export type * from './adapter/types';
