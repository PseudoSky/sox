import { describe, expect, it } from 'vitest';
import { createApiClient } from '../api/client';
import { createGraphApi } from '../api/graph-api';
import { MAX_IDS_PER_EDGE_QUERY, EDGE_QUERY_BYTE_BUDGET } from '../state/limits';
import { createGraphStore } from '../state/store';
import { BASE, fakeFetch, jsonResponse } from '../test/fakes';
import { node, win } from '../test/builders';
import { EDGE_QUERY_RESERVED_BYTES, EDGE_SIDE_BYTE_BUDGET, planEdgeQueries, revealNewEdges } from './edge-budget';

/** 40-character ids, as the largest realistic graph-store ids. */
const longIds = (prefix: string, n: number): string[] =>
  Array.from({ length: n }, (_, i) => `${prefix}${String(i).padStart(4, '0')}`.padEnd(40, 'x'));

const encoded = (ids: readonly string[]): number => encodeURIComponent(ids.join(',')).length;

describe('planEdgeQueries', () => {
  it('080bc7ba AC-G90 200 x 40-character ids per side split into chunks whose encoded query stays within the byte budget', () => {
    const from = longIds('f', 200);
    const to = longIds('t', 200);
    expect(encoded(from)).toBeGreaterThan(EDGE_QUERY_BYTE_BUDGET / 2); // the count cap alone would let this through
    const plan = planEdgeQueries(from, to);
    expect(plan.length).toBeGreaterThan(1);
    for (const [f, t] of plan) {
      expect(f.length).toBeLessThanOrEqual(MAX_IDS_PER_EDGE_QUERY);
      expect(t.length).toBeLessThanOrEqual(MAX_IDS_PER_EDGE_QUERY);
      expect(encoded(f) + encoded(t)).toBeLessThanOrEqual(EDGE_QUERY_BYTE_BUDGET);
      // The budget counts a comma as 1 byte; the worst-case encoding (`%2C`) is what the head sees.
      expect(encoded(f) + encoded(t) + EDGE_QUERY_RESERVED_BYTES).toBeLessThanOrEqual(EDGE_QUERY_BYTE_BUDGET);
    }
    // Every (from, to) pair is covered exactly once.
    const seen = new Set<string>();
    for (const [f, t] of plan) for (const a of f) for (const b of t) seen.add(`${a}|${b}`);
    expect(seen.size).toBe(200 * 200);
  });

  it('080bc7ba AC-G90 the per-side budget leaves room for both sides plus the fixed parts of the request line', () => {
    expect(2 * EDGE_SIDE_BYTE_BUDGET).toBeLessThan(EDGE_QUERY_BYTE_BUDGET - EDGE_QUERY_RESERVED_BYTES);
  });

  it('080bc7ba AC-G90 short ids are still capped at 200 per side and ids are never dropped', () => {
    const from = Array.from({ length: 450 }, (_, i) => `a${i}`);
    const plan = planEdgeQueries(from, ['z']);
    expect(plan.every(([f]) => f.length <= MAX_IDS_PER_EDGE_QUERY)).toBe(true);
    expect(plan.flatMap(([f]) => f).sort()).toEqual([...from].sort());
  });

  it('080bc7ba AC-G90 ids present on both sides are queried from the from side only; empty sides plan nothing', () => {
    expect(planEdgeQueries(['a', 'b'], ['b', 'c'])).toEqual([[['a', 'b'], ['c']]]);
    expect(planEdgeQueries([], ['a'])).toEqual([]);
    expect(planEdgeQueries(['a'], ['a'])).toEqual([]);
  });
});

describe('revealNewEdges', () => {
  it('080bc7ba AC-G90 every real request head stays within the budget (real api client over a fake fetch)', async () => {
    const f = fakeFetch(() => jsonResponse({ edges: [], truncated: false }));
    const api = createGraphApi(createApiClient({ baseUrl: BASE, fetch: f.fetch }));
    // Unlimited store budget: only revealNewEdges enforces the bytes.
    const store = createGraphStore({ api });
    const from = longIds('f', 200);
    const to = longIds('t', 200);
    store.setState({ activeSourceId: 's' });
    store.getState().mergeWindow(win([...from, ...to].map((id) => node(id))), { key: 'overview', kind: 'overview', params: {} }, 1);
    await revealNewEdges(store, from, to);
    const edgeCalls = f.calls.filter((r) => r.url.includes('edges-between'));
    expect(edgeCalls.length).toBeGreaterThan(1);
    for (const r of edgeCalls) {
      const url = new URL(r.url);
      const head = r.url.slice(r.url.indexOf('/', 'http://'.length));
      expect(head.length).toBeLessThanOrEqual(EDGE_QUERY_BYTE_BUDGET);
      expect(url.searchParams.get('fromIds')?.split(',').length).toBeLessThanOrEqual(MAX_IDS_PER_EDGE_QUERY);
      expect(url.searchParams.get('toIds')?.split(',').length).toBeLessThanOrEqual(MAX_IDS_PER_EDGE_QUERY);
    }
  });

  it('080bc7ba AC-G90 control: the same reveal through the store with no byte budget exceeds the request-head budget', async () => {
    const f = fakeFetch(() => jsonResponse({ edges: [], truncated: false }));
    const api = createGraphApi(createApiClient({ baseUrl: BASE, fetch: f.fetch }));
    const store = createGraphStore({ api });
    const from = longIds('f', 200);
    const to = longIds('t', 200);
    store.setState({ activeSourceId: 's' });
    store.getState().mergeWindow(win([...from, ...to].map((id) => node(id))), { key: 'overview', kind: 'overview', params: {} }, 1);
    await store.getState().revealEdgesBetween(from, to);
    const heads = f.calls.map((r) => r.url.slice(r.url.indexOf('/', 'http://'.length)).length);
    expect(Math.max(...heads)).toBeGreaterThan(EDGE_QUERY_BYTE_BUDGET);
  });
});
