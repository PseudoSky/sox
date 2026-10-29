import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const css = readFileSync(resolve(__dirname, '../app/app.css'), 'utf8');

describe('app.css baseline', () => {
  it('9ff9ba0e AC-G37 the stylesheet loads nothing: no @import, no url(), no @font-face, no remote host', () => {
    expect(css).not.toMatch(/@import/);
    expect(css).not.toMatch(/url\(/);
    expect(css).not.toMatch(/@font-face/);
    expect(css).not.toMatch(/https?:\/\//);
  });

  it('9ff9ba0e AC-G37 fonts are the system stack only, with a monospace system family for ids', () => {
    expect(css).toContain("--gx-font: system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif;");
    expect(css).toContain('--gx-font-mono: ui-monospace');
  });

  it('9ff9ba0e AC-UI42 light and dark tokens exist under [data-theme] with a prefers-color-scheme fallback and reduced-motion handling', () => {
    expect(css).toContain(":root[data-theme='dark']");
    expect(css).toContain('@media (prefers-color-scheme: dark)');
    expect(css).toContain(':root:not([data-theme])');
    expect(css).toContain('@media (prefers-reduced-motion: reduce)');
    const tokens = (block: string): string[] => [...block.matchAll(/--gx-[a-z0-9-]+(?=:)/g)].map((m) => m[0]);
    const light = css.slice(css.indexOf(':root {'), css.indexOf(":root[data-theme='dark']"));
    const dark = css.slice(css.indexOf(":root[data-theme='dark']"), css.indexOf('@media (prefers-color-scheme'));
    for (const t of ['--gx-bg', '--gx-surface', '--gx-text', '--gx-muted', '--gx-accent', '--gx-focus', '--gx-danger', '--gx-warn-bg', '--gx-warn-text', '--gx-edge', '--gx-border']) {
      expect(tokens(light)).toContain(t);
      expect(tokens(dark)).toContain(t);
    }
    for (let i = 0; i < 12; i++) {
      expect(tokens(light)).toContain(`--gx-slot-${i}`);
      expect(tokens(dark)).toContain(`--gx-slot-${i}`);
    }
  });
});
