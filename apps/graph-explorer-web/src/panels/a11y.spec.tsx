/** Negative control for the axe helper: it must actually report a serious violation, or every a11y test is vacuous. */
import { render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { seriousViolations } from './a11y.testing';

describe('axe helper', () => {
  it('1fdcd72f AC-UI18 reports a serious violation for a button with no accessible name (negative control)', async () => {
    const { container } = render(<main><button type="button" /></main>);
    const found = await seriousViolations(container);
    expect(found.map((v) => v.id)).toContain('button-name');
  });

  it('1fdcd72f AC-UI18 reports nothing for a labelled button', async () => {
    const { container } = render(<main><button type="button">Go</button></main>);
    expect(await seriousViolations(container)).toEqual([]);
  });
});
