/**
 * The ErrorDetails presentation table (UI-SPEC-states section 4, "Structured error presentation"): headline and
 * action for every `UiError` code. `satisfies Record<UiError['code'], ...>` makes a new code a compile error here.
 */
import type { UiError } from '../../api/errors';

export type ErrorAction = 'retry' | 'reload' | 'copy' | 'smaller-window' | 'none';

export interface ErrorCopy {
  headline: string;
  action: ErrorAction;
  /** Blocking, page-level misconfiguration: announced assertively. */
  blocking?: boolean;
}

export const ERROR_COPY = {
  E_BAD_REQUEST: { headline: 'The request was rejected', action: 'copy' },
  E_NOT_FOUND: { headline: 'Not found', action: 'retry' },
  E_FORBIDDEN_HOST: { headline: 'This host name is not allowed', action: 'none', blocking: true },
  E_METHOD_NOT_ALLOWED: { headline: 'Unexpected method', action: 'copy' },
  E_SOURCE_UNAVAILABLE: { headline: 'Source cannot be opened right now', action: 'retry' },
  E_SOURCE_BUSY: { headline: 'Source is busy', action: 'retry' },
  E_SOURCE_TIMEOUT: { headline: 'The query took too long', action: 'smaller-window' },
  E_UNSUPPORTED: { headline: 'Not supported by this source', action: 'none' },
  E_INTERNAL: { headline: 'Server error', action: 'retry' },
  E_NETWORK: { headline: 'Cannot reach the server', action: 'retry' },
  E_ABORTED: { headline: 'Request cancelled', action: 'none' },
  E_SCHEMA_MISMATCH: { headline: 'Server and app versions differ', action: 'reload' },
} as const satisfies Record<UiError['code'], ErrorCopy>;

export const ERROR_ACTION_LABEL: Record<Exclude<ErrorAction, 'none'>, string> = {
  retry: 'Retry',
  reload: 'Reload',
  copy: 'Copy details',
  'smaller-window': 'Retry with fewer nodes',
};
