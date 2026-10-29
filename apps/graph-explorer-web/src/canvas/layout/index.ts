/** Browser entry for the layout engine: a module Web Worker when available, the inline runner otherwise. */
import { createLayoutEngine, createWorkerRunner, inlineRunner, type DisposableLayoutEngine, type WorkerLike } from './engine';

export { createLayoutEngine, createWorkerRunner, disposeLayoutEngine, inlineRunner, abortError } from './engine';
export type { DisposableLayoutEngine, LayoutRunner, WorkerLike } from './engine';
export { anchorFor, maxDisplacement, mergePositions, seedAround } from './merge';

function newLayoutWorker(): WorkerLike {
  return new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' }) as unknown as WorkerLike;
}

/** `createFa2LayoutEngine()` is what the shell passes as `layoutEngine` (G-11 wires it). */
export function createFa2LayoutEngine(): DisposableLayoutEngine {
  return createLayoutEngine(typeof Worker === 'undefined' ? inlineRunner : createWorkerRunner(newLayoutWorker));
}
