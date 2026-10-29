/**
 * Connection lifecycle for one graph-store source: lazy single-flight open, in-flight accounting, idle release,
 * per-operation deadline and abort (API-CONTRACT.md B behavioural contract 6 and 7, AC-G19).
 *
 *  - `info()` never opens: `health()` reads state only.
 *  - The idle timer is armed only when the in-flight count reaches 0 and is cleared by the next operation, so a
 *    running query is never closed under itself. It is `unref()`ed: an idle source never keeps a process alive.
 *  - Every backend call goes through `OpContext.step`, which refuses to start once the operation is aborted or past
 *    `queryTimeoutMs` and rejects promptly if the signal fires while the call is pending.
 */
import { log } from '@adhd/sox-telemetry';
import { createGraphSourceError, isGraphSourceError } from '../../contract/errors';
import type { SourceHealth } from '../../contract/wire';
import type { OpenedStore, ReadBackend, StoreOpenRequest, StoreOpener, StoreReader } from './types';

export type TraceFn = (event: string, fields: Record<string, unknown>) => void;

export const defaultTrace: TraceFn = (event, fields) => log.warn(event, fields);

export interface SessionOptions {
  sourceId: string;
  request: StoreOpenRequest;
  opener: StoreOpener;
  idleReleaseMs: number;
  queryTimeoutMs: number;
  trace?: TraceFn;
  /** Called after the store is closed (idle release or `close()`), so the owner can drop state derived from it. */
  onReleased?: () => void;
}

/** What an operation gets: the open store's read surface plus abort-aware stepping. */
export interface OpContext {
  readonly backend: ReadBackend;
  readonly reader: StoreReader;
  /** Throws if the operation was aborted or timed out. Call before issuing a query. */
  check(): void;
  /** `check()`, then awaits `call()`, rejecting promptly if the operation is aborted or times out meanwhile. */
  step<T>(call: () => Promise<T>): Promise<T>;
}

const TIMEOUT = Symbol('queryTimeout');

/** Maps whatever an opener or the backend threw onto the closed `ErrorCode` set. */
export function mapStoreError(error: unknown, sourceId: string): Error {
  if (isGraphSourceError(error)) return error;
  const e = error as { name?: unknown; code?: unknown; message?: unknown } | null;
  const name = typeof e?.name === 'string' ? e.name : '';
  const code = typeof e?.code === 'string' ? e.code : '';
  const message = typeof e?.message === 'string' ? e.message : String(error);
  if (name === 'ConstraintError') return createGraphSourceError('E_BAD_REQUEST', message, { cause: error });
  if (/BUSY|LOCKED/i.test(code) || /database is locked|\bbusy\b|\blease\b/i.test(message)) {
    return createGraphSourceError('E_SOURCE_BUSY', `source '${sourceId}' is busy: ${message}`, { cause: error, hint: 'Retry shortly; another process holds the store.' });
  }
  if (/CANTOPEN|ENOENT|ERR_MODULE_NOT_FOUND|no such file/i.test(`${code} ${message}`)) {
    return createGraphSourceError('E_SOURCE_UNAVAILABLE', `source '${sourceId}' cannot be opened: ${message}`, { cause: error, hint: 'Check the configured database path.' });
  }
  return createGraphSourceError('E_INTERNAL', `source '${sourceId}' failed: ${message}`, { cause: error });
}

export class StoreSession {
  private store: OpenedStore | undefined;
  private opening: Promise<OpenedStore> | undefined;
  /** The handle being closed by `release()`. A new handle is not opened until it settles. */
  private closing: Promise<void> | undefined;
  private readonly inflight = new Set<Promise<unknown>>();
  private running = 0;
  private idleTimer: ReturnType<typeof setTimeout> | undefined;
  private state: SourceHealth = { state: 'idle' };
  private readonly trace: TraceFn;

  constructor(private readonly options: SessionOptions) {
    this.trace = options.trace ?? defaultTrace;
  }

  health(): SourceHealth {
    return this.state;
  }

  isOpen(): boolean {
    return this.store !== undefined;
  }

  /** Runs `work` against the (lazily opened) store under the caller's signal and the query deadline. */
  async run<T>(signal: AbortSignal, work: (ctx: OpContext) => Promise<T>): Promise<T> {
    if (signal.aborted) return Promise.reject(this.abortError(signal.reason));
    const op = new AbortController();
    const onAbort = (): void => op.abort(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => op.abort(TIMEOUT), this.options.queryTimeoutMs);
    timer.unref?.();
    this.running += 1;
    this.disarmIdle();
    const done = (async (): Promise<T> => {
      try {
        const opened = await this.race(op.signal, () => this.acquire());
        const ctx = this.contextFor(opened, op.signal);
        return await work(ctx);
      } catch (error) {
        return Promise.reject(mapStoreError(error, this.options.sourceId));
      }
    })();
    this.inflight.add(done);
    try {
      return await done;
    } finally {
      this.inflight.delete(done);
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      this.running -= 1;
      if (this.running === 0) this.armIdle();
    }
  }

  /** Waits for in-flight work, then releases the store. Idempotent; the source reopens lazily afterwards. */
  async close(): Promise<void> {
    this.disarmIdle();
    if (this.opening !== undefined) await Promise.allSettled([this.opening]);
    await Promise.allSettled([...this.inflight]);
    await this.release();
  }

  private contextFor(opened: OpenedStore, signal: AbortSignal): OpContext {
    const check = (): void => {
      if (signal.aborted) this.failAbort(signal.reason);
    };
    return {
      backend: opened.backend,
      reader: opened.reader,
      check,
      step: <T>(call: () => Promise<T>): Promise<T> => {
        check();
        return this.race(signal, call);
      },
    };
  }

  /** Throws the abort/timeout error for `reason` (synchronous twin of `abortError`, for `check()`). */
  private failAbort(reason: unknown): never {
    if (reason === TIMEOUT) {
      throw createGraphSourceError('E_SOURCE_TIMEOUT', `query exceeded ${this.options.queryTimeoutMs} ms`, { hint: 'Retry with a smaller window.' });
    }
    throw createGraphSourceError('E_SOURCE_TIMEOUT', 'query aborted', { cause: reason });
  }

  private abortError(reason: unknown): Error {
    return reason === TIMEOUT
      ? createGraphSourceError('E_SOURCE_TIMEOUT', `query exceeded ${this.options.queryTimeoutMs} ms`, { hint: 'Retry with a smaller window.' })
      : createGraphSourceError('E_SOURCE_TIMEOUT', 'query aborted', { cause: reason });
  }

  /** `call()` raced against `signal`; the abort listener is removed when `call()` wins, so nothing is left dangling. */
  private race<T>(signal: AbortSignal, call: () => Promise<T>): Promise<T> {
    if (signal.aborted) return Promise.reject(this.abortError(signal.reason));
    let off: (() => void) | undefined;
    const aborted = new Promise<never>((_, reject) => {
      const on = (): void => reject(this.abortError(signal.reason));
      signal.addEventListener('abort', on, { once: true });
      off = () => signal.removeEventListener('abort', on);
    });
    return Promise.race([call(), aborted]).finally(() => off?.());
  }

  private async acquire(): Promise<OpenedStore> {
    while (this.closing !== undefined) await Promise.allSettled([this.closing]);
    if (this.store !== undefined) return this.store;
    this.opening ??= this.openNow();
    return this.opening;
  }

  private async openNow(): Promise<OpenedStore> {
    try {
      const opened = await this.options.opener(this.options.request);
      this.store = opened;
      this.state = { state: 'ready' };
      return opened;
    } catch (error) {
      const mapped = mapStoreError(error, this.options.sourceId);
      const code = isGraphSourceError(mapped) ? mapped.code : 'E_INTERNAL';
      this.state = { state: 'unavailable', code, message: mapped.message };
      return Promise.reject(mapped);
    } finally {
      this.opening = undefined;
    }
  }

  private armIdle(): void {
    this.disarmIdle();
    if (this.store === undefined) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined;
      if (this.running > 0) return;
      this.release().catch((error: unknown) => {
        this.trace('graph_source.store.idle_release_failed', { sourceId: this.options.sourceId, error: error instanceof Error ? error.message : String(error) });
      });
    }, this.options.idleReleaseMs);
    this.idleTimer.unref?.();
  }

  private disarmIdle(): void {
    if (this.idleTimer !== undefined) clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
  }

  private async release(): Promise<void> {
    const store = this.store;
    this.store = undefined;
    if (this.state.state !== 'unavailable') this.state = { state: 'idle' };
    this.options.onReleased?.();
    if (store === undefined) {
      await Promise.allSettled([this.closing]);
      return;
    }
    const closing = store.close();
    this.closing = closing;
    void Promise.allSettled([closing]).then(() => {
      if (this.closing === closing) this.closing = undefined;
    });
    await closing;
  }
}
