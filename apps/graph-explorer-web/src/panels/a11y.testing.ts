/**
 * Test helper: run axe-core over a rendered subtree and return the serious / critical violations (1fdcd72f AC-G46,
 * AC-UI18). Imported only by specs; no production module imports it, so axe-core never reaches the
 * bundle. jsdom has no layout, so the colour-contrast rule is off here; token contrast is asserted separately from
 * the shipped stylesheet (AC-UI28), and the page-level contrast check belongs to the browser run.
 * Runs must not overlap: axe refuses a second concurrent run, so callers `await` each one.
 */
import axe from 'axe-core';

export interface A11yViolation {
  id: string;
  impact: string;
  help: string;
  nodes: string[];
}

export async function seriousViolations(root: Element): Promise<A11yViolation[]> {
  const results = await axe.run(root, {
    rules: { 'color-contrast': { enabled: false }, region: { enabled: false } },
    resultTypes: ['violations'],
  });
  return results.violations
    .filter((v) => v.impact === 'serious' || v.impact === 'critical')
    .map((v) => ({ id: v.id, impact: v.impact ?? '', help: v.help, nodes: v.nodes.map((n) => n.html) }));
}
