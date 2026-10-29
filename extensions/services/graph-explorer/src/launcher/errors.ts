/**
 * Error bodies the launcher itself produces (API-CONTRACT.md B0): a bad `Host`, a non-GET, an unreachable, hung or saturated
 * apigen front, an unknown path, a cross-site browser request. Every other error body is apigen's own and is piped through untouched.
 *
 * The table is a deliberate local copy of `CANONICAL_CODE` / `DEFAULT_RETRYABLE` in `@adhd/sox-graph-source` (the launcher
 * must not load that package: it opens no store and imports no adapter chain). `launcher-errors.spec.ts` holds the copy
 * to the source of truth for every `ErrorCode`.
 */

export type LauncherErrorCode =
  | 'E_FORBIDDEN_HOST'
  | 'E_METHOD_NOT_ALLOWED'
  | 'E_NOT_FOUND'
  | 'E_BAD_REQUEST'
  | 'E_SOURCE_UNAVAILABLE'
  | 'E_SOURCE_BUSY'
  | 'E_SOURCE_TIMEOUT';

export type CanonicalCode = 'invalid_argument' | 'permission_denied' | 'not_found' | 'internal';

interface ErrorSpec {
  /** HTTP status the launcher sets. The canonical-status table of B0, except `E_METHOD_NOT_ALLOWED`, which the gate sets to 405. */
  readonly status: number;
  readonly canonical: CanonicalCode;
  readonly retryable: boolean;
}

export const LAUNCHER_ERRORS: Readonly<Record<LauncherErrorCode, ErrorSpec>> = {
  E_FORBIDDEN_HOST: { status: 403, canonical: 'permission_denied', retryable: false },
  E_METHOD_NOT_ALLOWED: { status: 405, canonical: 'invalid_argument', retryable: false },
  E_NOT_FOUND: { status: 404, canonical: 'not_found', retryable: false },
  E_BAD_REQUEST: { status: 400, canonical: 'invalid_argument', retryable: false },
  E_SOURCE_UNAVAILABLE: { status: 500, canonical: 'internal', retryable: true },
  E_SOURCE_BUSY: { status: 500, canonical: 'internal', retryable: true },
  E_SOURCE_TIMEOUT: { status: 500, canonical: 'internal', retryable: true },
};

export interface LauncherErrorReply {
  readonly status: number;
  /** The exact JSON text of the body: `{ code, message, details: { domainCode, retryable, hint? } }`. */
  readonly body: string;
}

export function launcherError(code: LauncherErrorCode, message: string, hint?: string): LauncherErrorReply {
  const spec = LAUNCHER_ERRORS[code];
  const details: { domainCode: LauncherErrorCode; retryable: boolean; hint?: string } = { domainCode: code, retryable: spec.retryable };
  if (hint !== undefined) details.hint = hint;
  return { status: spec.status, body: JSON.stringify({ code: spec.canonical, message, details }) };
}
