/**
 * Failure mode guarded: the service reads configuration from anywhere but the host-injected `SOX_CONFIG_*` values, or
 * accepts malformed config silently (bad JSON, duplicate ids, non-positive timeouts), or reads the process environment
 * at import time.
 * Tier: S (pure parsing over an injected env object, plus a scan of this extension's own source files).
 * Gap statement: none required at tier S.
 * Cites: item 000454e5 (G-1b) goal ("lazily built registry ... from the service's typed config, injected by the host as
 * SOX_CONFIG_*", API-CONTRACT.md section 0, ADR-0013 D5); AC-G65(c) (nothing may run before the first operation call, so a
 * child that merely loads `client.ts` for extraction never touches a store).
 * Tags: contract
 *
 * Red records (seeded faults, `npx nx test graph-explorer`, failing assertion quoted): SPIKE-apigen.md section "Test teeth"
 * (row G-runtime-1).
 *
 * Light risk map:
 *   AC-G65(c) -> `process.env` read outside `readConfig`'s default argument; a key other than SOX_CONFIG_*; side effects at
 *             module load; malformed sources accepted.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import ts from 'typescript';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_IDLE_RELEASE_MS, DEFAULT_QUERY_TIMEOUT_MS, readConfig } from '../src/runtime';

const SRC = resolve(__dirname, '..', 'src');

/**
 * Scans one source text for environment reads. Structure-based (TypeScript AST), so reformatting, comments or line breaks
 * cannot change the result. Returns the number of `process.env` accesses and every violation of AC-G65(c).
 */
function scanEnvReads(file: string, text: string): { accesses: number; offenders: string[] } {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const offenders: string[] = [];
  let accesses = 0;
  const isSoxKey = (arg: ts.Expression): boolean => ts.isStringLiteralLike(arg) && arg.text.startsWith('SOX_CONFIG_');
  const isProcessEnv = (n: ts.Node): boolean =>
    ts.isPropertyAccessExpression(n) && n.name.text === 'env' && ts.isIdentifier(n.expression) && n.expression.text === 'process';
  const insideReadConfigParameters = (n: ts.Node): boolean => {
    for (let p: ts.Node | undefined = n; p !== undefined; p = p.parent) {
      if (ts.isParameter(p) && ts.isFunctionDeclaration(p.parent) && p.parent.name?.text === 'readConfig') return true;
    }
    return false;
  };
  const visit = (n: ts.Node): void => {
    if (isProcessEnv(n)) {
      accesses++;
      if (!insideReadConfigParameters(n)) offenders.push(`${file}: process.env outside readConfig's parameter list`);
      const parent = n.parent;
      if (ts.isPropertyAccessExpression(parent) && parent.expression === n && !parent.name.text.startsWith('SOX_CONFIG_')) offenders.push(`${file}: process.env.${parent.name.text}`);
      if (ts.isElementAccessExpression(parent) && parent.expression === n && !isSoxKey(parent.argumentExpression)) offenders.push(`${file}: process.env[${parent.argumentExpression.getText(sf)}]`);
    }
    if (ts.isElementAccessExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === 'env' && !isSoxKey(n.argumentExpression)) {
      offenders.push(`${file}: env[${n.argumentExpression.getText(sf)}]`);
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return { accesses, offenders };
}

describe('000454e5 AC-G65(c): runtime config comes only from SOX_CONFIG_*', () => {
  it('defaults match the extension.json config_schema defaults (idle_release_ms 30000, query_timeout_ms 10000, no sources)', () => {
    expect(readConfig({})).toEqual({ idleReleaseMs: 30_000, queryTimeoutMs: 10_000, sources: [] });
    expect([DEFAULT_IDLE_RELEASE_MS, DEFAULT_QUERY_TIMEOUT_MS]).toEqual([30_000, 10_000]);
  });

  it('reads the three host-injected keys and ignores every other variable', () => {
    const sources = [{ id: 'memory', label: 'Memory', flavor: 'graph-store', dbPath: '/db/memory.db' }, { id: 'code', flavor: 'gitnexus', repo: 'sox' }];
    const cfg = readConfig({
      SOX_CONFIG_IDLE_RELEASE_MS: '1500',
      SOX_CONFIG_QUERY_TIMEOUT_MS: '250',
      SOX_CONFIG_SOURCES: JSON.stringify(sources),
      GRAPH_EXPLORER_IDLE_RELEASE_MS: '1',
      IDLE_RELEASE_MS: '2',
    });
    expect(cfg).toEqual({
      idleReleaseMs: 1500,
      queryTimeoutMs: 250,
      sources: [
        { id: 'memory', label: 'Memory', flavor: 'graph-store', dbPath: '/db/memory.db' },
        { id: 'code', label: 'code', flavor: 'gitnexus', repo: 'sox' },
      ],
    });
  });

  it.each([
    ['not JSON', { SOX_CONFIG_SOURCES: '{' }, /not valid JSON/],
    ['not an array', { SOX_CONFIG_SOURCES: '{}' }, /must be a JSON array/],
    ['entry not an object', { SOX_CONFIG_SOURCES: '[1]' }, /sources\[0\] must be an object/],
    ['missing id', { SOX_CONFIG_SOURCES: '[{"flavor":"gitnexus"}]' }, /id must be a non-empty string/],
    ['missing flavor', { SOX_CONFIG_SOURCES: '[{"id":"a"}]' }, /flavor must be a non-empty string/],
    ['duplicate id', { SOX_CONFIG_SOURCES: '[{"id":"a","flavor":"x"},{"id":"a","flavor":"x"}]' }, /duplicate id 'a'/],
    ['zero timeout', { SOX_CONFIG_QUERY_TIMEOUT_MS: '0' }, /query_timeout_ms must be a positive integer/],
    ['fractional idle', { SOX_CONFIG_IDLE_RELEASE_MS: '1.5' }, /idle_release_ms must be a positive integer/],
  ])('rejects %s', (_label, env, message) => {
    expect(() => readConfig(env)).toThrow(message);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('with no argument readConfig reads the live process environment: SOX_CONFIG_* is honoured, every other variable is ignored', () => {
    vi.stubEnv('SOX_CONFIG_IDLE_RELEASE_MS', '4321');
    vi.stubEnv('GRAPH_EXPLORER_IDLE_RELEASE_MS', '1');
    vi.stubEnv('IDLE_RELEASE_MS', '2');
    expect(readConfig().idleReleaseMs).toBe(4321);
    vi.stubEnv('SOX_CONFIG_IDLE_RELEASE_MS', '');
    expect(readConfig().idleReleaseMs).toBe(DEFAULT_IDLE_RELEASE_MS);
  });

  it('every process.env access in src sits in the parameter list of readConfig and names only SOX_CONFIG_ keys (AST scan, formatting-agnostic)', () => {
    const results = readdirSync(SRC)
      .filter((f) => f.endsWith('.ts'))
      .map((f) => scanEnvReads(f, readFileSync(join(SRC, f), 'utf8')));
    expect(results.flatMap((r) => r.offenders)).toEqual([]);
    expect(results.reduce((n, r) => n + r.accesses, 0)).toBe(1); // exactly one read: readConfig's default argument
  });

  it('the scan itself has teeth: it flags an outside read, a foreign key, and survives reformatting of the legitimate read', () => {
    expect(scanEnvReads('x.ts', 'export function other(): string { return process.env.HOME ?? ""; }').offenders).toHaveLength(2);
    expect(scanEnvReads('x.ts', 'export function other(): string { return process.env["PATH"] ?? ""; }').offenders.length).toBeGreaterThan(0);
    const reformatted = 'export function readConfig(\n  env:\n    Record<string, string | undefined> =\n      /* c */ process\n        .env,\n): void { void env["SOX_CONFIG_X"]; }';
    expect(scanEnvReads('x.ts', reformatted)).toEqual({ accesses: 1, offenders: [] });
  });
});
