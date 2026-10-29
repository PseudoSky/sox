/**
 * StyleBook and palette (1fdcd72f; AC-UI27 shared StyleBook, AC-UI28 palette). The contrast maths is WCAG 2.x relative
 * luminance computed here from the SHIPPED tokens in app.css, so a change to a token is what breaks the test.
 * Seeded faults (red before green, recorded 2026-10-29):
 *   F5 shapeFor(slot) always 'circle'                 -> "(colorSlot, shape) unique across slots" failed
 *   F6 createStyleBook honours every server shape      -> "honours a server shape only when it keeps the pair unique" failed
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { GraphSchema } from '@adhd/sox-graph-source/wire';
import { describe, expect, it } from 'vitest';
import { SCHEMA } from '../test/builders';
import { PALETTE_SIZE, createStyleBook, deriveKinds, fnv1a, shapeFor, type NodeShape } from './style-book';

const css = readFileSync(resolve(__dirname, '../app/app.css'), 'utf8');

function block(start: string, end: string): string {
  const a = css.indexOf(start);
  return css.slice(a, css.indexOf(end, a + start.length));
}
const LIGHT = block(':root {', ":root[data-theme='dark']");
const DARK = block(":root[data-theme='dark']", '@media (prefers-color-scheme');

function tokens(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of text.matchAll(/(--gx-[a-z0-9-]+):\s*(#[0-9a-fA-F]{6})\s*;/g)) out[m[1] as string] = m[2] as string;
  return out;
}

function luminance(hex: string): number {
  const channel = (i: number): number => {
    const c = parseInt(hex.slice(1 + i * 2, 3 + i * 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(0) + 0.7152 * channel(1) + 0.0722 * channel(2);
}
function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

const themes = [
  ['light', tokens(LIGHT)],
  ['dark', tokens(DARK)],
] as const;

describe('palette', () => {
  it('1fdcd72f AC-UI28 the token reader finds every slot in both themes (it cannot pass vacuously)', () => {
    for (const [, t] of themes) {
      for (let i = 0; i < PALETTE_SIZE; i++) expect(t[`--gx-slot-${i}`]).toMatch(/^#[0-9a-f]{6}$/i);
      expect(t['--gx-bg']).toBeDefined();
    }
  });

  describe.each(themes)('%s theme', (_name, t) => {
    it('1fdcd72f AC-UI28 all 12 slots are at least 3:1 against --gx-bg', () => {
      const bg = t['--gx-bg'] as string;
      for (let i = 0; i < PALETTE_SIZE; i++) {
        expect(contrast(t[`--gx-slot-${i}`] as string, bg), `slot ${i}`).toBeGreaterThanOrEqual(3);
      }
    });

    it('1fdcd72f AC-UI28 token text pairs meet 4.5:1 and non-text tokens 3:1', () => {
      const get = (k: string): string => t[k] as string;
      const text: Array<[string, string]> = [
        ['--gx-text', '--gx-bg'],
        ['--gx-text', '--gx-surface'],
        ['--gx-muted', '--gx-bg'],
        ['--gx-muted', '--gx-surface'],
        ['--gx-accent', '--gx-bg'],
        ['--gx-danger', '--gx-bg'],
        ['--gx-warn-text', '--gx-warn-bg'],
      ];
      for (const [fg, bg] of text) expect(contrast(get(fg), get(bg)), `${fg} on ${bg}`).toBeGreaterThanOrEqual(4.5);
      for (const k of ['--gx-edge', '--gx-border', '--gx-focus']) expect(contrast(get(k), get('--gx-bg')), k).toBeGreaterThanOrEqual(3);
    });
  });

  it('1fdcd72f AC-UI28 (colorSlot, shape) is unique across the 12 slots and covers all four shapes', () => {
    const pairs = Array.from({ length: PALETTE_SIZE }, (_, i) => `${i}:${shapeFor(i)}`);
    expect(new Set(pairs).size).toBe(PALETTE_SIZE);
    expect(new Set(Array.from({ length: PALETTE_SIZE }, (_, i) => shapeFor(i)))).toEqual(new Set<NodeShape>(['circle', 'square', 'diamond', 'triangle']));
  });

  it('1fdcd72f AC-UI28 shapeFor follows the specified bands: 0-2 circle, 3-5 square, 6-8 diamond, 9-11 triangle', () => {
    const bands: NodeShape[] = ['circle', 'square', 'diamond', 'triangle'];
    for (let i = 0; i < PALETTE_SIZE; i++) expect(shapeFor(i)).toBe(bands[Math.floor(i / 3)]);
  });

  it('1fdcd72f AC-UI28 slots that were confusable under colour-vision deficiency land on different shapes', () => {
    for (const [a, b] of [[1, 5], [5, 9], [4, 10], [3, 7], [8, 11]] as const) expect(shapeFor(a)).not.toBe(shapeFor(b));
  });
});

describe('createStyleBook', () => {
  it('1fdcd72f AC-UI27 resolves each schema kind and rel to the slot of its StyleHint and the derived shape', () => {
    const book = createStyleBook(SCHEMA);
    expect(book.node('entity')).toEqual({ colorSlot: 0, shape: 'circle', sizeBy: 'importance' });
    expect(book.node('claim')).toEqual({ colorSlot: 1, shape: 'circle', sizeBy: 'importance' });
    expect(book.rel('MEMBER_OF')).toEqual({ colorSlot: 1, dashed: false });
  });

  it('1fdcd72f AC-UI27 honours a server shape only when it keeps the (colorSlot, shape) pair unique within the schema', () => {
    const schema: GraphSchema = {
      ...SCHEMA,
      kinds: [
        { kind: 'a', count: 1, propertyKeys: [], style: { colorKey: 0, shape: 'square' } },
        { kind: 'b', count: 1, propertyKeys: [], style: { colorKey: 0, shape: 'square' } },
        { kind: 'c', count: 1, propertyKeys: [], style: { colorKey: 3 } },
      ],
    };
    const book = createStyleBook(schema);
    expect(book.node('a').shape).toBe('square');
    expect(book.node('b').shape).toBe('circle');
    expect(book.node('c').shape).toBe('square');
  });

  it('1fdcd72f AC-UI27 unknown kinds get a stable slot from a hash, with the shape derived from it', () => {
    const book = createStyleBook(null);
    const s = book.node('mystery');
    expect(s.colorSlot).toBe(fnv1a('mystery') % PALETTE_SIZE);
    expect(s.shape).toBe(shapeFor(s.colorSlot));
    expect(book.node('mystery')).toEqual(s);
  });

  it('1fdcd72f AC-UI27 rels with index >= 6 in the schema ordering are dashed', () => {
    const rels = Array.from({ length: 8 }, (_, i) => ({ rel: `R${i}`, count: 1, directed: true as const, style: { colorKey: i } }));
    const book = createStyleBook({ kinds: [], rels });
    expect(rels.map((r) => book.rel(r.rel).dashed)).toEqual([false, false, false, false, false, false, true, true]);
  });

  it('1fdcd72f AC-UI27 community hulls use fnv1a(communityId) % 12', () => {
    expect(createStyleBook(null).hullSlot('community-7')).toBe(fnv1a('community-7') % PALETTE_SIZE);
  });

  it('1fdcd72f AC-UI27 deriveKinds builds a client palette from the kinds present when the schema is unavailable', () => {
    const kinds = deriveKinds({ zeta: 2, alpha: 5 });
    expect(kinds.map((k) => k.kind)).toEqual(['alpha', 'zeta']);
    expect(kinds[0]?.style.colorKey).toBe(fnv1a('alpha') % PALETTE_SIZE);
  });
});
