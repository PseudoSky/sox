/**
 * Static guards over the panel sources (1fdcd72f AC-G37, AC-G38 for src/panels/**). The repo-wide guards cover fetch,
 * sockets and auth words; these add what only the panels can break: a remote URL in a bundled string, and test tooling
 * (axe-core) leaking into the production bundle.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import { scanSources, stripComments } from '../test/source-guards';

function walk(dir: string, acc: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) walk(full, acc);
    else acc.push(full);
  }
  return acc;
}

const ROOT = __dirname;
const all = walk(ROOT).map((abs) => ({ path: relative(ROOT, abs).split('\\').join('/'), abs }));
const production = all.filter((f) => /\.(ts|tsx)$/.test(f.path) && !/\.spec\.(ts|tsx)$/.test(f.path) && !/\.testing\.(ts|tsx)$/.test(f.path));
const text = (f: { abs: string }): string => readFileSync(f.abs, 'utf8');

describe('panel sources', () => {
  it('1fdcd72f AC-G37 the scan covers the panels (it cannot pass vacuously)', () => {
    const paths = production.map((f) => f.path);
    expect(paths.length).toBeGreaterThanOrEqual(20);
    for (const required of ['connected.tsx', 'SearchBox.tsx', 'NodeInspector.tsx', 'status/BannerStack.tsx', 'status/ErrorDetails.tsx', 'style-book.ts']) {
      expect(paths).toContain(required);
    }
    expect(paths.some((p) => p.endsWith('.spec.tsx') || p.endsWith('.testing.tsx') || p.endsWith('.testing.ts'))).toBe(false);
  });

  it('1fdcd72f AC-G37 no production panel source contains a remote URL', () => {
    const offenders = production.filter((f) => /\b(?:https?|wss?):\/\//.test(stripComments(text(f)))).map((f) => f.path);
    expect(offenders).toEqual([]);
  });

  it('1fdcd72f AC-G37 axe-core is imported only by the test helper, never by a production module', () => {
    const importers = all.filter((f) => /\.(ts|tsx)$/.test(f.path) && /from\s+['"]axe-core['"]/.test(text(f))).map((f) => f.path);
    expect(importers).toEqual(['a11y.testing.ts']);
    const helperUsers = production.filter((f) => /a11y\.testing/.test(stripComments(text(f)))).map((f) => f.path);
    expect(helperUsers).toEqual([]);
  });

  it('1fdcd72f AC-G38 the panels pass the repo-wide source guards (no raw network, no sockets, no auth, wire-type imports only)', () => {
    const files = production.map((f) => ({ path: `src/panels/${f.path}`, text: text(f) }));
    expect(scanSources(files)).toEqual([]);
  });

  it('1fdcd72f AC-G38 no empty catch block and no bare console.log in the panels', () => {
    for (const f of production) {
      const code = stripComments(text(f));
      expect(code, f.path).not.toMatch(/catch\s*(?:\([^)]*\))?\s*\{\s*\}/);
      expect(code, f.path).not.toMatch(/console\.log\(/);
    }
  });
});
