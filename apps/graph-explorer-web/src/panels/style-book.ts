/**
 * StyleBook (UI-SPEC section 5, components spec section 2): the one function from a kind / relation / community to its
 * visual slot and shape. The Legend renders from it (1fdcd72f AC-UI27) and the canvas is meant to consume the same
 * instance, so a legend entry can never disagree with the node it describes.
 *
 * Kind is encoded by colour slot (`--gx-slot-N`) AND shape: twelve hues are not separable under colour-vision
 * deficiency, so `shapeFor` is mandatory, not decoration (1fdcd72f AC-UI28).
 */
import type { GraphSchema, KindInfo, RelInfo, StyleHint } from '@adhd/sox-graph-source/wire';

export const PALETTE_SIZE = 12;

export type NodeShape = 'circle' | 'square' | 'diamond' | 'triangle';
export const NODE_SHAPES: readonly NodeShape[] = ['circle', 'square', 'diamond', 'triangle'];

/** Slots 0-2 circle, 3-5 square, 6-8 diamond, 9-11 triangle. */
export function shapeFor(colorSlot: number): NodeShape {
  return NODE_SHAPES[Math.floor(normaliseSlot(colorSlot) / 3)] ?? 'circle';
}

export function normaliseSlot(n: number): number {
  const i = Math.trunc(n);
  return ((i % PALETTE_SIZE) + PALETTE_SIZE) % PALETTE_SIZE;
}

/** FNV-1a 32-bit: a stable slot for names the schema does not describe, and for community hulls. */
export function fnv1a(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

export interface NodeStyle {
  colorSlot: number;
  shape: NodeShape;
  sizeBy: NonNullable<StyleHint['sizeBy']>;
}

export interface RelStyle {
  colorSlot: number;
  /** Rels with index >= 6 in the schema ordering are dashed where the renderer supports edge dashes. */
  dashed: boolean;
}

export interface StyleBook {
  node(kind: string): NodeStyle;
  rel(rel: string): RelStyle;
  hullSlot(communityId: string): number;
}

const DASHED_FROM_INDEX = 6;

/**
 * Build the style book of a schema. A server `StyleHint.shape` is honoured only when it keeps `(colorSlot, shape)`
 * unique within the schema (first claim wins in schema order); otherwise the derived shape is used.
 */
export function createStyleBook(schema: Pick<GraphSchema, 'kinds' | 'rels'> | null): StyleBook {
  const kinds = new Map<string, NodeStyle>();
  const claimed = new Set<string>();
  for (const k of schema?.kinds ?? []) {
    const colorSlot = normaliseSlot(k.style.colorKey);
    const hinted = k.style.shape;
    const key = (s: NodeShape): string => `${colorSlot}:${s}`;
    const shape: NodeShape = hinted !== undefined && !claimed.has(key(hinted)) ? hinted : shapeFor(colorSlot);
    claimed.add(key(shape));
    kinds.set(k.kind, { colorSlot, shape, sizeBy: k.style.sizeBy ?? 'importance' });
  }
  const rels = new Map<string, RelStyle>();
  (schema?.rels ?? []).forEach((r, i) => {
    rels.set(r.rel, { colorSlot: normaliseSlot(r.style.colorKey), dashed: i >= DASHED_FROM_INDEX });
  });
  return {
    node: (kind) => {
      const known = kinds.get(kind);
      if (known !== undefined) return known;
      const colorSlot = fnv1a(kind) % PALETTE_SIZE;
      return { colorSlot, shape: shapeFor(colorSlot), sizeBy: 'importance' };
    },
    rel: (rel) => rels.get(rel) ?? { colorSlot: fnv1a(rel) % PALETTE_SIZE, dashed: false },
    hullSlot: (communityId) => fnv1a(communityId) % PALETTE_SIZE,
  };
}

/** Kinds known only from the loaded nodes (the schema failed or has not arrived): a client-derived palette. */
export function deriveKinds(counts: Readonly<Record<string, number>>): KindInfo[] {
  return Object.keys(counts)
    .sort()
    .map((kind) => ({ kind, count: counts[kind] ?? 0, propertyKeys: [], style: { colorKey: fnv1a(kind) % PALETTE_SIZE } }));
}

export function deriveRels(counts: Readonly<Record<string, number>>): RelInfo[] {
  return Object.keys(counts)
    .sort()
    .map((rel) => ({ rel, count: counts[rel] ?? 0, directed: true as const, style: { colorKey: fnv1a(rel) % PALETTE_SIZE } }));
}
