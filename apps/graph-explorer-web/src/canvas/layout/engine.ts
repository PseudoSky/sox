/**
 * The `LayoutEngine` implementation (UI-SPEC-components section 3; the interface and `NoopLayoutEngine` live in
 * `src/state/layout-engine.ts`). Jobs go to a `LayoutRunner`: a Web Worker in the browser (7aa7ca41 AC-G42: layout never
 * blocks the main thread), or the same computation inline where no Worker exists (tests, SSR, very old browsers).
 */
import type { NodeId } from '@adhd/sox-graph-source/wire';
import type { LayoutAllRequest, LayoutEngine, LayoutPlaceRequest, XY } from '../../state/layout-engine';
import { LAYOUT_ALL_BUDGET_MS } from '../limits';
import { computeLayoutJob, type LayoutJob, type PosTuple } from './compute';

/** Resolves with positions, or rejects with an `AbortError` as soon as `signal` aborts. */
export type LayoutRunner = (job: LayoutJob, signal: AbortSignal) => Promise<PosTuple[]>;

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
 * One long-lived worker, one job at a time. Aborting terminates the worker (a ForceAtlas2 batch cannot be interrupted
 * from outside) and the next job starts a fresh one.
 */
export function createWorkerRunner(factory: () => WorkerLike): LayoutRunner {
  let worker: WorkerLike | null = null;
  let nextId = 1;
  return (job, signal) =>
    new Promise<PosTuple[]>((resolve, reject) => {
      if (signal.aborted) {
        reject(abortError());
        return;
      }
      const w = worker ?? factory();
      worker = w;
      const id = nextId++;
      const cleanup = (): void => {
        signal.removeEventListener('abort', onAbort);
        w.onmessage = null;
        w.onerror = null;
      };
      const onAbort = (): void => {
        cleanup();
        w.terminate();
        if (worker === w) worker = null;
        reject(abortError());
      };
      signal.addEventListener('abort', onAbort, { once: true });
      w.onmessage = (e) => {
        const reply = e.data as WorkerReply;
        if (reply.id !== id) return;
        cleanup();
        if (reply.error !== undefined) reject(new Error(reply.error));
        else resolve(reply.result ?? []);
      };
      w.onerror = (e) => {
        cleanup();
        w.terminate();
        if (worker === w) worker = null;
        reject(new Error(e.message ?? 'The layout worker failed'));
      };
      w.postMessage({ id, job });
    });
}

const toMap = (tuples: readonly PosTuple[]): Map<NodeId, XY> => new Map(tuples.map(([id, x, y]) => [id, { x, y }]));

export function createLayoutEngine(runner: LayoutRunner = inlineRunner): LayoutEngine {
  return {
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
