/**
 * Tier: unit (pure function). Failure mode guarded: more labels than the level budget / the 150 ceiling, including the
 * one label a renderer forces on its hovered node (L14: sigma shows `isHovered` labels whatever the reducer said).
 * Fidelity gap: none for the reducer itself; whether a renderer really adds one hover label is a property of sigma
 * (`labelVisibility: isHovered ? 'visible' : ...` in adapter/sigma.ts, asserted in adapter/sigma-mounted.spec.ts).
 *
 * Seeded fault (red evidence, AC-G43/AC-UI6): `if (out.size >= budget * 100) break;` in labelReducer lifts the cap. The
 * budget, 150-ceiling, forced-id and viewport specs fail. Ignoring `reserve` fails the reserved-slot specs.
 */
import { describe, expect, it } from 'vitest';
import { seeded } from '../test/builders';
import { LABEL_BUDGET_L0, LABEL_BUDGET_L1, LABEL_BUDGET_L2, LABEL_BUDGET_L3, LABEL_BUDGET_MAX } from './limits';
import { labelBudget, labelReducer, type LabelCandidate } from './labels';
import type { LodLevel } from './lod';

const LEVELS: LodLevel[] = [0, 1, 2, 3];
const BUDGET: Record<LodLevel, number> = { 0: LABEL_BUDGET_L0, 1: LABEL_BUDGET_L1, 2: LABEL_BUDGET_L2, 3: LABEL_BUDGET_L3 };

function population(n: number, seed = 7): LabelCandidate[] {
  const rnd = seeded(seed);
  return Array.from({ length: n }, (_v, i) => ({ id: `n${String(i).padStart(5, '0')}`, degree: Math.floor(rnd() * 100), importance: rnd() }));
}

const ctx = (lod: LodLevel, over: Partial<Parameters<typeof labelReducer>[1]> = {}): Parameters<typeof labelReducer>[1] => ({
  lod,
  selectedId: null,
  hoveredId: null,
  focusedId: null,
  ...over,
});

describe('labelReducer', () => {
  it('7aa7ca41 AC-G43 the budgets are the spec numbers 12 / 40 / 80 / 150 and the global ceiling is 150', () => {
    expect(LEVELS.map(labelBudget)).toEqual([12, 40, 80, 150]);
    expect(LABEL_BUDGET_MAX).toBe(150);
  });

  it('7aa7ca41 AC-UI6 never yields more labels than the level budget, and never more than 150, at 10 to 20,000 nodes', () => {
    for (const size of [10, 100, 1000, 5000, 20000]) {
      const nodes = population(size);
      for (const lod of LEVELS) {
        const out = labelReducer(nodes, ctx(lod));
        expect(out.size, `lod ${lod}, ${size} nodes`).toBeLessThanOrEqual(BUDGET[lod]);
        expect(out.size).toBeLessThanOrEqual(150);
        expect(out.size).toBe(Math.min(BUDGET[lod], size));
      }
    }
  });

  it('7aa7ca41 AC-G43 the labelled nodes are the top-N by degree (ties: importance, then id)', () => {
    const nodes: LabelCandidate[] = [
      { id: 'a', degree: 5 },
      { id: 'b', degree: 9 },
      { id: 'c', degree: 9, importance: 0.9 },
      { id: 'd', degree: 9, importance: 0.1 },
      { id: 'e', degree: 1 },
    ];
    // budget at L0 is 12, so all five; shrink the population view by checking order through a tiny custom pick:
    const many = [...nodes, ...population(100).map((n) => ({ ...n, id: `z${n.id}`, degree: 0 }))];
    const out = labelReducer(many, ctx(0));
    expect([...out].slice(0, 5)).toEqual(['c', 'd', 'b', 'a', 'e']);
  });

  it('7aa7ca41 AC-UI6 selected, hovered and focused nodes are always labelled even when they rank last, and count toward the budget', () => {
    const nodes = population(500);
    const last = [...nodes].sort((a, b) => (a.degree ?? 0) - (b.degree ?? 0) || (a.id < b.id ? 1 : -1)).slice(0, 3).map((n) => n.id);
    const [sel, hov, foc] = last as [string, string, string];
    for (const lod of LEVELS) {
      const out = labelReducer(nodes, ctx(lod, { selectedId: sel, hoveredId: hov, focusedId: foc }));
      expect(out.has(sel) && out.has(hov) && out.has(foc), `lod ${lod}`).toBe(true);
      expect(out.size).toBeLessThanOrEqual(BUDGET[lod]);
    }
  });

  it('7aa7ca41 AC-G43 only nodes inside the viewport are labelled when a viewport filter is given, forced ids excepted', () => {
    const nodes = population(300);
    const inside = new Set(nodes.slice(0, 200).map((n) => n.id));
    const outsideForced = nodes[250]?.id as string;
    const out = labelReducer(nodes, ctx(3, { selectedId: outsideForced, inViewport: (id) => inside.has(id) }));
    expect(out.has(outsideForced)).toBe(true);
    for (const id of out) if (id !== outsideForced) expect(inside.has(id)).toBe(true);
    expect(out.size).toBe(150);
  });

  it('7aa7ca41 AC-G43 search matches and the selection\'s neighbours outrank plain degree', () => {
    const nodes = population(400);
    const match = nodes[399]?.id as string;
    const neigh = nodes[398]?.id as string;
    const out = labelReducer(nodes, ctx(0, { matchIds: new Set([match]), neighborIds: new Set([neigh]) }));
    expect(out.has(match) && out.has(neigh)).toBe(true);
  });

  it('7aa7ca41 AC-G43 is deterministic: the same input in any order selects the same ids', () => {
    const nodes = population(300);
    const a = labelReducer(nodes, ctx(2));
    const b = labelReducer([...nodes].reverse(), ctx(2));
    expect([...a].sort()).toEqual([...b].sort());
  });

  it('7aa7ca41 AC-G43 reserve keeps slots free for renderer-forced labels: chosen + reserve never exceeds the level budget', () => {
    const nodes = population(400);
    for (const lod of LEVELS) {
      const out = labelReducer(nodes, ctx(lod, { reserve: 1, selectedId: nodes[0]!.id, focusedId: nodes[1]!.id }));
      expect(out.size).toBe(BUDGET[lod] - 1);
      expect(out.size + 1).toBeLessThanOrEqual(Math.min(BUDGET[lod], LABEL_BUDGET_MAX));
      expect(out.has(nodes[0]!.id) && out.has(nodes[1]!.id)).toBe(true);
    }
  });

  it('7aa7ca41 AC-G43 without a reserve the budget is used in full (renderers that force nothing)', () => {
    expect(labelReducer(population(400), ctx(0)).size).toBe(LABEL_BUDGET_L0);
  });
});
