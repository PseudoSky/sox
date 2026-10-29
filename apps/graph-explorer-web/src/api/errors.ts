/**
 * Error normalisation (components spec section 2, API-CONTRACT B0). The wire body of any non-2xx response is
 * `ApiErrorBody { code, message, details? }`; `details.domainCode` + `details.retryable` decide everything. The HTTP
 * status is only a fallback when `details` is absent (framework-level failures) and is NEVER used to decide retry.
 */
import type { ApiErrorBody, ErrorCode, SourceId } from '@adhd/sox-graph-source/wire';

export const ERROR_CODES = [
  'E_BAD_REQUEST',
  'E_NOT_FOUND',
  'E_FORBIDDEN_HOST',
  'E_METHOD_NOT_ALLOWED',
  'E_SOURCE_UNAVAILABLE',
  'E_SOURCE_BUSY',
  'E_SOURCE_TIMEOUT',
  'E_UNSUPPORTED',
  'E_INTERNAL',
] as const satisfies readonly ErrorCode[];

/** Compile-time proof that `ERROR_CODES` lists every `ErrorCode` of the wire contract. */
type MissingErrorCodes = Exclude<ErrorCode, (typeof ERROR_CODES)[number]>;
export const ERROR_CODES_ARE_EXHAUSTIVE: [MissingErrorCodes] extends [never] ? true : never = true;

export type ClientErrorCode = 'E_NETWORK' | 'E_ABORTED' | 'E_SCHEMA_MISMATCH';

export interface UiError {
  code: ErrorCode | ClientErrorCode;
  message: string;
  retryable: boolean;
  /** Canonical HTTP status, when a response existed. */
  status?: number;
  sourceId?: SourceId;
  operationId?: string;
  /** `DomainErrorDetails.hint` */
  hint?: string;
}

/** The thrown form of `UiError`: an `Error` (stack, `instanceof`) that is also structurally a `UiError`. */
export class UiRequestError extends Error implements UiError {
  readonly code: UiError['code'];
  readonly retryable: boolean;
  readonly status?: number;
  readonly sourceId?: SourceId;
  readonly operationId?: string;
  readonly hint?: string;

  constructor(e: UiError) {
    super(e.message);
    this.name = 'UiRequestError';
    this.code = e.code;
    this.retryable = e.retryable;
    if (e.status !== undefined) this.status = e.status;
    if (e.sourceId !== undefined) this.sourceId = e.sourceId;
    if (e.operationId !== undefined) this.operationId = e.operationId;
    if (e.hint !== undefined) this.hint = e.hint;
  }

  toUiError(): UiError {
    return {
      code: this.code,
      message: this.message,
      retryable: this.retryable,
      ...(this.status !== undefined && { status: this.status }),
      ...(this.sourceId !== undefined && { sourceId: this.sourceId }),
      ...(this.operationId !== undefined && { operationId: this.operationId }),
      ...(this.hint !== undefined && { hint: this.hint }),
    };
  }
}

export function isUiError(value: unknown): value is UiError {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  return typeof v['code'] === 'string' && typeof v['message'] === 'string' && typeof v['retryable'] === 'boolean';
}

/** Status fallback for failures that carry no `details` (e.g. a malformed query rejected by the framework). */
export function codeFromStatus(status: number): ErrorCode {
  switch (status) {
    case 400:
      return 'E_BAD_REQUEST';
    case 403:
      return 'E_FORBIDDEN_HOST';
    case 404:
      return 'E_NOT_FOUND';
    case 405:
      return 'E_METHOD_NOT_ALLOWED';
    default:
      return 'E_INTERNAL';
  }
}

function isErrorCode(v: unknown): v is ErrorCode {
  return typeof v === 'string' && (ERROR_CODES as readonly string[]).includes(v);
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export type JsonParse = { ok: true; value: unknown } | { ok: false; error: SyntaxError };

/** `JSON.parse` that reports failure as a value, so the caller decides what a bad body means. */
export function parseJson(text: string): JsonParse {
  if (text.length === 0) return { ok: true, value: undefined };
  try {
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch (error) {
    return { ok: false, error: error instanceof SyntaxError ? error : new SyntaxError(String(error)) };
  }
}

/**
 * Build the `UiError` for a non-2xx response from its status and raw body text.
 *   - body is `ApiErrorBody` with valid `details` -> domain code, retryable, sourceId, hint from `details`;
 *   - body is `ApiErrorBody` without `details`    -> status-derived code, never retryable;
 *   - JSON `details` present but malformed        -> `E_SCHEMA_MISMATCH` (server and app disagree about the contract);
 *   - body is not JSON / not an object            -> status-derived code, never retryable.
 */
export function uiErrorFromResponse(status: number, bodyText: string, operationId?: string): UiError {
  const parsed = parseJson(bodyText);
  const body: unknown = parsed.ok ? parsed.value : undefined;
  const opId = operationId !== undefined ? { operationId } : {};
  if (!isRecord(body)) {
    const why = parsed.ok ? '' : ' (body is not JSON)';
    return { code: codeFromStatus(status), message: `HTTP ${status}${why}`, retryable: false, status, ...opId };
  }
  const message = typeof body['message'] === 'string' ? body['message'] : `HTTP ${status}`;
  const details = (body as Partial<ApiErrorBody>).details as unknown;
  if (details === undefined) {
    return { code: codeFromStatus(status), message, retryable: false, status, ...opId };
  }
  if (!isRecord(details) || !isErrorCode(details['domainCode']) || typeof details['retryable'] !== 'boolean') {
    return {
      code: 'E_SCHEMA_MISMATCH',
      message: `Error response has malformed details (HTTP ${status}): ${message}`,
      retryable: false,
      status,
      ...opId,
    };
  }
  return {
    code: details['domainCode'],
    message,
    retryable: details['retryable'],
    status,
    ...(typeof details['sourceId'] === 'string' && { sourceId: details['sourceId'] }),
    ...(typeof details['hint'] === 'string' && { hint: details['hint'] }),
    ...opId,
  };
}

/** Map anything thrown while talking to the API onto a `UiError` (used at the boundary of every call). */
export function toUiError(e: unknown, operationId?: string): UiError {
  if (e instanceof UiRequestError) return e.toUiError();
  if (isUiError(e)) return e;
  const opId = operationId !== undefined ? { operationId } : {};
  if (e instanceof Error && e.name === 'AbortError') {
    return { code: 'E_ABORTED', message: 'Request aborted', retryable: false, ...opId };
  }
  if (e instanceof SyntaxError) {
    return { code: 'E_SCHEMA_MISMATCH', message: `Response is not valid JSON: ${e.message}`, retryable: false, ...opId };
  }
  if (e instanceof TypeError) {
    return { code: 'E_NETWORK', message: e.message, retryable: true, ...opId };
  }
  return {
    code: 'E_INTERNAL',
    message: e instanceof Error ? e.message : String(e),
    retryable: false,
    ...opId,
  };
}

export function abortedError(operationId?: string): UiRequestError {
  return new UiRequestError({
    code: 'E_ABORTED',
    message: 'Request aborted',
    retryable: false,
    ...(operationId !== undefined && { operationId }),
  });
}
