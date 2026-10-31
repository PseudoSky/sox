/**
 * Tier: unit (pure functions, no DOM). Failure mode guarded: pointer picking that answers null (or the wrong node) for small,
 * overlapping or off-grid nodes - sigma's GPU picking buffer measured 1-33 percent for small nodes, 0.7 percent for the size-2 dots
 * at LOD 0 (backlog f67d20a8, old 736d9428). Fidelity gap: these are screen-space points handed in by the test; whether the
 * adapters project real nodes to the right screen position, and whether real pointer input reaches `pickNode`, is covered by
 * sigma-mounted.spec.ts (fake sigma) and the tier-P AC-UI54 run in real Chrome (perf/run.mjs).
 *
 * Seeded faults (red evidence): dropping the `Math.max(drawnRadius, radius)` floor fails the min-radius specs; ranking by raw
 * distance instead of distance / radius fails the ordering spec; swapping the zIndex and order comparisons fails the tie-break
 * spec; ranking meta after order fails the meta spec; a grid that files points under their centre cell only (not every cell
 * their disc touches) fails the grid-equals-brute-force property.
 */
import { describe, expect, it } from 'vitest';
import { MIN_HIT_RADIUS_PX } from '../limits';
import { mulberry32 } from '../perf/fixture';
import { buildHitIndex, hitRadiusOf, hitTest, type HitPoint } from './hit-test';

const pt = (id: string, x: number, y: number, over: Partial<HitPoint> = {}): HitPoint => ({ id, x, y, drawnRadius: 2, zIndex: 0, order: 0, meta: false, ...over });

describe('hitTest: distance and radius', () => {
  it('7aa7ca41 AC-UI54 f67d20a8 picks the node whose centre is under the pointer and null where nothing is within reach', () => {
    const pts = [pt('a', 100, 100), pt('b', 200, 100)];
    expect(hitTest(pts, 100, 100)).toBe('a');
    expect(hitTest(pts, 200, 100)).toBe('b');
    expect(hitTest(pts, 150, 100)).toBeNull();
    expect(hitTest([], 10, 10)).toBeNull();
  });

  it('7aa7ca41 AC-UI54 f67d20a8 a drawn radius of 2 is floored to MIN_HIT_RADIUS_PX = 6: hit at 5.9 px, missed at 6.1 px', () => {
    expect(MIN_HIT_RADIUS_PX).toBe(6);
    const pts = [pt('dot', 50, 50, { drawnRadius: 2 })];
    expect(hitRadiusOf(pts[0] as HitPoint)).toBe(6);
    expect(hitTest(pts, 50 + 5.9, 50)).toBe('dot');
    expect(hitTest(pts, 50 + 6.1, 50)).toBeNull();
    expect(hitTest(pts, 50, 50 - 3)).toBe('dot');
  });

  it('7aa7ca41 AC-UI54 f67d20a8 a node drawn larger than the floor keeps its drawn radius; the radius argument overrides the floor', () => {
    const big = [pt('big', 0, 0, { drawnRadius: 20 })];
    expect(hitTest(big, 19, 0)).toBe('big');
    expect(hitTest(big, 21, 0)).toBeNull();
    const dot = [pt('dot', 0, 0, { drawnRadius: 2 })];
    expect(hitTest(dot, 9, 0, 10)).toBe('dot');
    expect(hitTest(dot, 9, 0)).toBeNull();
  });

  it('7aa7ca41 AC-UI54 f67d20a8 chooses the smallest distance / radius, not the smallest distance', () => {
    // pointer at x=0: "dot" is 4 px away with hit radius 6 (0.667); "big" is 5 px away with radius 30 (0.167) and wins
    const pts = [pt('dot', 4, 0, { drawnRadius: 2 }), pt('big', -5, 0, { drawnRadius: 30 })];
    expect(hitTest(pts, 0, 0)).toBe('big');
    // pointer at x=3.5: "dot" 0.5 px away (0.083) beats "big" 8.5 px away (0.283)
    expect(hitTest(pts, 3.5, 0)).toBe('dot');
  });

  it('7aa7ca41 AC-UI54 f67d20a8 non-finite positions are never picked and do not poison the others', () => {
    const pts = [pt('nan', Number.NaN, 5), pt('inf', Number.POSITIVE_INFINITY, 0), pt('ok', 5, 5)];
    expect(hitTest(pts, 5, 5)).toBe('ok');
    expect(hitTest(pts, Number.NaN, 5)).toBeNull();
  });
});

describe('hitTest: occlusion and the tie-break order', () => {
  it('7aa7ca41 AC-UI54 f67d20a8 coincident nodes: higher zIndex wins over a later draw order', () => {
    const pts = [pt('low', 10, 10, { zIndex: 0, order: 9 }), pt('high', 10, 10, { zIndex: 2, order: 1 })];
    expect(hitTest(pts, 10, 10)).toBe('high');
    expect(hitTest([...pts].reverse(), 10, 10)).toBe('high');
  });

  it('7aa7ca41 AC-UI54 f67d20a8 equal zIndex: the later-drawn node (higher order) wins, whatever the array order', () => {
    const pts = [pt('first', 10, 10, { order: 1 }), pt('last', 10, 10, { order: 7 }), pt('mid', 10, 10, { order: 3 })];
    expect(hitTest(pts, 10, 10)).toBe('last');
    expect(hitTest([...pts].reverse(), 10, 10)).toBe('last');
  });

  it('7aa7ca41 AC-UI54 f67d20a8 a meta-node outranks a regular node on a tie, even one drawn later, but never overrides a higher zIndex', () => {
    const meta = pt('meta', 10, 10, { meta: true, order: 1 });
    const later = pt('regular', 10, 10, { order: 99 });
    expect(hitTest([later, meta], 10, 10)).toBe('meta');
    expect(hitTest([meta, later], 10, 10)).toBe('meta');
    const above = pt('above', 10, 10, { zIndex: 1, order: 0 });
    expect(hitTest([meta, above], 10, 10)).toBe('above');
  });

  it('7aa7ca41 AC-UI54 f67d20a8 with everything else equal the smaller id wins (the order is a full tie only for duplicated draw orders)', () => {
    const pts = [pt('n9', 10, 10, { order: 4 }), pt('n10', 10, 10, { order: 4 }), pt('n2', 10, 10, { order: 4 })];
    expect(hitTest(pts, 10, 10)).toBe('n10'); // string order: 'n10' < 'n2' < 'n9'
    expect(hitTest([...pts].reverse(), 10, 10)).toBe('n10');
  });

  it('7aa7ca41 AC-UI54 f67d20a8 equal distance / radius at different places still ties: the score decides first, then zIndex', () => {
    // pointer midway between two equal nodes: identical score, so the tie-break picks the higher order
    const pts = [pt('left', 0, 0, { order: 1 }), pt('right', 8, 0, { order: 2 })];
    expect(hitTest(pts, 4, 0)).toBe('right');
    // a clearly closer node beats a higher-zIndex one: zIndex only breaks ties
    const close = [pt('close', 0, 0, { zIndex: 0 }), pt('far', 5, 0, { zIndex: 5 })];
    expect(hitTest(close, 0.5, 0)).toBe('close');
  });
});

describe('buildHitIndex: grid equals brute force', () => {
  const W = 400;
  const H = 300;

  it('7aa7ca41 AC-UI54 f67d20a8 answers null outside its bounds and for an empty node set', () => {
    const idx = buildHitIndex([pt('a', 10, 10)], { width: W, height: H });
    expect(idx.query(-1, 10)).toBeNull();
    expect(idx.query(10, H + 1)).toBeNull();
    expect(idx.query(Number.NaN, 10)).toBeNull();
    expect(buildHitIndex([], { width: W, height: H }).query(5, 5)).toBeNull();
  });

  it('7aa7ca41 AC-UI54 f67d20a8 drops points whose hit disc misses the bounds, keeps one straddling the edge', () => {
    const idx = buildHitIndex([pt('out', W + 7, 10), pt('edge', W + 5, 10), pt('in', 50, 50)], { width: W, height: H });
    expect(idx.size).toBe(2);
    expect(idx.query(W, 10)).toBe('edge');
  });

  it('7aa7ca41 AC-UI54 f67d20a8 a large disc spanning several grid cells is found from every cell it covers', () => {
    const idx = buildHitIndex([pt('big', 100, 100, { drawnRadius: 45 })], { width: W, height: H, cell: 16 });
    for (const [x, y] of [[100, 100], [60, 100], [140, 100], [100, 60], [100, 140], [75, 75], [125, 125]] as const) expect(idx.query(x, y)).toBe('big');
    expect(idx.query(100, 150)).toBeNull();
  });

  it('7aa7ca41 AC-UI54 f67d20a8 property: on 400 seeded random fixtures the grid returns exactly what the brute-force hitTest returns', () => {
    const rnd = mulberry32(5454);
    let hits = 0;
    let queries = 0;
    for (let f = 0; f < 400; f++) {
      const n = 1 + Math.floor(rnd() * 120);
      const snap = rnd() < 0.5; // integer positions force exact ties and coincident nodes
      const pts: HitPoint[] = [];
      for (let i = 0; i < n; i++) {
        const x = rnd() * W;
        const y = rnd() * H;
        pts.push({
          id: `n${Math.floor(rnd() * 1000)}-${i}`,
          x: snap ? Math.round(x / 10) * 10 : x - (rnd() < 0.1 ? 60 : 0),
          y: snap ? Math.round(y / 10) * 10 : y,
          drawnRadius: rnd() < 0.7 ? 2 + rnd() * 2 : rnd() * 40,
          zIndex: Math.floor(rnd() * 3),
          order: Math.floor(rnd() * 50),
          meta: rnd() < 0.15,
        });
      }
      const radius = rnd() < 0.8 ? MIN_HIT_RADIUS_PX : 1 + rnd() * 14;
      const cell = rnd() < 0.7 ? 16 : 4 + Math.floor(rnd() * 60);
      const idx = buildHitIndex(pts, { width: W, height: H, radius, cell });
      for (let q = 0; q < 150; q++) {
        const aimed = rnd() < 0.5 ? (pts[Math.floor(rnd() * pts.length)] as HitPoint) : null;
        const px = aimed !== null ? Math.min(W, Math.max(0, aimed.x + (rnd() - 0.5) * 12)) : rnd() * W;
        const py = aimed !== null ? Math.min(H, Math.max(0, aimed.y + (rnd() - 0.5) * 12)) : rnd() * H;
        const expected = hitTest(pts, px, py, radius);
        expect(idx.query(px, py)).toBe(expected);
        queries++;
        if (expected !== null) hits++;
      }
    }
    expect(queries).toBe(400 * 150);
    expect(hits).toBeGreaterThan(5000); // the fixtures actually exercise hits, not just misses
  });

  it('graph-ui-5 blind-review CAN-AC3 the winner is identical for every shuffle of the candidate list, and equals the brute-force result', () => {
    const rnd = mulberry32(8080);
    const shuffle = <T,>(a: readonly T[]): T[] => {
      const o = a.slice();
      for (let i = o.length - 1; i > 0; i--) {
        const j = Math.floor(rnd() * (i + 1));
        [o[i], o[j]] = [o[j] as T, o[i] as T];
      }
      return o;
    };
    let hits = 0;
    for (let f = 0; f < 150; f++) {
      const n = 2 + Math.floor(rnd() * 40);
      const pts: HitPoint[] = [];
      for (let i = 0; i < n; i++) {
        pts.push({
          id: `n${i}`,
          x: Math.round((rnd() * W) / 20) * 20,
          y: Math.round((rnd() * H) / 20) * 20,
          drawnRadius: rnd() < 0.5 ? 2 : 10 + Math.floor(rnd() * 3) * 5,
          zIndex: Math.floor(rnd() * 2),
          order: Math.floor(rnd() * 4),
          meta: rnd() < 0.3,
        });
      }
      for (let q = 0; q < 40; q++) {
        const aimed = pts[Math.floor(rnd() * pts.length)] as HitPoint;
        const px = Math.min(W, Math.max(0, aimed.x + Math.round((rnd() - 0.5) * 4) * 5));
        const py = Math.min(H, Math.max(0, aimed.y + Math.round((rnd() - 0.5) * 4) * 5));
        const expected = hitTest(pts, px, py);
        if (expected !== null) hits++;
        for (let k = 0; k < 6; k++) expect(hitTest(shuffle(pts), px, py)).toBe(expected);
        expect(hitTest(pts.slice().reverse(), px, py)).toBe(expected);
        expect(buildHitIndex(shuffle(pts), { width: W, height: H }).query(px, py)).toBe(expected);
      }
    }
    expect(hits).toBeGreaterThan(500);
  });

  it('graph-ui-5 blind-review CAN-AC3 scores a hair apart are ordered by score, not treated as a tie', () => {
    const near = pt('z', 0, 1, { drawnRadius: 10 });
    const far = pt('a', 0, 1 + 1e-12, { drawnRadius: 10 });
    expect(hitTest([far, near], 0, 0, 1)).toBe('z');
    expect(hitTest([near, far], 0, 0, 1)).toBe('z');
  });
});
