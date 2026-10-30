/**
 * Tier: unit (pure geometry, no DOM).
 * Failure mode guarded: hull, centroid, padding and nearest-in-direction maths: a wrong hull outlines the wrong members, a wrong nearest picks the wrong node for keyboard navigation.
 * Fidelity gap: none; inputs are exact coordinates.
 */
import { describe, expect, it } from 'vitest';
import { boundsOf, centroid, convexHull, nearestInDirection, padPolygon } from './geometry';

describe('convexHull', () => {
  it('7aa7ca41 AC-UI49 returns the outline of a point cloud and drops interior, duplicate and collinear points', () => {
    const pts = [
      { x: 0, y: 0 }, { x: 10, y: 0 }, { x: 10, y: 10 }, { x: 0, y: 10 },
      { x: 5, y: 5 }, { x: 5, y: 0 }, { x: 0, y: 0 }, { x: 2, y: 3 },
    ];
    const hull = convexHull(pts);
    expect(hull).toHaveLength(4);
    expect(new Set(hull.map((p) => `${p.x},${p.y}`))).toEqual(new Set(['0,0', '10,0', '10,10', '0,10']));
  });

  it('7aa7ca41 AC-UI49 fewer than three distinct points are returned as they are', () => {
    expect(convexHull([{ x: 1, y: 1 }, { x: 1, y: 1 }])).toEqual([{ x: 1, y: 1 }]);
    expect(convexHull([])).toEqual([]);
  });
});

describe('padPolygon and bounds', () => {
  it('7aa7ca41 AC-UI49 padding pushes every vertex away from the centroid by the given distance', () => {
    const sq = [{ x: -1, y: -1 }, { x: 1, y: -1 }, { x: 1, y: 1 }, { x: -1, y: 1 }];
    const padded = padPolygon(sq, 14);
    const c = centroid(sq);
    for (let i = 0; i < 4; i++) {
      const before = Math.hypot(sq[i]!.x - c.x, sq[i]!.y - c.y);
      const after = Math.hypot(padded[i]!.x - c.x, padded[i]!.y - c.y);
      expect(after - before).toBeCloseTo(14, 6);
    }
  });
  it('7aa7ca41 AC-UI49 boundsOf is null for no points', () => {
    expect(boundsOf([])).toBeNull();
    expect(boundsOf([{ x: 1, y: 2 }, { x: -3, y: 9 }])).toEqual({ minX: -3, minY: 2, maxX: 1, maxY: 9 });
  });
});

describe('nearestInDirection', () => {
  const pos = new Map([
    ['c', { x: 0, y: 0 }], ['r', { x: 10, y: 1 }], ['r2', { x: 30, y: 0 }], ['l', { x: -5, y: 0 }],
    ['u', { x: 0, y: -8 }], ['d', { x: 1, y: 9 }], ['diag', { x: 4, y: 9 }],
  ]);
  it('7aa7ca41 AC-UI45 picks the nearest node inside the 45 degree cone of each direction (screen y grows downward)', () => {
    expect(nearestInDirection(pos, 'c', 'right')).toBe('r');
    expect(nearestInDirection(pos, 'c', 'left')).toBe('l');
    expect(nearestInDirection(pos, 'c', 'up')).toBe('u');
    expect(nearestInDirection(pos, 'c', 'down')).toBe('d');
  });
  it('7aa7ca41 AC-UI45 returns null for an unknown origin or an empty cone, and honours skip', () => {
    expect(nearestInDirection(pos, 'nope', 'up')).toBeNull();
    expect(nearestInDirection(pos, 'r2', 'right')).toBeNull();
    expect(nearestInDirection(pos, 'c', 'right', (id) => id === 'r')).toBe('r2');
  });
  it('7aa7ca41 AC-UI45 breaks distance ties by id', () => {
    const tie = new Map([['o', { x: 0, y: 0 }], ['b', { x: 5, y: -1 }], ['a', { x: 5, y: 1 }]]);
    expect(nearestInDirection(tie, 'o', 'right')).toBe('a');
  });
});
