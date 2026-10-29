/**
 * Palette and style book (UI-SPEC section 5). The twelve slots mirror the `--gx-slot-*` tokens in `app/app.css` (a spec
 * compares the two so they cannot drift); the renderer needs resolved colour strings, not CSS variables.
 * `createStyleBook` is the one place a kind or rel becomes a slot and a shape. The Legend (AC-UI27) must import it.
 */
import type { GraphSchema, NodeId } from '@adhd/sox-graph-source/wire';
import { PALETTE_SLOTS } from './limits';
import type { NodeShape, StyleBook, ThemeTokens } from './adapter/types';

export const LIGHT_PALETTE: readonly string[] = [
  '#0b6cb5', '#b85c00', '#1b7f4b', '#b3265f', '#6b4fb8', '#8a6d00', '#00798c', '#b0331f', '#4a5f78', '#7a8b00', '#9c2fa8', '#5b6770',
];
export const DARK_PALETTE: readonly string[] = [
  '#5aa9f0', '#f0a04a', '#4fc98a', '#f06a9e', '#a994f2', '#d8bc3a', '#3cc4d8', '#f07a62', '#9db1c9', '#b6cf3a', '#d98be6', '#a3adb8',
];

export const LIGHT_TOKENS: ThemeTokens = { bg: '#ffffff', text: '#14181d', edge: '#7b8794', focus: '#0b57d0', palette: LIGHT_PALETTE };
export const DARK_TOKENS: ThemeTokens = { bg: '#0f1419', text: '#e6e9ee', edge: '#6b7787', focus: '#8ab4f8', palette: DARK_PALETTE };

export function themeTokens(theme: 'light' | 'dark'): ThemeTokens {
  return theme === 'dark' ? DARK_TOKENS : LIGHT_TOKENS;
}

export const SHAPES_BY_BAND: readonly NodeShape[] = ['circle', 'square', 'diamond', 'triangle'];

/** Slots 0-2 circle, 3-5 square, 6-8 diamond, 9-11 triangle: shape is the second, colour-blind-safe channel. */
export function shapeFor(colorKey: number): NodeShape {
  const band = Math.floor(normaliseSlot(colorKey) / 3);
  return SHAPES_BY_BAND[band] ?? 'circle';
}

export function normaliseSlot(slot: number): number {
  if (!Number.isFinite(slot)) return 0;
  return ((Math.trunc(slot) % PALETTE_SLOTS) + PALETTE_SLOTS) % PALETTE_SLOTS;
}

/** 32-bit FNV-1a; deterministic across sessions so a community keeps its hull colour. */
export function fnv1a(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

type StyleSchema = Pick<GraphSchema, 'kinds' | 'rels'>;

/** Rels with an index at or past this position in the schema ordering get a dash (only drawn where `edgeDash`). */
export const DASHED_REL_INDEX = 6;

/**
 * Kind -> {slot, shape, sizeBy}. A server `StyleHint.shape` is honoured only while it keeps (slot, shape) unique within
 * the schema (first kind in schema order wins); otherwise the shape derives from the slot. Kinds the schema does not
 * list get a stable slot from the hash of the kind.
 */
export function createStyleBook(schema: StyleSchema | null): StyleBook {
  const kinds = new Map<string, { colorSlot: number; shape: NodeShape; sizeBy: 'importance' | 'degree' | 'memberCount' | 'fixed' }>();
  const taken = new Set<string>();
  for (const k of schema?.kinds ?? []) {
    const colorSlot = normaliseSlot(k.style.colorKey);
    const hinted = k.style.shape;
    const hintKey = hinted === undefined ? '' : `${colorSlot}|${hinted}`;
    const shape = hinted !== undefined && !taken.has(hintKey) ? hinted : shapeFor(colorSlot);
    taken.add(`${colorSlot}|${shape}`);
    kinds.set(k.kind, { colorSlot, shape, sizeBy: k.style.sizeBy ?? 'importance' });
  }
  const rels = new Map<string, { colorSlot: number; dashed: boolean }>();
  (schema?.rels ?? []).forEach((r, i) => {
    rels.set(r.rel, { colorSlot: normaliseSlot(r.style.colorKey), dashed: i >= DASHED_REL_INDEX });
  });
  return {
    node(kind) {
      const known = kinds.get(kind);
      if (known !== undefined) return known;
      const colorSlot = fnv1a(kind) % PALETTE_SLOTS;
      return { colorSlot, shape: shapeFor(colorSlot), sizeBy: 'importance' };
    },
    rel(rel) {
      return rels.get(rel) ?? { colorSlot: fnv1a(rel) % PALETTE_SLOTS, dashed: false };
    },
    hullSlot(communityId: NodeId) {
      return fnv1a(communityId) % PALETTE_SLOTS;
    },
  };
}
