/**
 * Tier: unit (pure LOD ladder against the real store).
 * Failure mode guarded: wrong LOD thresholds (forced LOD 0 above 1,500 nodes, label LOD only when zoomed in), which would draw 5,000 edges or label the whole graph.
 * Fidelity gap: none; the thresholds' real frame cost is measured by the tier-P script.
 */
import { describe, expect, it } from 'vitest';
import { node } from '../test/builders';
import { createGraphStore } from '../state/store';
import { fakeApi } from '../test/builders';
import { LOD_OVERVIEW_NODE_COUNT } from './limits';
import { lodFor, selectLod } from './lod';

describe('lodFor', () => {
  it('7aa7ca41 AC-UI9 matches the LOD table at every zoom boundary (Z = 1 / ratio)', () => {
    // [ratio, expected]: Z < 0.5 -> 0; 0.5 <= Z < 1.5 -> 1; 1.5 <= Z < 4 -> 2; Z >= 4 -> 3
    const table: Array<[number, 0 | 1 | 2 | 3]> = [
      [100, 0],
      [2.0001, 0], // Z just under 0.5
      [2, 1], // Z = 0.5
      [1, 1],
      [0.67, 1], // Z = 1.4925 just under 1.5
      [0.66, 2], // Z = 1.5152 just over 1.5
      [0.5, 2],
      [0.26, 2], // Z = 3.85
      [0.25, 3], // Z = 4
      [0.01, 3],
    ];
    for (const [ratio, level] of table) expect(lodFor(ratio, 100), `ratio ${ratio}`).toBe(level);
  });

  it('7aa7ca41 AC-UI9 more than 1500 visible nodes is the overview level at any zoom; exactly 1500 is not', () => {
    expect(lodFor(0.1, LOD_OVERVIEW_NODE_COUNT + 1)).toBe(0);
    expect(lodFor(1, LOD_OVERVIEW_NODE_COUNT + 1)).toBe(0);
    expect(lodFor(0.1, LOD_OVERVIEW_NODE_COUNT)).toBe(3);
    expect(lodFor(1, LOD_OVERVIEW_NODE_COUNT)).toBe(1);
  });

  it('7aa7ca41 AC-UI9 a camera that is not laid out yet (zero, negative, NaN, Infinity ratio) reads as Cluster', () => {
    for (const ratio of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) expect(lodFor(ratio, 10)).toBe(1);
  });
});

describe('selectLod', () => {
  it('7aa7ca41 AC-UI9 derives the level from the store camera mirror and the visible node count', async () => {
    const { api } = fakeApi();
    const store = createGraphStore({ api });
    store.setState({ nodes: { a: { ...node('a'), seq: 1, owners: ['overview'], lastTouched: 1 } } });
    store.getState().setCamera({ x: 0.5, y: 0.5, ratio: 0.25, angle: 0 });
    expect(selectLod(store.getState())).toBe(3);
    store.getState().setCamera({ x: 0.5, y: 0.5, ratio: 4, angle: 0 });
    expect(selectLod(store.getState())).toBe(0);
  });
});
