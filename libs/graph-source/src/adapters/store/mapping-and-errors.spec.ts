/**
 * Failure mode guarded: record -> wire mapping that leaks a raw separator, an unbounded label / content, a half code
 * point at a truncation, a non-finite number; and error paths on overview / communityMembers / edgesBetween that
 * answer with the wrong code (or hang) instead of the contract's closed set.
 * Tier: S (pure functions plus the fixture-backed source).
 * Gap statement: P/H/X - none; mapping is pure, the error paths run on sqlite.
 * Cites: item 934c9ec2, AC-G15 (one model, bounded wire fields), AC-G70/G88 (encoded ids in mapped nodes/edges),
 *   AC-G79 (community errors), AC-G20 (bounded id lists).
 * Red run (seeded fault, reverted after the run; unfaulted tree exit 0): mapping.ts LABEL_MAX 120 -> 200:
 *   `npx nx test graph-source --args="--reporter=default mapping-and-errors.spec"` exit 1, "Tests  1 failed | 6 passed (7)":
 *     AssertionError: expected 200 to be 120
 *
 * Light risk map:
 *   AC-G15 -> label > 120 chars; content > 64 KiB or cut mid code point; importance outside 0..1; NaN weight.
 *   AC-G79 -> communityMembers on a non-community, an unknown id, or a store with no communities.
 *   AC-G20 -> > 200 ids per side not refused before any query.
 */
import { describe, expect, it } from 'vitest';
import { CONTENT_MAX_BYTES, LABEL_MAX, nodeContent, nodeLabel, toPropValue, toWireEdge, toWireNode, truncateText, validToOf } from './mapping';
import type { EdgeRecord, NodeRecord } from './store-types';
import { SqlRecorder, buildFixture, signal, sourceFor } from './fixture-store';

const rec = (over: Partial<NodeRecord> = {}): NodeRecord =>
  ({ id: 1, uid: 'u1', kind: 'doc', namespace: 'global', content: '', tags: [], isSuperseded: false, isStale: false, tCreated: '2026-01-01T00:00:00.000Z', ...over }) as unknown as NodeRecord;

describe('934c9ec2 AC-G15: mapping is bounded and lossless where it matters', () => {
  it('labels: name, else summary, else first non-empty content line, else uid; whitespace collapsed; <= 120 code points', () => {
    expect(nodeLabel(rec({ name: '  a\n b ' }))).toBe('a b');
    expect(nodeLabel(rec({ summary: 'sum' }))).toBe('sum');
    expect(nodeLabel(rec({ content: '\n\nfirst line\nsecond' }))).toBe('first line');
    expect(nodeLabel(rec())).toBe('u1');
    const long = nodeLabel(rec({ name: '😀'.repeat(300) }));
    expect(LABEL_MAX).toBe(120);
    expect(Array.from(long)).toHaveLength(120);
    expect(long.endsWith('…')).toBe(true);
    expect(truncateText('abc', 3)).toBe('abc');
  });

  it('content is cut at 64 KiB on a code point boundary and flagged; short content passes untouched', () => {
    expect(nodeContent(rec())).toEqual({});
    expect(nodeContent(rec({ content: 'hello' }))).toEqual({ content: 'hello' });
    const big = nodeContent(rec({ content: '😀'.repeat(CONTENT_MAX_BYTES) }));
    expect(big.contentTruncated).toBe(true);
    expect(Buffer.byteLength(big.content ?? '', 'utf8')).toBeLessThanOrEqual(CONTENT_MAX_BYTES);
    expect(big.content).not.toContain('�');
  });

  it('wire nodes/edges encode separators, clamp importance, drop non-finite numbers, and expire stale nodes', () => {
    const node = toWireNode(rec({ uid: 'a,b', kind: 'k|1', importance: 7, tags: ['t'], isStale: true, tExpires: '2026-02-01T00:00:00.000Z' }), { degree: 3, communityId: 'community:c0' });
    expect(node).toMatchObject({ id: 'a%2Cb', kind: 'k%7C1', importance: 1, degree: 3, communityId: 'community:c0', validTo: '2026-02-01T00:00:00.000Z' });
    expect(toWireNode(rec({ importance: -3 })).importance).toBe(0);
    expect(toWireNode(rec({ importance: Number.NaN })).importance).toBeUndefined();
    expect(validToOf({ tInvalid: '2026-03-01T00:00:00.000Z', tExpires: '2026-02-01T00:00:00.000Z', isStale: true })).toBe('2026-03-01T00:00:00.000Z');
    expect(validToOf({ isStale: false, tExpires: '2026-02-01T00:00:00.000Z' } as never)).toBeUndefined();
    const edge = toWireEdge({ id: 9, src: 1, dst: 2, rel: 'R&S', weight: Number.POSITIVE_INFINITY, tCreated: '2026-01-01T00:00:00.000Z', metadata: { a: 1, f: () => 1 } } as unknown as EdgeRecord, 'x|y', 'z');
    expect(edge).toMatchObject({ id: 'x%7Cy|R%26S|z', source: 'x%7Cy', target: 'z', rel: 'R%26S' });
    expect(edge.weight).toBeUndefined();
    expect(edge.props).toEqual({ a: 1 });
    expect(toPropValue({ a: { b: { c: { d: { e: 1 } } } } })).toEqual({ a: { b: { c: {} } } }); // depth-bounded
    expect(toPropValue(Number.NaN)).toBeUndefined();
  });
});

describe('934c9ec2 AC-G79 / AC-G20: error paths answer with the contract codes', () => {
  it('communityMembers: non-community id -> E_BAD_REQUEST, unknown id -> E_NOT_FOUND', async () => {
    const fx = await buildFixture({});
    const source = sourceFor(fx);
    try {
      await expect(source.communityMembers('n001', { limit: 5, signal: signal() })).rejects.toMatchObject({ code: 'E_BAD_REQUEST' });
      await expect(source.communityMembers('community:nope', { limit: 5, signal: signal() })).rejects.toMatchObject({ code: 'E_NOT_FOUND' });
    } finally {
      await source.close();
      fx.dispose();
    }
  });

  it('a store without communities: overview falls back to nodes (never empty), communityMembers is E_UNSUPPORTED', async () => {
    const fx = await buildFixture({ communities: false });
    const source = sourceFor(fx);
    try {
      const overview = await source.overview({ limit: 20, signal: signal() });
      expect(overview.nodes.length).toBe(20);
      expect(overview.nodes.every((n) => n.kind !== 'community')).toBe(true);
      await expect(source.communityMembers('community:c0', { limit: 5, signal: signal() })).rejects.toMatchObject({ code: 'E_UNSUPPORTED' });
    } finally {
      await source.close();
      fx.dispose();
    }
  });

  it('edgesBetween refuses more than 200 ids per side before issuing any query, and more than 64 rels', async () => {
    const fx = await buildFixture({});
    const recorder = new SqlRecorder();
    const source = sourceFor(fx, recorder);
    try {
      const ids = Array.from({ length: 201 }, (_, i) => `n${String(i).padStart(3, '0')}`);
      await expect((async () => source.edgesBetween({ fromIds: ids, toIds: ['n001'], signal: signal() }))()).rejects.toMatchObject({ code: 'E_BAD_REQUEST' });
      await expect((async () => source.edgesBetween({ fromIds: ['n001'], toIds: ids, signal: signal() }))()).rejects.toMatchObject({ code: 'E_BAD_REQUEST' });
      await expect((async () => source.edgesBetween({ fromIds: ['n001'], toIds: ['n002'], rels: Array.from({ length: 65 }, (_, i) => `R${i}`), signal: signal() }))()).rejects.toMatchObject({ code: 'E_BAD_REQUEST' });
      expect(recorder.statementCount).toBe(0);
    } finally {
      await source.close();
      fx.dispose();
    }
  });

  it('neighbourhood validates depth, direction and budgets as E_BAD_REQUEST, and an unknown seed as E_NOT_FOUND', async () => {
    const fx = await buildFixture({});
    const source = sourceFor(fx);
    try {
      const ok = { depth: 1 as const, direction: 'both' as const, maxNodes: 10, maxPerNode: 5, signal: signal() };
      await expect((async () => source.neighbourhood('n000', { ...ok, depth: 4 as never }))()).rejects.toMatchObject({ code: 'E_BAD_REQUEST' });
      await expect((async () => source.neighbourhood('n000', { ...ok, direction: 'sideways' as never }))()).rejects.toMatchObject({ code: 'E_BAD_REQUEST' });
      await expect((async () => source.neighbourhood('n000', { ...ok, maxNodes: 0 }))()).rejects.toMatchObject({ code: 'E_BAD_REQUEST' });
      await expect((async () => source.neighbourhood('n000', { ...ok, maxPerNode: 0 }))()).rejects.toMatchObject({ code: 'E_BAD_REQUEST' });
      await expect(source.neighbourhood('ghost', ok)).rejects.toMatchObject({ code: 'E_NOT_FOUND' });
    } finally {
      await source.close();
      fx.dispose();
    }
  });
});
