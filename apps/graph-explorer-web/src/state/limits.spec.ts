import {
  DEFAULT_MAX_NODES,
  DEFAULT_MAX_PER_NODE,
  HARD_MAX_NODES,
  HARD_MAX_PAGE,
  MAX_EXTERNAL_EDGES,
  MAX_IDS_PER_EDGE_QUERY,
} from '@adhd/sox-graph-source/wire';
import { describe, expect, it } from 'vitest';
import * as limits from './limits';

describe('limits', () => {
  it('9ff9ba0e AC-UI48 the chunk size and the server-mirrored limits equal the wire contract constants', () => {
    expect(limits.MAX_IDS_PER_EDGE_QUERY).toBe(MAX_IDS_PER_EDGE_QUERY);
    expect(limits.MAX_IDS_PER_EDGE_QUERY).toBe(200);
    expect(limits.HARD_MAX_NODES).toBe(HARD_MAX_NODES);
    expect(limits.DEFAULT_MAX_NODES).toBe(DEFAULT_MAX_NODES);
    expect(limits.DEFAULT_MAX_PER_NODE).toBe(DEFAULT_MAX_PER_NODE);
    expect(limits.HARD_MAX_PAGE).toBe(HARD_MAX_PAGE);
    expect(limits.MAX_EXTERNAL_EDGES).toBe(MAX_EXTERNAL_EDGES);
  });

  it('9ff9ba0e AC-UI43 the window concurrency limit is three and the visible caps are ordered soft < hard', () => {
    expect(limits.MAX_CONCURRENT_WINDOW_REQUESTS).toBe(3);
    expect(limits.VISIBLE_SOFT_CAP).toBe(1500);
    expect(limits.VISIBLE_HARD_CAP).toBe(2500);
    expect(limits.VISIBLE_SOFT_CAP).toBeLessThan(limits.VISIBLE_HARD_CAP);
  });

  it('9ff9ba0e AC-UI40 the retry policy constants are 500 ms base, 8 s cap, 3 retries, 15 s request timeout', () => {
    expect([limits.RETRY_BASE_DELAY_MS, limits.RETRY_MAX_DELAY_MS, limits.RETRY_MAX_RETRIES, limits.REQUEST_TIMEOUT_MS]).toEqual([500, 8000, 3, 15000]);
  });
});
