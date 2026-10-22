/**
 * fire-and-trace.ts — 90ba140a AC-C9. Start an async task without awaiting it, but
 * never let its rejection go unhandled: a rejection (or a synchronous throw) is
 * handed to `onError` so the caller can trace it. Returns nothing; the caller
 * does not wait.
 */
export function fireAndTrace(fn: () => Promise<unknown>, onError: (err: unknown) => void): void {
  let started: Promise<unknown>;
  try {
    started = fn();
  } catch (err) {
    onError(err);
    return;
  }
  started.catch(onError);
}
