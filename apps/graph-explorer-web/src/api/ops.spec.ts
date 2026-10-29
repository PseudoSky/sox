import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createApiClient } from './client';
import type { paths } from './generated/schema';
import { ALL_GENERATED_PATHS_COVERED, API_BASE, GRAPH_API_FNS, OPS } from './ops';

const OPENAPI = resolve(__dirname, '../../../../extensions/services/graph-explorer/src/generated/openapi.json');

describe('OPS against the generated contract', () => {
  it('9ff9ba0e AC-G82 every OPS value is a path of the committed openapi.json and every path has exactly one OPS entry', () => {
    const doc = JSON.parse(readFileSync(OPENAPI, 'utf8')) as { paths: Record<string, unknown> };
    expect(Object.values(OPS).sort()).toEqual(Object.keys(doc.paths).sort());
    expect(new Set(Object.values(OPS)).size).toBe(GRAPH_API_FNS.length);
    expect(ALL_GENERATED_PATHS_COVERED).toBe(true);
  });

  it('9ff9ba0e AC-G82 the API base is the same-origin /api mount', () => {
    expect(API_BASE).toBe('/api');
  });

  it('9ff9ba0e AC-G82 the client rejects any non-generated path at typecheck time', () => {
    const neverCalled = (): void => {
      const client = createApiClient();
      // @ts-expect-error '/nope' is not a key of the generated `paths`
      void client.GET('/nope');
      // @ts-expect-error a non-GET method does not exist for any generated path
      void client.POST('/client/client/list-sources');
      // The satisfies clause: a value that is not a path key must fail to compile.
      // @ts-expect-error
      const bad: keyof paths = '/client/client/list-sourcez';
      void bad;
    };
    expect(typeof neverCalled).toBe('function');
  });
});
