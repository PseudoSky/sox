/** panels.css (1fdcd72f AC-G37): fetches nothing, and uses only tokens that app.css defines (no magic colours). */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const panels = readFileSync(resolve(__dirname, 'panels.css'), 'utf8');
const app = readFileSync(resolve(__dirname, '../app/app.css'), 'utf8');

describe('panels.css', () => {
  it('1fdcd72f AC-G37 loads nothing: no @import, url(), @font-face or remote host', () => {
    expect(panels).not.toMatch(/@import/);
    expect(panels).not.toMatch(/url\(/);
    expect(panels).not.toMatch(/@font-face/);
    expect(panels).not.toMatch(/https?:\/\//);
  });

  it('1fdcd72f AC-G37 every var(--gx-*) it reads is defined by app.css, and it defines no colour of its own', () => {
    const used = new Set([...panels.matchAll(/var\((--gx-[a-z0-9-]+)\)/g)].map((m) => m[1] as string));
    expect(used.size).toBeGreaterThan(8);
    for (const token of used) expect(app, token).toContain(`${token}:`);
    expect(panels).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(panels).not.toMatch(/\brgba?\(/);
  });

  it('1fdcd72f AC-UI18 respects the reduced-motion baseline: its only animation is the spinner, which is switched off there', () => {
    expect([...panels.matchAll(/animation:\s+(?!none)/g)]).toHaveLength(1);
    expect(app).toContain('@media (prefers-reduced-motion: reduce)');
  });
});
