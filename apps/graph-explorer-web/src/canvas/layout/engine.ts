/**
 * The `LayoutEngine` implementation (UI-SPEC-components section 3; the interface and `NoopLayoutEngine` live in
 * `src/state/layout-engine.ts`). Jobs go to a `LayoutRunner`: a Web Worker in the browser (7aa7ca41 AC-G42: layout never
 * blocks the main thread), or the same computation inline where no Worker exists (tests, SSR, very old browsers).
 */
import type { NodeId } from '@adhd/sox-graph-source/wire';
import type { LayoutAllRequest, LayoutEngine, LayoutPlaceRequest, XY } from '../../state/layout-engine';
import { LAYOUT_ALL_BUDGET_MS } from '../limits';
import { computeLayoutJob, type LayoutJob, type PosTuple } from './compute';

/**
 * Resolves with positions, or rejects with an `AbortError` as soon as `signal` aborts. `dispose` (optional) releases
 * whatever the runner holds between jobs (a worker); it is idempotent and not terminal: the next job starts afresh.
 */
export interface LayoutRunner {
  (job: LayoutJob, signal: AbortSignal): Promise<PosTuple[]>;
  dispose?(): void;
}

/** The engine the canvas builds: a `LayoutEngine` that can also release its runner's resources. */
export interface DisposableLayoutEngine extends LayoutEngine {
  /** Terminates an in-flight job (it rejects with `AbortError`) and the idle worker. Idempotent; the engine stays usable. */
  dispose(): void;
}

/** Disposes `engine` when it supports it (the store's `NoopLayoutEngine` and test doubles do not). */
export function disposeLayoutEngine(engine: LayoutEngine): void {
  const candidate = engine as Partial<DisposableLayoutEngine>;
  if (typeof candidate.dispose === 'function') candidate.dispose();
}

export function abortError(): Error {
  return new DOMException('The layout was aborted', 'AbortError');
}

/** Same computation on the calling thread, yielding one microtask first so callers never observe a synchronous result. */
export const inlineRunner: LayoutRunner = async (job, signal) => {
  await Promise.resolve();
  if (signal.aborted) throw abortError();
  const out = computeLayoutJob(job);
  if (signal.aborted) throw abortError();
  return out;
};

export interface WorkerLike {
  postMessage(message: unknown): void;
  terminate(): void;
  onmessage: ((e: { data: unknown }) => void) | null;
  onerror: ((e: { message?: string }) => void) | null;
}

export interface WorkerReply {
  id: number;
  result?: PosTuple[];
  error?: string;
}

/**
 * One worker, one job at a time. Aborting terminates the worker (a ForceAtlas2 batch cannot be interrupted from outside)
 * and the next job starts a fresh one. A second job started while one is in flight supersedes it: the first rejects with
 * `AbortError` and its worker is terminated (its result would be stale, and its reply handler must not be overwritten).
 * `dispose()` rejects any in-flight job the same way and terminates the idle worker.
 */
export function createWorkerRunner(factory: () => WorkerLike): LayoutRunner {
  let worker: WorkerLike | null = null;
  let nextId = 1;
  let cancelInflight: (() => void) | null = null;
  const run: LayoutRunner = (job, signal) =>
    new Promise<PosTuple[]>((resolve, reject) => {
      if (signal.aborted) {
        reject(abortError());
        return;
      }
      cancelInflight?.();
      const w = worker ?? factory();
      worker = w;
      const id = nextId++;
      const release = (): void => {
        signal.removeEventListener('abort', cancel);
        w.onmessage = null;
        w.onerror = null;
        if (cancelInflight === cancel) cancelInflight = null;
      };
      const discard = (): void => {
        w.terminate();
        if (worker === w) worker = null;
      };
      function cancel(): void {
        release();
        discard();
        reject(abortError());
      }
      cancelInflight = cancel;
      signal.addEventListener('abort', cancel, { once: true });
      w.onmessage = (e) => {
        const reply = e.data as WorkerReply;
        if (reply.id !== id) return;
        release();
        if (reply.error !== undefined) reject(new Error(reply.error));
        else resolve(reply.result ?? []);
      };
      w.onerror = (e) => {
        release();
        discard();
        reject(new Error(e.message ?? 'The layout worker failed'));
      };
      w.postMessage({ id, job });
    });
  run.dispose = (): void => {
    cancelInflight?.();
    if (worker !== null) {
      worker.terminate();
      worker = null;
    }
  };
  return run;
}

const toMap = (tuples: readonly PosTuple[]): Map<NodeId, XY> => new Map(tuples.map(([id, x, y]) => [id, { x, y }]));

export function createLayoutEngine(runner: LayoutRunner = inlineRunner): DisposableLayoutEngine {
  return {
    dispose(): void {
      runner.dispose?.();
    },
    async place(req: LayoutPlaceRequest): Promise<ReadonlyMap<NodeId, XY>> {
      if (req.signal.aborted) throw abortError();
      const anchor = req.anchor ?? { x: 0, y: 0 };
      const job: LayoutJob = {
        kind: 'place',
        incoming: req.incoming.map((n) => ({
          id: n.id,
          ...(n.x !== undefined && { x: n.x }),
          ...(n.y !== undefined && { y: n.y }),
        })),
        edges: req.edges.map((e) => ({ source: e.source, target: e.target })),
        pinned: [...req.pinned].map(([id, p]): PosTuple => [id, p.x, p.y]),
        anchor,
        budgetMs: req.budgetMs,
      };
      return toMap(await runner(job, req.signal));
    },
    async layoutAll(req: LayoutAllRequest): Promise<ReadonlyMap<NodeId, XY>> {
      if (req.signal.aborted) throw abortError();
      const job: LayoutJob = {
        kind: 'all',
        nodes: req.nodes.map((n) => ({
          id: n.id,
          ...(n.x !== undefined && { x: n.x }),
          ...(n.y !== undefined && { y: n.y }),
        })),
        edges: req.edges.map((e) => ({ source: e.source, target: e.target })),
        budgetMs: LAYOUT_ALL_BUDGET_MS,
      };
      return toMap(await runner(job, req.signal));
    },
  };
}
