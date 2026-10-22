/**
 * recluster-ac-c2-red-run-headers.90ba140a.spec.ts — 90ba140a AC-C2 (documentation AC).
 *
 * Failure mode: the three specs that carry the recorded red-run evidence for the
 * background-recluster fixes lose it (header trimmed in a refactor), so a later
 * reader cannot tell the tests were ever proven to fail. This makes the
 * documentation AC test-enforced.
 * Tier: S (reads three spec files as text).
 * Gap statement: checks that a red-run record of the house form exists (heading,
 * `Exit 1`, a restore + green line); it cannot re-run the seeded fault.
 * Item: 90ba140a AC-C2.
 *
 * Red run (recorded 2026-10-21, worktree k-r1): fault seeded in
 * bl-0c9c76b4-curate-degraded.spec.ts, its whole `Red run (recorded ...)` block
 * (header lines 17-26) deleted.
 * Command: npx nx test memory-core -- src/recluster-ac-c2-red-run-headers.90ba140a.spec.ts
 * Exit 1 (1 failed, 2 passed): `90ba140a AC-C2: bl-0c9c76b4-curate-degraded.spec.ts
 * header records a red run` AssertionError: expected false to be true. Restored
 * byte-identical (cmp) and re-run green: 3 passed, exit 0.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';

const FILES = [
  'bl-0c9c76b4-curate-degraded.spec.ts',
  'recluster-job-background.90ba140a.spec.ts',
  'cluster-incremental-membercount.spec.ts',
];

/** The leading block comment of a spec: the header. */
function header(file: string): string {
  const text = fs.readFileSync(path.join(__dirname, file), 'utf8');
  const end = text.indexOf('*/');
  expect(end).toBeGreaterThan(0);
  return text.slice(0, end);
}

describe('90ba140a AC-C2 the red-run record lives in the spec header', () => {
  for (const file of FILES) {
    it(`90ba140a AC-C2: ${file} header records a red run`, () => {
      const h = header(file);
      expect(/red runs?\b[^\n]*\d{4}-\d{2}-\d{2}/i.test(h)).toBe(true);
      expect(/\bExit 1\b/.test(h)).toBe(true);
      expect(/Restored\b[\s\S]*\bexit 0\b|Restored\b[\s\S]*\d+ passed/i.test(h)).toBe(true);
    });
  }
});
