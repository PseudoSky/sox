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
 * Light risk map:
 *   AC-G65(c) -> `process.env` read outside `readConfig`'s default argument; a key other than SOX_CONFIG_*; side effects at
 *             module load; malformed sources accepted.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DEFAULT_IDLE_RELEASE_MS, DEFAULT_QUERY_TIMEOUT_MS, readConfig } from '../src/runtime';

const SRC = resolve(__dirname, '..', 'src');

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

  it('the only process.env read in src is the default argument of readConfig, and it names only SOX_CONFIG_ keys', () => {
    const files = readdirSync(SRC).filter((f) => f.endsWith('.ts'));
    const reads: string[] = [];
    for (const file of files) {
      const text = readFileSync(join(SRC, file), 'utf8');
      for (const m of text.matchAll(/process\.env\b[^\n]*/g)) reads.push(`${file}: ${m[0].trim()}`);
      for (const m of text.matchAll(/env\[\s*'([^']+)'\s*\]/g)) expect(m[1]).toMatch(/^SOX_CONFIG_/);
    }
    expect(reads).toEqual(["runtime.ts: process.env): RuntimeConfig {"]);
  });
});
