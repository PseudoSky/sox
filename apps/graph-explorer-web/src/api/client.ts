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
 *  - the caller's `AbortSignal` aborts both an in-flight attempt and a backoff sleep (`E_ABORTED`, never retried);
 *  - a request unanswered after `REQUEST_TIMEOUT_MS` is aborted client-side (`E_SOURCE_TIMEOUT`, not retried:
 *    the user decides whether to ask again with a smaller window);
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

export function createApiClient(options: ApiClientOptions = {}): ApiClient {
  const transport = options.fetch ?? ((input: Request): Promise<Response> => fetch(input));
  const sleep = options.sleep ?? abortableSleep;
  const random = options.random ?? Math.random;
  const timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;
  const maxRetries = options.maxRetries ?? RETRY_MAX_RETRIES;

  /** One attempt: transport failures, caller aborts and the client-side timeout become `UiRequestError`s. */
  async function attemptOnce(request: Request, operationId: string): Promise<Response> {
    const caller = request.signal;
    if (caller.aborted) throw abortedError(operationId);
    const controller = new AbortController();
    let timedOut = false;
    const forwardAbort = (): void => controller.abort();
    caller.addEventListener('abort', forwardAbort, { once: true });
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    // A transport that ignores its signal must still be cancellable, so the attempt races against the abort.
    const aborted = new Promise<never>((_resolve, reject) => {
      controller.signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), {
        once: true,
      });
    });
    try {
      return await Promise.race([transport(new Request(request, { signal: controller.signal })), aborted]);
    } catch (error) {
      if (caller.aborted) throw abortedError(operationId);
      if (timedOut) {
        throw new UiRequestError({
          code: 'E_SOURCE_TIMEOUT',
          message: `No response after ${timeoutMs} ms`,
          retryable: false,
          operationId,
          hint: 'Retry with a smaller window.',
        });
      }
      throw new UiRequestError(toUiError(error, operationId));
    } finally {
      clearTimeout(timer);
      caller.removeEventListener('abort', forwardAbort);
    }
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
