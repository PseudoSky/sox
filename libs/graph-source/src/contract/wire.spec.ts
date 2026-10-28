/**
 * Failure mode guarded: `./wire` grows a runtime dependency (an import of node/lib code, a class, a helper), so
 * bundling the browser app against it drags server code into the client or crashes on `require`.
 * Tier: S (reads the tsc-emitted JavaScript from dist; the test target depends on `build`).
 * Gap statement: P/H/X - none; the emitted file is the artifact under test, observed directly.
 * Cites: item 404cb35a, AC-G9.
 * Red run (assertion-level, seeded fault reverted after the run; unbroken tree exit 0): `export const LEAKED = require('node:fs');`
 *   appended to wire.ts: `npx nx test graph-source` exit 1, "Tests  3 failed | 71 passed (74)":
 *     "the emitted JS exists ... and has no require/import - AssertionError: expected '"use strict";...' not to match /\brequire\s*\(/"
 *     "its runtime exports are exactly the declared constants - AssertionError: expected Set{ 'LEAKED', 'API_VERSION', ...(6) } to deeply equal Set{ 'API_VERSION', ...(6) }"
 *     "loading it yields the contract constants with the contract values - AssertionError: expected [ 'API_VERSION', ...(7) ] to deeply equal [ 'API_VERSION', ...(6) ]"
 *
 * Light risk map:
 *   AC-G9 -> emitted wire.js contains `require(`/`import`/`export ... from`; or exports anything but the constants.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const EMITTED = join(__dirname, '..', '..', 'dist', 'contract', 'wire.js');
const CONSTANTS = ['API_VERSION', 'DEFAULT_MAX_NODES', 'DEFAULT_MAX_PER_NODE', 'HARD_MAX_NODES', 'HARD_MAX_PAGE', 'MAX_EXTERNAL_EDGES', 'MAX_IDS_PER_EDGE_QUERY'];

describe('404cb35a AC-G9: ./wire compiled output has no runtime import beyond the constants', () => {
  it('404cb35a AC-G9: the emitted JS exists (the test target depends on build) and has no require/import', () => {
    expect(existsSync(EMITTED), `missing ${EMITTED}; run via nx so build runs first`).toBe(true);
    const js = readFileSync(EMITTED, 'utf8');
    expect(js).not.toMatch(/\brequire\s*\(/);
    expect(js).not.toMatch(/^\s*import\s/m);
    expect(js).not.toMatch(/\bfrom\s+['"]/);
    expect(js).not.toMatch(/\bimport\s*\(/);
  });

  it('404cb35a AC-G9: its runtime exports are exactly the declared constants', () => {
    const js = readFileSync(EMITTED, 'utf8');
    const exported = [...js.matchAll(/^exports\.(\w+)\s*=/gm)].map((m) => m[1]).filter((n): n is string => n !== undefined && n !== 'default');
    const declared = [...js.matchAll(/^exports\.(\w+)\s*=\s*(?!void 0)/gm)].map((m) => m[1]);
    expect(new Set(declared)).toEqual(new Set(CONSTANTS));
    // `exports.X = void 0` is TypeScript's hoisted pre-declaration of the same constants, never a new symbol.
    expect(new Set(exported)).toEqual(new Set(CONSTANTS));
  });

  it('404cb35a AC-G9: loading it yields the contract constants with the contract values', () => {
    const loaded = require(EMITTED) as Record<string, unknown>;
    expect(loaded['API_VERSION']).toBe('v1');
    expect(loaded['HARD_MAX_NODES']).toBe(2000);
    expect(loaded['DEFAULT_MAX_NODES']).toBe(400);
    expect(loaded['DEFAULT_MAX_PER_NODE']).toBe(25);
    expect(loaded['HARD_MAX_PAGE']).toBe(500);
    expect(loaded['MAX_IDS_PER_EDGE_QUERY']).toBe(200);
    expect(loaded['MAX_EXTERNAL_EDGES']).toBe(200);
    expect(Object.keys(loaded).sort()).toEqual([...CONSTANTS].sort());
  });
});
