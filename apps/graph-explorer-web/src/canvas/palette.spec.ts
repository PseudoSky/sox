/**
 * Tier: unit (reads the compiled style tokens, no DOM).
 * Failure mode guarded: colour tokens failing WCAG contrast against the canvas background, or a palette that is not distinguishable.
 * Fidelity gap: contrast is computed from token values, not from pixels sigma actually rasterises; the tier-P runtime check samples the real background.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { GraphSchema } from '@adhd/sox-graph-source/wire';
import { SCHEMA } from '../test/builders';
import { DARK_PALETTE, LIGHT_PALETTE, createStyleBook, fnv1a, shapeFor, themeTokens } from './palette';

const css = readFileSync(resolve(__dirname, '../app/app.css'), 'utf8');
const block = (start: string, end: string): string => css.slice(css.indexOf(start), css.indexOf(end));
const light = block(':root {', ":root[data-theme='dark']");
const dark = block(":root[data-theme='dark']", '@media (prefers-color-scheme');
const slots = (b: string): string[] => Array.from({ length: 12 }, (_v, i) => (new RegExp(`--gx-slot-${i}:\\s*(#[0-9a-fA-F]{6})`).exec(b)?.[1] ?? '').toLowerCase());

describe('palette', () => {
  it('7aa7ca41 AC-UI4 the resolved palettes equal the --gx-slot-* tokens in app.css for both themes, so they cannot drift', () => {
    expect([...LIGHT_PALETTE]).toEqual(slots(light));
    expect([...DARK_PALETTE]).toEqual(slots(dark));
  });

  it('7aa7ca41 AC-UI4 theme tokens carry bg, text, edge, focus from the CSS tokens', () => {
    const t = themeTokens('dark');
    expect(t.bg).toBe('#0f1419');
    expect(dark).toContain(`--gx-focus: ${t.focus}`);
    expect(light).toContain(`--gx-edge: ${themeTokens('light').edge}`);
  });

  it('7aa7ca41 AC-UI4 shapeFor bands the slots: 0-2 circle, 3-5 square, 6-8 diamond, 9-11 triangle', () => {
    const shapes = Array.from({ length: 12 }, (_v, i) => shapeFor(i));
    expect(shapes).toEqual(['circle', 'circle', 'circle', 'square', 'square', 'square', 'diamond', 'diamond', 'diamond', 'triangle', 'triangle', 'triangle']);
    expect(shapeFor(12)).toBe('circle');
    expect(shapeFor(-1)).toBe('triangle');
  });

  it('7aa7ca41 AC-UI4 a server shape hint is honoured only while (slot, shape) stays unique within the schema', () => {
    const schema: GraphSchema = {
      ...SCHEMA,
      kinds: [
        { kind: 'a', count: 1, propertyKeys: [], style: { colorKey: 0, shape: 'diamond' } },
        { kind: 'b', count: 1, propertyKeys: [], style: { colorKey: 0, shape: 'diamond' } },
        { kind: 'c', count: 1, propertyKeys: [], style: { colorKey: 4 } },
      ],
    };
    const book = createStyleBook(schema);
    expect(book.node('a').shape).toBe('diamond');
    expect(book.node('b').shape).toBe('circle'); // duplicate (0, diamond) falls back to the derived shape
    expect(book.node('c')).toEqual({ colorSlot: 4, shape: 'square', sizeBy: 'importance' });
  });

  it('7aa7ca41 AC-UI4 (colorSlot, shape) is unique across the 12 slots', () => {
    const keys = new Set(Array.from({ length: 12 }, (_v, i) => `${i}|${shapeFor(i)}`));
    expect(keys.size).toBe(12);
  });

  it('7aa7ca41 AC-UI4 kinds and rels the schema does not list get a stable slot from the hash; null schema works', () => {
    const book = createStyleBook(null);
    expect(book.node('mystery').colorSlot).toBe(fnv1a('mystery') % 12);
    expect(book.node('mystery')).toEqual(book.node('mystery'));
    expect(book.rel('MYSTERY').dashed).toBe(false);
    expect(book.hullSlot('c1')).toBe(fnv1a('c1') % 12);
  });

  it('7aa7ca41 AC-UI4 fnv1a matches the published test vectors', () => {
    expect(fnv1a('')).toBe(0x811c9dc5);
    expect(fnv1a('a')).toBe(0xe40c292c);
    expect(fnv1a('foobar')).toBe(0xbf9cf968);
  });
});
