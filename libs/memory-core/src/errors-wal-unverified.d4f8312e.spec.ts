/**
 * (d4f8312e) `wrapDbError` must surface the store-adapter's `-tshm` verification
 * refusal (`EWalModeUnverified`, code `E_WAL_MODE_UNVERIFIED`) as a RETRYABLE
 * `E_IO` — never the `retryable:false` shape the live `memory_write` incident
 * returned.
 *
 * Ordering matters: the real class now carries `retryable: true`, so it
 * satisfies `isStorageError` (`code` starts `E_` + boolean `retryable`) and would
 * be passed through verbatim with its raw `E_WAL_MODE_UNVERIFIED` code — outside
 * the CONTRACTS §B taxonomy — unless the mapping runs before that pass-through.
 */
import { describe, it, expect } from 'vitest';
import { wrapDbError } from './errors.js';

describe('d4f8312e — wrapDbError maps E_WAL_MODE_UNVERIFIED to a retryable E_IO', () => {
  it('maps the real EWalModeUnverified class', async () => {
    // Dynamic import: memory-core's module-boundary lint forbids a static edge to
    // the lazy-loaded store-adapter (see db.ts / errors.ts).
    const { EWalModeUnverified } = await import('@adhd/sox-store-adapter');
    const wrapped = wrapDbError(new EWalModeUnverified('/tmp/m.db'));
    expect(wrapped.code).toBe('E_IO');
    expect(wrapped.retryable).toBe(true);
    expect(wrapped.retry_after_ms).toBe(250);
    expect(wrapped.message).toContain('BUG-MEMORYCORE-MULTIPROCESS-WAL-NOT-OPTED-IN-001');
  });

  it('maps a bare error object carrying only the code (no class identity, no retryable flag)', () => {
    const wrapped = wrapDbError(Object.assign(new Error('refused'), { code: 'E_WAL_MODE_UNVERIFIED' }));
    expect(wrapped).toMatchObject({ code: 'E_IO', retryable: true, retry_after_ms: 250, message: 'refused' });
  });

  it('maps even when the error already claims retryable:false', () => {
    const wrapped = wrapDbError({ code: 'E_WAL_MODE_UNVERIFIED', retryable: false, message: 'm' });
    expect(wrapped).toMatchObject({ code: 'E_IO', retryable: true, retry_after_ms: 250 });
  });

  it('control: an unrelated generic Error stays a non-retryable E_IO', () => {
    expect(wrapDbError(new Error('boom'))).toMatchObject({ code: 'E_IO', retryable: false });
  });
});
