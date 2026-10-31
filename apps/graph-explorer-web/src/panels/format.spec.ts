import { describe, expect, it } from 'vitest';
import { isPast } from './format';

describe('isPast', () => {
  it('graph-ui-5 blind-review PAN-AC4 is true only for a parseable instant strictly before now', () => {
    const now = Date.parse('2026-01-02T00:00:00Z');
    expect(isPast('2026-01-01T00:00:00Z', now)).toBe(true);
    expect(isPast('2026-01-02T00:00:00Z', now)).toBe(false);
    expect(isPast('2026-01-03T00:00:00Z', now)).toBe(false);
    expect(isPast('not a date', now)).toBe(false);
  });
});
