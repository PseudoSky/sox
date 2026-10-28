/**
 * Failure mode guarded: wire ids that depend on rowids (break across a rebuild), or that contain a comma / pipe /
 * ampersand (corrupt comma-joined list params and `|`-joined edge ids), or an encoding that is not injective or not
 * resolvable back to the stored uid.
 * Tier: S (real sqlite fixtures; `reverseInsertion` re-assigns every rowid, `hostileNames` stores `, | & %` in uids,
 *   kinds and rels).
 * Gap statement: P/H/X - none; the encoding is a pure function plus SQL equality on the decoded uid.
 * Cites: item 934c9ec2, AC-G70 (ids are node.uid, stable across rowid rebuilds), AC-G88 (no `,` `|` `&` on the wire,
 *   percent-encoding round-trips).
 * Red run (seeded fault, reverted after the run; unfaulted tree exit 0): wire-names.ts encodeWireName returns its input unencoded:
 *   `npx nx test graph-source --args="--reporter=default wire-ids.spec"` exit 1, "Tests  3 failed | 2 passed (5)":
 *     GraphSourceError: node not found: k%2C1
 *
 * Light risk map:
 *   AC-G70 -> an id derived from rowid; edge ids built from rowids; ordering by rowid leaking into a page's contents.
 *   AC-G88 -> an unencoded separator in id/kind/rel/edge id/communityId/stub fields; a lookup that does not decode.
 */
import { describe, expect, it } from 'vitest';
import type { GraphSource } from '../../contract/graph-source';
import type { GraphWindow } from '../../contract/wire';
import { buildFixture, signal, sourceFor } from './fixture-store';
import { decodeWireName, encodeWireName, isWireSafe, wireEdgeId } from './wire-names';

async function everything(source: GraphSource): Promise<{ nodes: string[]; edges: string[] }> {
  const nodes = (await source.listNodes({ limit: 500, signal: signal() })).nodes.map((n) => n.id).sort();
  const edges: string[] = [];
  for (let i = 0; i < nodes.length; i += 100) {
    const part = nodes.slice(i, i + 100);
    edges.push(...(await source.edgesBetween({ fromIds: part, toIds: nodes.slice(0, 200), signal: signal() })).edges.map((e) => e.id));
  }
  return { nodes, edges: [...new Set(edges)].sort() };
}

function allStrings(w: GraphWindow): string[] {
  return [
    ...w.nodes.flatMap((n) => [n.id, n.kind, ...(n.communityId ? [n.communityId] : [])]),
    ...w.edges.flatMap((e) => [e.id, e.source, e.target, e.rel]),
    ...w.stubs.flatMap((s) => [s.anchor, ...Object.keys(s.byRel)]),
  ];
}

describe('934c9ec2 AC-G70: ids are uids, independent of rowids', () => {
  it('a store built in reverse insertion order (every rowid different) yields identical node ids and edge ids', async () => {
    const a = await buildFixture({});
    const b = await buildFixture({ reverseInsertion: true });
    const sa = sourceFor(a);
    const sb = sourceFor(b);
    try {
      const rowA = await a.withWriter(async (w) => (await w.executeGet<{ rowid: number }>("SELECT rowid FROM node WHERE uid = 'n010'"))?.rowid);
      const rowB = await b.withWriter(async (w) => (await w.executeGet<{ rowid: number }>("SELECT rowid FROM node WHERE uid = 'n010'"))?.rowid);
      expect(rowA).not.toBe(rowB); // the premise: the rowids really differ
      const [ea, eb] = [await everything(sa), await everything(sb)];
      expect(eb.nodes).toEqual(ea.nodes);
      expect(eb.edges).toEqual(ea.edges);
      expect(eb.edges.length).toBe(528);
      const na = await sa.neighbourhood('n010', { depth: 2, direction: 'both', maxNodes: 60, maxPerNode: 6, signal: signal() });
      const nb = await sb.neighbourhood('n010', { depth: 2, direction: 'both', maxNodes: 60, maxPerNode: 6, signal: signal() });
      expect(nb.edges.map((e) => e.id).sort()).toEqual(na.edges.map((e) => e.id).sort());
    } finally {
      await sa.close();
      await sb.close();
      a.dispose();
      b.dispose();
    }
  });

  it('every emitted edge id is exactly three parts: enc(srcUid)|enc(rel)|enc(dstUid), and matches its source/rel/target', async () => {
    const fx = await buildFixture({});
    const source = sourceFor(fx);
    try {
      const win = await source.neighbourhood('n000', { depth: 1, direction: 'both', maxNodes: 100, maxPerNode: 100, signal: signal() });
      expect(win.edges.length).toBeGreaterThan(10);
      for (const e of win.edges) {
        expect(e.id.split('|')).toHaveLength(3);
        expect(e.id).toBe(`${e.source}|${e.rel}|${e.target}`);
      }
    } finally {
      await source.close();
      fx.dispose();
    }
  });
});

describe('934c9ec2 AC-G88: no separator on the wire, and the encoding round-trips', () => {
  it('a store whose uids, kinds and rels contain `, | & %` emits no raw , | & in any id, kind, rel, edge id, communityId or stub key', async () => {
    const fx = await buildFixture({ hostileNames: true });
    const source = sourceFor(fx);
    try {
      const strings: string[] = [];
      strings.push(...allStrings(await source.neighbourhood('n000', { depth: 2, direction: 'both', maxNodes: 80, maxPerNode: 8, signal: signal() })));
      strings.push(...allStrings(await source.neighbourhood('k%2C1', { depth: 3, direction: 'both', maxNodes: 80, maxPerNode: 8, signal: signal() })));
      const overview = await source.overview({ limit: 50, signal: signal() });
      strings.push(...allStrings(overview));
      const community = await source.communityMembers('community:c0', { limit: 50, signal: signal() });
      strings.push(...allStrings(community));
      const listed = await source.listNodes({ limit: 500, signal: signal() });
      strings.push(...listed.nodes.flatMap((n) => [n.id, n.kind, ...(n.communityId ? [n.communityId] : [])]));
      const schema = await source.schema(signal());
      strings.push(...Object.keys(schema.kinds), ...Object.keys(schema.rels));
      expect(strings.length).toBeGreaterThan(100);
      const edgeIds = strings.filter((s) => s.includes('|'));
      const parts = (id: string): string[] => (id.startsWith('agg|') ? id.split('|').slice(1) : id.split('|')); // aggregated community edges: agg|src|rel|dst
      expect(edgeIds.every((id) => parts(id).length === 3 && parts(id).every(isWireSafe))).toBe(true); // `|` only as the edge-id joiner
      expect(strings.filter((s) => !s.includes('|') && !isWireSafe(s))).toEqual([]);
      expect(strings).toContain('k%2C1');
      expect(strings).toContain('ticket%2Ctype');
      expect(strings).toContain('k%7C2');
      expect(strings).toContain('k%254');
    } finally {
      await source.close();
      fx.dispose();
    }
  });

  it('the encoded id resolves back to the stored node: node(), listNodes({kind}), edgesBetween, neighbourhood rel filter', async () => {
    const fx = await buildFixture({ hostileNames: true });
    const source = sourceFor(fx);
    try {
      const detail = await source.node('k%2C1', signal());
      expect(detail.node.id).toBe('k%2C1');
      expect(detail.node.kind).toBe('ticket%2Ctype');
      expect((await source.node('k%254', signal())).node.id).toBe('k%254');
      expect((await source.node('k,1', signal())).node.id).toBe('k%2C1'); // a raw spelling is tolerated on input; output is always canonical
      const kind = await source.listNodes({ kind: 'ticket%2Ctype', limit: 10, signal: signal() });
      expect(kind.nodes.map((n) => n.id).sort()).toEqual(['k%2C1', 'k%7C2']);
      expect(kind.total).toBe(2);
      const edges = await source.edgesBetween({ fromIds: ['k%2C1'], toIds: ['k%7C2'], rels: ['DEPENDS%2CON'], signal: signal() });
      expect(edges.edges.map((e) => e.id)).toEqual(['k%2C1|DEPENDS%2CON|k%7C2']);
      const win = await source.neighbourhood('k%2C1', { depth: 1, direction: 'out', maxNodes: 10, maxPerNode: 10, rels: ['DEPENDS%2CON'], signal: signal() });
      expect(win.nodes.map((n) => n.id).sort()).toEqual(['k%2C1', 'k%7C2']);
    } finally {
      await source.close();
      fx.dispose();
    }
  });

  it('encode/decode is injective and inverse over a hostile alphabet, and wireEdgeId splits back into its parts', () => {
    const alphabet = ['a', ',', '|', '&', '%', '2', 'C', '5', '7', ' ', 'é', '😀'];
    const seen = new Map<string, string>();
    let checked = 0;
    const walk = (prefix: string, depth: number): void => {
      const enc = encodeWireName(prefix);
      expect(isWireSafe(enc)).toBe(true);
      expect(decodeWireName(enc)).toBe(prefix);
      const prior = seen.get(enc);
      expect(prior === undefined || prior === prefix).toBe(true); // injective
      seen.set(enc, prefix);
      checked += 1;
      if (depth === 0) return;
      for (const ch of alphabet) walk(prefix + ch, depth - 1);
    };
    walk('', 3);
    expect(checked).toBe(1 + 12 + 144 + 1728);
    for (const [s, r, d] of [['a,b', 'R|S', 'c&d'], ['%2C', 'x', '%'], ['', 'r', '']] as const) {
      const id = wireEdgeId(s, r, d);
      const parts = id.split('|');
      expect(parts).toHaveLength(3);
      expect(parts.map(decodeWireName)).toEqual([s, r, d]);
    }
  });
});
