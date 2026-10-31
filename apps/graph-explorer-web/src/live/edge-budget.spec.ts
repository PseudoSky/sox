/**
 * Seeded fault (red, then green): m7 with `EDGE_HEAD_MARGIN_BYTES = 0` the worst case equals the 16 KiB budget exactly
 * and the strict-under assertion fails.
 */
import { describe, expect, it } from 'vitest';
import { createApiClient } from '../api/client';
import { createGraphApi } from '../api/graph-api';
import { MAX_IDS_PER_EDGE_QUERY, EDGE_QUERY_BYTE_BUDGET } from '../state/limits';
import { createGraphStore } from '../state/store';
import { BASE, fakeFetch, jsonResponse } from '../test/fakes';
import { node, win } from '../test/builders';
import {
  EDGE_COMMA_ENCODING_BYTES,
  EDGE_HEAD_MARGIN_BYTES,
  EDGE_QUERY_RESERVED_BYTES,
  EDGE_RELS_BYTE_BUDGET,
  EDGE_REQUEST_FIXED_BYTES,
  EDGE_SIDE_BYTE_BUDGET,
  planEdgeQueries,
  revealNewEdges,
  worstCaseEdgeHeadBytes,
} from './edge-budget';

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
      // The budget counts a comma as 1 byte; the worst-case encoding (`%2C`) is what the head sees.
      expect(encoded(f) + encoded(t) + EDGE_QUERY_RESERVED_BYTES).toBeLessThan(EDGE_QUERY_BYTE_BUDGET);
    }
    // Every (from, to) pair is covered exactly once.
    const seen = new Set<string>();
    for (const [f, t] of plan) for (const a of f) for (const b of t) seen.add(`${a}|${b}`);
    expect(seen.size).toBe(200 * 200);
  });

  it('080bc7ba AC-G90 the computed worst case (both sides at budget, every comma as %2C, full rels allowance) is strictly under the head budget with the margin to spare', () => {
    const worst = 2 * (EDGE_SIDE_BYTE_BUDGET + EDGE_COMMA_ENCODING_BYTES) + EDGE_REQUEST_FIXED_BYTES + EDGE_RELS_BYTE_BUDGET;
    expect(worstCaseEdgeHeadBytes()).toBe(worst);
    expect(EDGE_QUERY_RESERVED_BYTES).toBe(EDGE_REQUEST_FIXED_BYTES + EDGE_RELS_BYTE_BUDGET);
    expect(worst).toBeLessThan(EDGE_QUERY_BYTE_BUDGET);
    expect(worst + EDGE_HEAD_MARGIN_BYTES).toBeLessThanOrEqual(EDGE_QUERY_BYTE_BUDGET);
  });

  it('graph-ui-5 blind-review LIVE-AC1 the side budget equals the current derivation (margin reserved, comma expansion subtracted) and the worst-case head is strictly under 16384 bytes', () => {
    const derived =
      Math.floor((EDGE_QUERY_BYTE_BUDGET - EDGE_QUERY_RESERVED_BYTES - EDGE_HEAD_MARGIN_BYTES) / 2) - EDGE_COMMA_ENCODING_BYTES;
    expect(EDGE_QUERY_BYTE_BUDGET).toBe(16384);
    expect(EDGE_SIDE_BYTE_BUDGET).toBe(derived);
    expect(EDGE_SIDE_BYTE_BUDGET).toBe(6642);
    expect(worstCaseEdgeHeadBytes()).toBe(2 * (derived + EDGE_COMMA_ENCODING_BYTES) + EDGE_REQUEST_FIXED_BYTES + EDGE_RELS_BYTE_BUDGET);
    expect(worstCaseEdgeHeadBytes()).toBe(16128);
    expect(worstCaseEdgeHeadBytes()).toBeLessThan(16384);
    expect(worstCaseEdgeHeadBytes() + EDGE_HEAD_MARGIN_BYTES).toBeLessThanOrEqual(EDGE_QUERY_BYTE_BUDGET);
  });

  it('graph-ui-5 blind-review LIVE-AC2 the current derivation still plans every (from, to) pair exactly once within the side budget', () => {
    const from = longIds('f', 200);
    const to = longIds('t', 200);
    const plan = planEdgeQueries(from, to);
    for (const [f, t] of plan) {
      expect(encoded(f)).toBeLessThanOrEqual(EDGE_SIDE_BYTE_BUDGET + EDGE_COMMA_ENCODING_BYTES);
      expect(encoded(t)).toBeLessThanOrEqual(EDGE_SIDE_BYTE_BUDGET + EDGE_COMMA_ENCODING_BYTES);
    }
    const pairs = new Set<string>();
    for (const [f, t] of plan) for (const a of f) for (const b of t) pairs.add(`${a}|${b}`);
    expect(pairs.size).toBe(from.length * to.length);
  });

  const families: Array<[string, (i: number) => string]> = [
    // 200 ids of 32 characters fill a side with the most separators: the tightest comma-expansion case.
    ['32-character ids (most commas per byte of budget)', (i) => `n${String(i).padStart(5, '0')}`.padEnd(32, 'x')],
    ['percent-expanding ids (% and space become 3 bytes)', (i) => `a%b c%${i}`.padEnd(24, '%')],
    ['multi-byte ids (each character 6 to 12 encoded bytes)', (i) => `\u00e9\u4e2d\u{1f600}${i}`],
    ['reserved-character ids (/ ? # & = + @)', (i) => `p/q?r#s&t=u+v@${i}`],
  ];
  for (const [name, make] of families) {
    it(`080bc7ba AC-G90 measured worst case for ${name} stays strictly under the head budget, whole-set coverage kept`, () => {
      const from = Array.from({ length: 600 }, (_, i) => `f:${make(i)}`);
      const to = Array.from({ length: 600 }, (_, i) => `t:${make(i)}`);
      const plan = planEdgeQueries(from, to);
      expect(plan.length).toBeGreaterThan(1);
      let worst = 0;
      for (const [f, t] of plan) {
        worst = Math.max(worst, encoded(f) + encoded(t) + EDGE_QUERY_RESERVED_BYTES);
        expect(f.length).toBeLessThanOrEqual(MAX_IDS_PER_EDGE_QUERY);
        expect(t.length).toBeLessThanOrEqual(MAX_IDS_PER_EDGE_QUERY);
      }
      expect(worst).toBeLessThan(EDGE_QUERY_BYTE_BUDGET);
      expect(worst).toBeLessThanOrEqual(worstCaseEdgeHeadBytes());
      expect(new Set(plan.flatMap(([f]) => f)).size).toBe(600);
      expect(new Set(plan.flatMap(([, t]) => t)).size).toBe(600);
    });
  }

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
  it('080bc7ba AC-G90 the real request head (path, query, full rels allowance) of every planned pair is strictly under the budget', async () => {
    const f = fakeFetch(() => jsonResponse({ edges: [], truncated: false }));
    const api = createGraphApi(createApiClient({ baseUrl: BASE, fetch: f.fetch }));
    const rels = Array.from({ length: 36 }, (_, i) => `REL_${String(i).padStart(2, '0')}`.padEnd(24, 'R'));
    const relsEncoded = encoded(rels);
    expect(relsEncoded).toBeLessThanOrEqual(EDGE_RELS_BYTE_BUDGET);
    const from = longIds('f', 200).map((id) => `${id.slice(0, 30)}%\u00e9`);
    const to = longIds('t', 200).map((id) => `${id.slice(0, 30)}%\u00e9`);
    for (const [a, b] of planEdgeQueries(from, to)) await api.getEdgesBetween('s', a, b, rels);
    expect(f.calls.length).toBeGreaterThan(1);
    for (const r of f.calls) {
      const u = new URL(r.url);
      expect((u.pathname + u.search).length).toBeLessThan(EDGE_QUERY_BYTE_BUDGET);
      expect((u.pathname + u.search).length).toBeLessThanOrEqual(worstCaseEdgeHeadBytes(relsEncoded));
    }
  });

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
