/**
 * Tier: unit (pure merge of incoming positions into the position book).
 * Failure mode guarded: a newly computed position overwriting a position the user already sees, which makes expanded neighbourhoods jump.
 * Fidelity gap: none; the physics that produces the incoming positions is covered by compute.spec.ts.
 */
/**
 * Seeded fault (red evidence, AC-G42): delete the `continue` after `refused.push(id)` in mergePositions, so an incoming
 * position overwrites an existing one. The 'refused' negative control fails.
 */
import type { NodeId } from '@adhd/sox-graph-source/wire';
import { describe, expect, it } from 'vitest';
import type { XY } from '../../state/layout-engine';
import { seeded } from '../../test/builders';
import { wedge, wnode } from '../testing';
import { anchorFor, maxDisplacement, mergePositions, seedAround } from './merge';

const book = (n: number, seed = 3): Map<NodeId, XY> => {
  const rnd = seeded(seed);
  return new Map(Array.from({ length: n }, (_v, i) => [`p${i}`, { x: rnd() * 1000, y: rnd() * 1000 }] as const));
};

describe('mergePositions', () => {
  it('7aa7ca41 AC-UI4 a 40-member incoming set leaves every pre-existing node at displacement exactly 0', () => {
    const existing = book(4999);
    const incoming = new Map<NodeId, XY>(Array.from({ length: 40 }, (_v, i) => [`m${i}`, { x: i, y: -i }] as const));
    const { merged, added } = mergePositions(existing, incoming);
    expect(added.size).toBe(40);
    expect(merged.size).toBe(5039);
    expect(maxDisplacement(existing, merged)).toBe(0);
  });

  it('7aa7ca41 AC-G42 an incoming position for a pre-existing id is refused (negative control: the metric can fail)', () => {
    const existing = book(10);
    const incoming = new Map<NodeId, XY>([['p3', { x: -1, y: -1 }], ['fresh', { x: 5, y: 5 }]]);
    const { merged, refused, added } = mergePositions(existing, incoming);
    expect(refused).toEqual(['p3']);
    expect([...added.keys()]).toEqual(['fresh']);
    expect(merged.get('p3')).toEqual(existing.get('p3'));
    // The naive merge (incoming wins) is what would break the guarantee; the metric must see it.
    const naive = new Map([...existing, ...incoming]);
    expect(maxDisplacement(existing, naive)).toBeGreaterThan(0);
  });

  it('7aa7ca41 AC-UI4 does not alias its inputs: mutating the merged map never changes the book', () => {
    const existing = book(3);
    const { merged } = mergePositions(existing, new Map());
    merged.get('p0')!.x = 12345;
    expect(existing.get('p0')!.x).not.toBe(12345);
  });

  it('7aa7ca41 AC-UI4 maxDisplacement counts a missing node as infinite displacement', () => {
    expect(maxDisplacement(new Map([['a', { x: 0, y: 0 }]]), new Map())).toBe(Infinity);
  });
});

describe('seedAround', () => {
  it('7aa7ca41 AC-G42 is deterministic and independent of input order', () => {
    const ids = ['c', 'a', 'b', 'd'];
    const a = seedAround({ x: 10, y: 20 }, ids);
    const b = seedAround({ x: 10, y: 20 }, [...ids].reverse());
    expect([...a]).toEqual([...b]);
  });

  it('7aa7ca41 AC-G42 places distinct points around the anchor, none on it', () => {
    const out = seedAround({ x: 100, y: 100 }, Array.from({ length: 40 }, (_v, i) => `m${i}`));
    const keys = new Set([...out.values()].map((p) => `${p.x.toFixed(4)},${p.y.toFixed(4)}`));
    expect(keys.size).toBe(40);
    for (const p of out.values()) expect(Math.hypot(p.x - 100, p.y - 100)).toBeGreaterThan(0);
  });
});

describe('anchorFor', () => {
  const positions = new Map<NodeId, XY>([['meta', { x: 50, y: 60 }], ['x', { x: 0, y: 0 }], ['y', { x: 10, y: 20 }]]);
  it('7aa7ca41 AC-G42 anchors incoming members on the position the community meta-node keeps while hidden', () => {
    expect(anchorFor([wnode('m1', { communityId: 'meta' })], [], positions)).toEqual({ x: 50, y: 60 });
  });
  it('7aa7ca41 AC-G42 otherwise anchors on the centroid of already-placed neighbours', () => {
    expect(anchorFor([wnode('n')], [wedge('n', 'x'), wedge('y', 'n')], positions)).toEqual({ x: 5, y: 10 });
  });
  it('7aa7ca41 AC-G42 has no anchor when nothing placed is related', () => {
    expect(anchorFor([wnode('n')], [], positions)).toBeUndefined();
  });
});
