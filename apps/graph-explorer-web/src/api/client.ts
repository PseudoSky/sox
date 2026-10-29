/**
 * The one HTTP seam of the app (9ff9ba0e AC-G38, AC-UI37): a generic `openapi-fetch` client typed by the generated
 * `paths`, wrapped with the error + retry policy. This is the only file that may call `fetch(`; there are no
 * per-endpoint functions here (operations are addressed through `OPS`, see ops.ts).
 *
 * Policy (9ff9ba0e AC-G39, AC-UI40):
 *  - every non-2xx body is normalised to a `UiRequestError` through `details.domainCode` (errors.ts);
 *  - a request is retried only when the normalised error says `retryable` (from `details.retryable`, or a
 *    transport failure `E_NETWORK`), never from the HTTP status; delay = min(8 s, 500 ms * 2^n) with jitter,
 *    at most `RETRY_MAX_RETRIES` retries after the first attempt;
 *  - the caller's `AbortSignal` aborts an in-flight attempt, a response body that is still being read, and a
 *    backoff sleep (`E_ABORTED`, never retried);
 *  - a request unanswered after `REQUEST_TIMEOUT_MS` is aborted client-side (`E_SOURCE_TIMEOUT`, not retried:
 *    the user decides whether to ask again with a smaller window); the same bound applies between body chunks, so
 *    a stalled body cannot hold a limiter slot forever;
 *  - no credentials, no auth header (owner decision 2026-10-22).
 */
import createClient, { type Client } from 'openapi-fetch';
import { REQUEST_TIMEOUT_MS, RETRY_BASE_DELAY_MS, RETRY_MAX_DELAY_MS, RETRY_MAX_RETRIES } from '../state/limits';
import { UiRequestError, abortedError, toUiError, uiErrorFromResponse, type UiError } from './errors';
import type { paths } from './generated/schema';
import { API_BASE } from './ops';

export type ApiClient = Client<paths>;

export interface RetryInfo {
  /** Zero-based index of the retry about to happen. */
  retry: number;
  delayMs: number;
  error: UiError;
}

export interface ApiClientOptions {
  /** Defaults to the same-origin `/api` mount. Tests pass an absolute loopback URL. */
  baseUrl?: string;
  /** Transport. Defaults to the platform `fetch`. */
  fetch?: (input: Request) => Promise<Response>;
  /** Backoff sleep; must reject with an `E_ABORTED` error when `signal` aborts. */
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  /** Jitter source in [0, 1). */
  random?: () => number;
  timeoutMs?: number;
  maxRetries?: number;
  onRetry?: (info: RetryInfo) => void;
}

/** Delay before retry number `retry` (zero-based): min(cap, base * 2^retry) scaled by jitter in [0.5, 1]. */
export function retryDelay(retry: number, random: () => number = Math.random): number {
  const exponential = Math.min(RETRY_MAX_DELAY_MS, RETRY_BASE_DELAY_MS * 2 ** retry);
  return Math.round(exponential * (0.5 + 0.5 * random()));
}

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) {
      reject(abortedError());
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(abortedError());
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/** Settle with `promise`, or reject with an `AbortError` as soon as `signal` aborts; the listener never outlives the race. */
function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(new DOMException('Aborted', 'AbortError'));
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

export function createApiClient(options: ApiClientOptions = {}): ApiClient {
  const transport = options.fetch ?? ((input: Request): Promise<Response> => fetch(input));
  const sleep = options.sleep ?? abortableSleep;
  const random = options.random ?? Math.random;
  const timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;
  const maxRetries = options.maxRetries ?? RETRY_MAX_RETRIES;

  /**
   * One attempt: transport failures, caller aborts and the client-side timeout become `UiRequestError`s. The abort
   * forwarder and the timeout stay armed until the response BODY is fully consumed (or fails, or is cancelled): the
   * returned response carries a guarded body whose reads race the abort and whose idle timer restarts per chunk.
   */
  async function attemptOnce(request: Request, operationId: string): Promise<Response> {
    const caller = request.signal;
    if (caller.aborted) throw abortedError(operationId);
    const controller = new AbortController();
    let timedOut = false;
    const forwardAbort = (): void => controller.abort();
    caller.addEventListener('abort', forwardAbort, { once: true });
    const onTimeout = (): void => {
      timedOut = true;
      controller.abort();
    };
    let timer = setTimeout(onTimeout, timeoutMs);
    const rearm = (): void => {
      clearTimeout(timer);
      timer = setTimeout(onTimeout, timeoutMs);
    };
    const release = (): void => {
      clearTimeout(timer);
      caller.removeEventListener('abort', forwardAbort);
    };
    const failure = (error: unknown): UiRequestError => {
      if (caller.aborted) return abortedError(operationId);
      if (timedOut) {
        return new UiRequestError({
          code: 'E_SOURCE_TIMEOUT',
          message: `No response after ${timeoutMs} ms`,
          retryable: false,
          operationId,
          hint: 'Retry with a smaller window.',
        });
      }
      return new UiRequestError(toUiError(error, operationId));
    };
    let response: Response;
    try {
      // A transport that ignores its signal must still be cancellable, so the attempt races against the abort.
      response = await raceAbort(transport(new Request(request, { signal: controller.signal })), controller.signal);
    } catch (error) {
      release();
      throw failure(error);
    }
    if (response.body === null) {
      release();
      return response;
    }
    const reader = response.body.getReader();
    const cancelUpstream = (reason: unknown): void => {
      reader.cancel(reason).catch((error: unknown) => {
        console.warn('graph-explorer: could not cancel the response body', error);
      });
    };
    const guarded = new ReadableStream<Uint8Array>({
      async pull(out) {
        rearm();
        try {
          const { done, value } = await raceAbort(reader.read(), controller.signal);
          if (done) {
            release();
            out.close();
          } else {
            out.enqueue(value);
          }
        } catch (error) {
          release();
          const err = failure(error);
          cancelUpstream(err);
          out.error(err);
        }
      },
      cancel(reason) {
        release();
        controller.abort();
        cancelUpstream(reason);
      },
    });
    return new Response(guarded, { status: response.status, statusText: response.statusText, headers: response.headers });
  }

  async function retryingFetch(request: Request): Promise<Response> {
    const operationId = new URL(request.url).pathname;
    for (let retry = 0; ; retry++) {
      let failure: UiError;
      try {
        const response = await attemptOnce(request.clone(), operationId);
        if (response.ok) return response;
        failure = uiErrorFromResponse(response.status, await response.text(), operationId);
      } catch (error) {
        failure = toUiError(error, operationId);
      }
      if (failure.code === 'E_ABORTED' || !failure.retryable || retry >= maxRetries) {
        throw new UiRequestError(failure);
      }
      const delayMs = retryDelay(retry, random);
      options.onRetry?.({ retry, delayMs, error: failure });
      await sleep(delayMs, request.signal);
    }
  }

  return createClient<paths>({
    baseUrl: options.baseUrl ?? API_BASE,
    fetch: retryingFetch,
    credentials: 'omit',
    // List parameters are comma-joined strings in the generated schema (AC-G78: repeated keys are rejected).
    querySerializer: { array: { style: 'form', explode: false } },
  });
}
