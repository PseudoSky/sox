/**
 * Failure mode guarded: a thrown error escapes as a bare Error / an unknown code, so the HTTP layer cannot
 * map it to the apigen canonical code and the browser cannot tell retryable from fatal.
 * Tier: S (pure functions + a source scan over the lib's own files).
 * Gap statement: P/H/X - none; no process or store is involved, the mapping table is plain data.
 * Cites: item 404cb35a, AC-G8 (and API-CONTRACT.md B0 error mapping table, which AC-G8's codes come from).
 * Red runs:
 *   (1) before implementation: `npx nx test graph-source` exit 1, "Test Files  6 failed | 1 passed (7)" - module-load
 *       failures ("Cannot find module './errors'").
 *   (2) assertion-level, seeded fault in errors.ts (CANONICAL_CODE.E_NOT_FOUND -> 'internal'; toApiErrorBody stops
 *       copying `hint`): `npx nx test graph-source` exit 1, "Tests  3 failed | 71 passed (74)":
 *         "AC-G8: canonical apigen mapping matches API-CONTRACT.md B0 - AssertionError: expected { ...(9) } to deeply equal { ...(9) }"
 *         "AC-G8: toApiErrorBody emits { code, message, details... } - AssertionError: expected { code: 'internal', ...(2) } to deeply equal ..."
 *         "AC-G8: hint lives on the error instance ... - AssertionError: expected { domainCode: 'E_SOURCE_BUSY', ...(1) } to deeply equal { ..., ...(2) }"
 *   (3) assertion-level, seeded `throw new Error('seeded')` appended to errors.ts: exit 1, "Tests  1 failed | 73 passed (74)":
 *         "AC-G8: every throw in non-spec lib source constructs a GraphSourceError (source scan) - AssertionError: expected [ ...(2) ] to deeply equal []"
 *   Each fault was reverted after the run; the unbroken tree is exit 0 (74 passed).
 *
 * Light risk map:
 *   AC-G8 -> a `throw new Error(...)` or `throw new SomeOtherError` in non-spec lib source; a code outside ErrorCode;
 *            a wrong retryable default; a wrong canonical mapping.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  CANONICAL_CODE,
  DEFAULT_RETRYABLE,
  ERROR_CODES,
  GraphSourceError,
  createGraphSourceError,
  isGraphSourceError,
  toApiErrorBody,
} from './errors';
import type { ErrorCode } from './wire';

const NINE: readonly ErrorCode[] = [
  'E_BAD_REQUEST',
  'E_NOT_FOUND',
  'E_FORBIDDEN_HOST',
  'E_METHOD_NOT_ALLOWED',
  'E_SOURCE_UNAVAILABLE',
  'E_SOURCE_BUSY',
  'E_SOURCE_TIMEOUT',
  'E_UNSUPPORTED',
  'E_INTERNAL',
];

function libSources(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) libSources(p, out);
    else if (name.endsWith('.ts') && !name.endsWith('.spec.ts') && !name.endsWith('.test.ts')) out.push(p);
  }
  return out;
}

/** Sites in one file's text that construct or throw anything other than a GraphSourceError (comments ignored). */
function foreignErrorSites(source: string): string[] {
  const text = source.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');
  const sites: string[] = [];
  for (const m of text.matchAll(/\bthrow\s+([^;\n]+)/g)) {
    const expr = (m[1] ?? '').trim();
    if (!/^(new GraphSourceError\(|createGraphSourceError\(|notImplemented\()/.test(expr)) sites.push(`throw ${expr}`);
  }
  for (const m of text.matchAll(/\bnew (?!GraphSourceError\b)\w*Error\([^)]*\)/g)) sites.push(`constructs ${m[0]}`);
  return sites;
}

describe('404cb35a AC-G8: every error is a GraphSourceError with a closed-union code', () => {
  it('404cb35a AC-G8: ERROR_CODES is exactly the nine contract codes', () => {
    expect([...ERROR_CODES].sort()).toEqual([...NINE].sort());
  });

  it('404cb35a AC-G8: enumerating the constructor for every code yields a GraphSourceError carrying that code', () => {
    for (const code of ERROR_CODES) {
      const err = createGraphSourceError(code, `boom ${code}`);
      expect(err).toBeInstanceOf(GraphSourceError);
      expect(err).toBeInstanceOf(Error);
      expect(err.name).toBe('GraphSourceError');
      expect(err.code).toBe(code);
      expect(ERROR_CODES).toContain(err.code);
      expect(err.retryable).toBe(DEFAULT_RETRYABLE[code]);
      expect(isGraphSourceError(err)).toBe(true);
    }
  });

  it('404cb35a AC-G8: retryable defaults follow the contract table (unavailable/busy/timeout retry; the rest do not)', () => {
    const retry = ERROR_CODES.filter((c) => DEFAULT_RETRYABLE[c]);
    expect(retry.sort()).toEqual(['E_SOURCE_BUSY', 'E_SOURCE_TIMEOUT', 'E_SOURCE_UNAVAILABLE']);
  });

  it('404cb35a AC-G8: canonical apigen mapping matches API-CONTRACT.md B0', () => {
    expect(CANONICAL_CODE).toEqual({
      E_BAD_REQUEST: 'invalid_argument',
      E_NOT_FOUND: 'not_found',
      E_FORBIDDEN_HOST: 'permission_denied',
      E_METHOD_NOT_ALLOWED: 'invalid_argument',
      E_UNSUPPORTED: 'invalid_argument',
      E_SOURCE_UNAVAILABLE: 'internal',
      E_SOURCE_BUSY: 'internal',
      E_SOURCE_TIMEOUT: 'internal',
      E_INTERNAL: 'internal',
    });
  });

  it('404cb35a AC-G8: retryable and cause can be overridden explicitly, and the cause is preserved', () => {
    const cause = new Error('inner');
    const err = new GraphSourceError('E_INTERNAL', 'x', true, { cause });
    expect(err.retryable).toBe(true);
    expect(err.cause).toBe(cause);
    expect(createGraphSourceError('E_INTERNAL', 'x', { retryable: true, cause }).retryable).toBe(true);
  });

  it('404cb35a AC-G8: toApiErrorBody emits { code, message, details:{domainCode, retryable, sourceId?, hint?} } (AC-G69 shape)', () => {
    const err = createGraphSourceError('E_SOURCE_BUSY', 'lease busy', { hint: 'retry later' });
    expect(toApiErrorBody(err, 'memory')).toEqual({
      code: 'internal',
      message: 'lease busy',
      details: { domainCode: 'E_SOURCE_BUSY', retryable: true, sourceId: 'memory', hint: 'retry later' },
    });
    expect(toApiErrorBody(createGraphSourceError('E_NOT_FOUND', 'gone'))).toEqual({
      code: 'not_found',
      message: 'gone',
      details: { domainCode: 'E_NOT_FOUND', retryable: false },
    });
  });

  it('404cb35a AC-G8: toApiErrorBody wraps a foreign error as E_INTERNAL (never leaks a bare Error)', () => {
    expect(toApiErrorBody(new Error('kaput'), 'code:x')).toEqual({
      code: 'internal',
      message: 'kaput',
      details: { domainCode: 'E_INTERNAL', retryable: false, sourceId: 'code:x' },
    });
  });

  it('404cb35a AC-G8: isGraphSourceError is structural and rejects look-alikes with an unknown code', () => {
    expect(isGraphSourceError({ name: 'GraphSourceError', code: 'E_NOT_FOUND', retryable: false, message: 'm' })).toBe(true);
    expect(isGraphSourceError({ name: 'GraphSourceError', code: 'E_MADE_UP', retryable: false, message: 'm' })).toBe(false);
    expect(isGraphSourceError(new Error('plain'))).toBe(false);
    expect(isGraphSourceError(null)).toBe(false);
  });

  it('404cb35a AC-G8: every throw in non-spec lib source constructs a GraphSourceError (source scan)', () => {
    const files = libSources(join(__dirname, '..'));
    expect(files.length).toBeGreaterThan(5);
    const offenders = files.flatMap((file) => foreignErrorSites(readFileSync(file, 'utf8')).map((site) => `${file}: ${site}`));
    expect(offenders).toEqual([]);
  });

  it('404cb35a AC-G8: the source scan flags a seeded bare throw and a seeded foreign Error constructor (teeth)', () => {
    expect(foreignErrorSites("function f(): never { throw new Error('boom'); }")).toEqual(["throw new Error('boom')", "constructs new Error('boom')"]);
    expect(foreignErrorSites("const e = new TypeError('x'); void e;")).toEqual(["constructs new TypeError('x')"]);
    expect(foreignErrorSites("function g(e: unknown): never { throw e; }")).toEqual(['throw e']);
    expect(foreignErrorSites("throw createGraphSourceError('E_INTERNAL', 'ok'); // new Error('in a comment')")).toEqual([]);
  });

  it('404cb35a AC-G8: hint lives on the error instance, so a look-alike from another inlined copy keeps it in toApiErrorBody', () => {
    const own = createGraphSourceError('E_SOURCE_BUSY', 'busy', { hint: 'retry later' });
    expect(own.hint).toBe('retry later');
    expect(Object.prototype.hasOwnProperty.call(own, 'hint')).toBe(true);
    expect(createGraphSourceError('E_SOURCE_BUSY', 'busy').hint).toBeUndefined();
    const lookAlike = { name: 'GraphSourceError', code: 'E_SOURCE_BUSY', retryable: true, message: 'busy', hint: 'from another copy' };
    expect(toApiErrorBody(lookAlike).details).toEqual({ domainCode: 'E_SOURCE_BUSY', retryable: true, hint: 'from another copy' });
  });
});
