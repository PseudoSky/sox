/**
 * What an aborted call reports. The reference in-memory source rejects an aborted call with a GraphSourceError
 * (`E_SOURCE_TIMEOUT`, the aborting reason kept as `cause`), and the library-wide source scan (errors.spec.ts, AC-G8)
 * requires every `throw` to construct one, so the adapter does the same. Throw sites spell
 * `throw createGraphSourceError(ABORT_CODE, ABORT_MESSAGE, { cause: signal.reason })`; reject sites call `abortedError`.
 */
import { createGraphSourceError } from '../../contract/errors';
import type { GraphSourceError } from '../../contract/errors';

export const ABORT_CODE = 'E_SOURCE_TIMEOUT' as const;
export const ABORT_MESSAGE = 'query aborted';

export function abortedError(signal: AbortSignal): GraphSourceError {
  return createGraphSourceError(ABORT_CODE, ABORT_MESSAGE, { cause: signal.reason });
}
