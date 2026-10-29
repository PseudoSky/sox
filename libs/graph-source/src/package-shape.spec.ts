/**
 * Failure mode guarded: the lib loses a required nx target, stops being private, drops the platform tag, or a
 * subpath (`./wire`, `./store`, `./gitnexus`, `./conformance`) stops resolving.
 * Tier: S (reads project.json / package.json / tsconfig.base.json; imports the adapter entries).
 * Gap statement: P/H/X - none; these are static manifests.
 * Cites: item 404cb35a, AC-G5 (the strict + exactOptionalPropertyTypes typecheck itself is the `typecheck` target gate).
 * Red run (assertion-level, seeded fault reverted after the run; unbroken tree exit 0): `"private": false` in package.json:
 *   `npx nx test graph-source` exit 1, "Tests  1 failed | 73 passed (74)":
 *     "AC-G5: private:true and tagged area:platform - AssertionError: expected false to be true // Object.is equality"
 *
 * Light risk map:
 *   AC-G5 -> missing build/lint/test/typecheck target; private:false; no area:platform tag; missing subpath export or
 *            tsconfig path; a gitnexus factory that stops returning a gitnexus source or accepts a flag-shaped repo; strictness flags weakened.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createGitNexusGraphSource } from './adapters/gitnexus';
import { createStoreGraphSource } from './adapters/store';
import { isGraphSourceError } from './contract/errors';
import type { GraphSourceError } from './contract/errors';

const root = join(__dirname, '..');
const repo = join(root, '..', '..');
const readJson = (p: string): any => JSON.parse(readFileSync(p, 'utf8'));

describe('404cb35a AC-G5: project shape', () => {
  const project = readJson(join(root, 'project.json'));
  const pkg = readJson(join(root, 'package.json'));

  it('404cb35a AC-G5: has build, lint, test and typecheck targets', () => {
    for (const t of ['build', 'lint', 'test', 'typecheck']) expect(Object.keys(project.targets), t).toContain(t);
  });

  it('404cb35a AC-G5: the test target depends on build (AC-G9 reads emitted JS)', () => {
    expect(project.targets.test.dependsOn).toContain('build');
  });

  it('404cb35a AC-G5: private:true and tagged area:platform', () => {
    expect(pkg.private).toBe(true);
    expect(project.tags).toContain('area:platform');
    expect(pkg.name).toBe('@adhd/sox-graph-source');
  });

  it('404cb35a AC-G5: subpaths ./wire ./store ./gitnexus exist (plus ./conformance) in exports and in tsconfig.base paths', () => {
    const base = readJson(join(repo, 'tsconfig.base.json'));
    for (const sub of ['./wire', './store', './gitnexus', './conformance']) {
      expect(Object.keys(pkg.exports), sub).toContain(sub);
      expect(Object.keys(base.compilerOptions.paths), sub).toContain(`@adhd/sox-graph-source${sub.slice(1)}`);
    }
    expect(Object.keys(base.compilerOptions.paths)).toContain('@adhd/sox-graph-source');
  });

  it('404cb35a AC-G5: the lib tsconfig inherits strict + exactOptionalPropertyTypes and does not weaken them', () => {
    const base = readJson(join(repo, 'tsconfig.base.json'));
    expect(base.compilerOptions.strict).toBe(true);
    expect(base.compilerOptions.exactOptionalPropertyTypes).toBe(true);
    for (const file of ['tsconfig.json', 'tsconfig.lib.json']) {
      const cfg = readJson(join(root, file));
      expect(cfg.extends).toBe('../../tsconfig.base.json');
      for (const flag of ['strict', 'exactOptionalPropertyTypes', 'noUncheckedIndexedAccess', 'noUnusedLocals']) {
        expect(cfg.compilerOptions[flag], `${file} ${flag}`).toBeUndefined();
      }
    }
  });
});

describe('404cb35a AC-G5 (superseded by AC-G15..G27): adapter subpaths export real factories', () => {
  const cfg = { id: 's', label: 'S', idleReleaseMs: 30_000, queryTimeoutMs: 10_000 };

  it('404cb35a AC-G5 / AC-G15..G27: ./store factory returns a graph-store-flavored GraphSource', () => {
    const source = createStoreGraphSource({ ...cfg, dbPath: '/nonexistent.db' });
    expect(source.flavor).toBe('graph-store');
  });

  it('404cb35a AC-G5 / AC-G15..G27: ./store factory rejects an empty id with E_BAD_REQUEST', () => {
    let caught: unknown;
    try {
      createStoreGraphSource({ ...cfg, id: '', dbPath: '/nonexistent.db' });
    } catch (e) {
      caught = e;
    }
    expect(isGraphSourceError(caught)).toBe(true);
    expect((caught as GraphSourceError).code).toBe('E_BAD_REQUEST');
  });

  it('404cb35a AC-G5 / AC-G15..G27: ./gitnexus factory returns a gitnexus-flavored GraphSource', () => {
    const source = createGitNexusGraphSource({ ...cfg, repo: 'sox', registryPath: '/registry.json', readText: async () => '[]' });
    expect(source.flavor).toBe('gitnexus');
  });

  it('404cb35a AC-G5 / AC-G15..G27: ./gitnexus factory rejects a flag-shaped repo with E_BAD_REQUEST', () => {
    let caught: unknown;
    try {
      createGitNexusGraphSource({ ...cfg, repo: '--help', registryPath: '/registry.json', readText: async () => '[]' });
    } catch (e) {
      caught = e;
    }
    expect(isGraphSourceError(caught)).toBe(true);
    expect((caught as GraphSourceError).code).toBe('E_BAD_REQUEST');
  });
});

/**
 * Failure mode guarded: a subpath is added to `exports` without a `typesVersions` mapping, so node10 consumers (and
 * attw under node10) get NoResolution for it.
 * Tier: S (reads package.json only). Gap statement: P/H/X - none; static manifest.
 * Cites: the exports preflight (tools/verify-exports-publint-attw.mjs), run id dispatch-2026-10-14-a1c4.
 * Red run (seeded fault: `typesVersions` deleted from package.json, restored after; unbroken tree exit 0):
 *   `npx nx test graph-source` -> "Tests  1 failed | 564 passed | 1 expected fail (566)":
 *   "AssertionError: typesVersions[\"*\"][\"wire\"]: expected undefined to deeply equal [ './dist/contract/wire.d.ts' ]"
 * Light risk map: exports subpath with a types entry but no typesVersions entry; typesVersions target diverging from exports.types.
 */
describe('404cb35a AC-G5: graph-source typesVersions parity with exports', () => {
  const pkg = readJson(join(root, 'package.json'));
  const typed = Object.entries<{ types?: string }>(pkg.exports).filter(([k, v]) => k !== '.' && typeof v === 'object' && v.types);

  it('404cb35a AC-G5: graph-source typesVersions: every typed exports subpath has a typesVersions mapping to the same d.ts', () => {
    expect(typed.length).toBeGreaterThan(0);
    const map = pkg.typesVersions?.['*'] ?? {};
    for (const [subpath, cond] of typed) {
      expect(map[subpath.slice(2)], `typesVersions["*"]["${subpath.slice(2)}"]`).toEqual([cond.types]);
    }
  });

  it('404cb35a AC-G5: graph-source typesVersions: no typesVersions entry lacks a matching exports subpath', () => {
    const map = pkg.typesVersions?.['*'] ?? {};
    const exported = new Set(typed.map(([k]) => k.slice(2)));
    for (const key of Object.keys(map)) expect(exported.has(key), `stray typesVersions key ${key}`).toBe(true);
  });
});
