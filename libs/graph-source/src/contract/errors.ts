/**
 * Error taxonomy for the graph explorer (API-CONTRACT.md A `ErrorCode` + B0 error mapping table).
 *
 * Every failure that leaves a GraphSource, or the code in this lib, is a `GraphSourceError` whose `code` is a member
 * of the closed `ErrorCode` union. The HTTP layer maps it onto apigen's canonical code (`CANONICAL_CODE`) and carries
 * the domain code plus `retryable` in `ApiErrorBody.details` (`toApiErrorBody`).
 */
import type { ApiErrorBody, DomainErrorDetails, ErrorCode, SourceId } from './wire';

export class GraphSourceError extends Error {
  /** Operator-facing remedy; an own property of the instance so every inlined copy of this module reads it alike. */
  readonly hint?: string;

  constructor(
    readonly code: ErrorCode,
    message: string,
    readonly retryable: boolean,
    options?: { cause?: unknown; hint?: string },
  ) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'GraphSourceError';
    if (options?.hint !== undefined) this.hint = options.hint;
  }
}

/** Every member of `ErrorCode`, exhaustively (the `satisfies` + the `never` check below fail the build on drift). */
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

type MissingFromErrorCodes = Exclude<ErrorCode, (typeof ERROR_CODES)[number]>;
const exhaustive: [MissingFromErrorCodes] extends [never] ? true : never = true;
void exhaustive;

/** The `retryable` column of the B0 table. */
export const DEFAULT_RETRYABLE: Readonly<Record<ErrorCode, boolean>> = {
  E_BAD_REQUEST: false,
  E_NOT_FOUND: false,
  E_FORBIDDEN_HOST: false,
  E_METHOD_NOT_ALLOWED: false,
  E_UNSUPPORTED: false,
  E_SOURCE_UNAVAILABLE: true,
  E_SOURCE_BUSY: true,
  E_SOURCE_TIMEOUT: true,
  E_INTERNAL: false,
};

/** The "apigen canonical" column of the B0 table. */
export const CANONICAL_CODE: Readonly<Record<ErrorCode, ApiErrorBody['code']>> = {
  E_BAD_REQUEST: 'invalid_argument',
  E_NOT_FOUND: 'not_found',
  E_FORBIDDEN_HOST: 'permission_denied',
  E_METHOD_NOT_ALLOWED: 'invalid_argument',
  E_UNSUPPORTED: 'invalid_argument',
  E_SOURCE_UNAVAILABLE: 'internal',
  E_SOURCE_BUSY: 'internal',
  E_SOURCE_TIMEOUT: 'internal',
  E_INTERNAL: 'internal',
};

export interface CreateErrorOptions {
  /** Overrides the table default for `retryable`. */
  retryable?: boolean;
  cause?: unknown;
  /** Operator-facing remedy carried to `DomainErrorDetails.hint` by `toApiErrorBody`. */
  hint?: string;
}

/** The single sanctioned way to build an error from a code: retryable comes from the contract table. */
export function createGraphSourceError(code: ErrorCode, message: string, options: CreateErrorOptions = {}): GraphSourceError {
  return new GraphSourceError(code, message, options.retryable ?? DEFAULT_RETRYABLE[code], {
    ...(options.cause === undefined ? {} : { cause: options.cause }),
    ...(options.hint === undefined ? {} : { hint: options.hint }),
  });
}

const CODE_SET: ReadonlySet<string> = new Set(ERROR_CODES);

export function isErrorCode(value: unknown): value is ErrorCode {
  return typeof value === 'string' && CODE_SET.has(value);
}

/**
 * Structural guard (never `instanceof`: bundles inline private copies of this module, exactly as for apigen's
 * `isApiError`). A look-alike with a code outside the closed union is rejected.
 */
export function isGraphSourceError(value: unknown): value is GraphSourceError {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  return v['name'] === 'GraphSourceError' && isErrorCode(v['code']) && typeof v['retryable'] === 'boolean' && typeof v['message'] === 'string';
}

/**
 * Projects any thrown value to the complete JSON body of a non-2xx apigen response. Foreign errors become
 * `E_INTERNAL` (never retryable, never leaking a stack).
 */
export function toApiErrorBody(error: unknown, sourceId?: SourceId): ApiErrorBody {
  const err = isGraphSourceError(error)
    ? error
    : createGraphSourceError('E_INTERNAL', error instanceof Error ? error.message : String(error), { cause: error });
  const details: DomainErrorDetails = { domainCode: err.code, retryable: err.retryable };
  if (sourceId !== undefined) details.sourceId = sourceId;
  // Read off the instance (no module-private state), so a GraphSourceError built by another inlined copy keeps its hint.
  const hint: unknown = (err as { hint?: unknown }).hint;
  if (typeof hint === 'string') details.hint = hint;
  return { code: CANONICAL_CODE[err.code], message: err.message, details };
}

/** Message prefix for a stubbed capability; searched by tests and operators. */
export function notImplemented(what: string): GraphSourceError {
  return createGraphSourceError('E_INTERNAL', `NOT_IMPLEMENTED: ${what}`);
}
