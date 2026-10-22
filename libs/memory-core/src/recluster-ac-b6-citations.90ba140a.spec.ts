/**
 * recluster-ac-b6-citations.90ba140a.spec.ts — AC-B6 for memory-core.
 *
 * Failure mode: a recluster test in memory-core loses its ticket+AC citation in its
 * NAME (only a file header cites), so a coverage audit that greps test titles misses
 * an AC, or one of its required AC-B ids has no named test.
 * Tier: S (reads this project's recluster spec files as text; nothing spawned). Each
 * project guards its OWN files: a guard that read another project's files would be
 * served stale from the nx cache when only those files change.
 * Gap statement: checks titles, not that the named test asserts the right thing;
 * assertion strength is each owning spec's job.
 * Items: 90ba140a / 2f998081 AC-B6 (every test cites `<item uid> AC-B<n>`).
 *
 * Risk map (Light): a title without a uid+AC cite -> fail; an AC-B title citing only
 * one of the two uids -> fail; any required AC uncited in memory-core -> fail.
 *
 * Red run (recorded 2026-10-21, worktree k-r1): fault seeded in recluster-job-background.90ba140a.spec.ts,
 * the title `90ba140a/2f998081 AC-B2: stored statuses map ...` reverted to `stored statuses map ...`.
 * Command: npx nx test memory-core -- src/recluster-ac-b6-citations.90ba140a.spec.ts
 * Exit 1: `every recluster test title cites its ticket and AC` AssertionError listing
 * that file and title. Restored byte-identical (cmp) and re-run green, exit 0.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';

const FILES = [
  'recluster-job-background.90ba140a.spec.ts',
  'recluster-job-corrections.90ba140a.spec.ts',
  'recluster-job-corrections.90ba140a.ac-d.spec.ts',
];
const REQUIRED = ['B1', 'B2', 'B3', 'B4'];

const titles = FILES.flatMap((file) => {
  const text = fs.readFileSync(path.join(__dirname, file), 'utf8');
  return [...text.matchAll(/^\s*it\(\s*(['"`])((?:\\.|(?!\1).)*)\1/gm)].map((m) => ({ file, title: m[2]! }));
});

describe('90ba140a/2f998081 AC-B6 memory-core recluster tests cite their ticket and AC in the test name', () => {
  it('90ba140a/2f998081 AC-B6: the recluster specs are found and contain tests', () => {
    expect(titles.length).toBeGreaterThan(30);
    for (const f of FILES) expect(titles.some((t) => t.file === f)).toBe(true);
  });

  it('90ba140a/2f998081 AC-B6: every recluster test title cites its ticket and AC', () => {
    const bad = titles.filter((t) => !/\b(90ba140a|2f998081)[\w/]* AC-[A-Z]\d+/.test(t.title));
    expect(bad).toEqual([]);
  });

  it('90ba140a/2f998081 AC-B6: every AC-B title cites BOTH shared-AC items', () => {
    const bad = titles.filter((t) => /\bAC-B\d/.test(t.title) && !/90ba140a\/2f998081 AC-B\d/.test(t.title));
    expect(bad).toEqual([]);
  });

  it.each(REQUIRED)('90ba140a/2f998081 AC-B6: %s has at least one test named with its cite in this project', (id) => {
    const named = titles.filter((t) => t.title.includes('90ba140a/2f998081') && new RegExp(`\\bAC-${id}\\b`).test(t.title));
    expect(named.length).toBeGreaterThan(0);
  });
});
