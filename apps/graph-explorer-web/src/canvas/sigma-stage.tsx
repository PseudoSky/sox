/** The app-facing stage: `GraphCanvasStage` bound to the sigma adapter. Only `adapter/sigma.ts` imports sigma. */
import type { ReactElement } from 'react';
import { createSigmaAdapter } from './adapter/sigma';
import { GraphCanvasStage, type GraphCanvasStageProps } from './GraphCanvasStage';

export function SigmaGraphCanvasStage(props: Omit<GraphCanvasStageProps, 'createRenderer'>): ReactElement {
  return <GraphCanvasStage createRenderer={createSigmaAdapter} {...props} />;
}
