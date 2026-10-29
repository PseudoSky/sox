/** The layout Web Worker: receives `{ id, job }`, replies `{ id, result }` or `{ id, error }`. No DOM, no network. */
import { computeLayoutJob, type LayoutJob } from './compute';

interface WorkerScope {
  onmessage: ((e: { data: { id: number; job: LayoutJob } }) => void) | null;
  postMessage(message: unknown): void;
}
const scope = self as unknown as WorkerScope;

scope.onmessage = (e) => {
  const { id, job } = e.data;
  try {
    scope.postMessage({ id, result: computeLayoutJob(job) });
  } catch (error) {
    scope.postMessage({ id, error: error instanceof Error ? error.message : String(error) });
  }
};
