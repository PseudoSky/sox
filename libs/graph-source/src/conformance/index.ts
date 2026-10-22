/**
 * `@adhd/sox-graph-source/conformance` - the behavioural-contract suite every GraphSource adapter spec calls.
 * Imports the test runner, so it is deliberately not re-exported from the package root.
 */
import { describe, it } from 'vitest';
import type { MakeConformanceHarness } from '../contract/graph-source';
import { CONFORMANCE_CASES } from './cases';

export { CONFORMANCE_CASES } from './cases';
export type { ConformanceCase } from './cases';
export { InMemoryGraphSource, IN_MEMORY_FIXTURE, createInMemoryGraphSource, makeInMemoryHarness } from './in-memory-source';
export type { InMemorySourceOptions } from './in-memory-source';

/**
 * Registers one vitest test per behavioural-contract case (API-CONTRACT.md B, cases 1-14). `makeSource` is called
 * once per case so cases may mutate fixtures and close sources without affecting each other; `dispose` always runs.
 */
export function runGraphSourceConformance(makeSource: MakeConformanceHarness, label = 'GraphSource conformance'): void {
  describe(label, () => {
    for (const c of CONFORMANCE_CASES) {
      it(`case ${c.number}: ${c.title}`, async () => {
        const harness = await makeSource();
        try {
          await c.run(harness);
        } finally {
          await harness.dispose();
        }
      });
    }
  });
}
