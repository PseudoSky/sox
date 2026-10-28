/**
 * The behavioural contract of API-CONTRACT.md section B as an ordered table of cases 1-14.
 *
 * Each case is an async function over a freshly built `ConformanceHarness` that rejects (node:assert) when the
 * source violates the contract. The table is the unit of reuse: `runGraphSourceConformance` registers one vitest
 * test per case, and the mutation specs run a single case against a deliberately broken source to prove it can fail.
 *
 * Model (see `ConformanceFixtureExpectations`): the node set N is what `listNodes` enumerates, the edge set E is what
 * `edgesBetween` reports among N. Ground truth for windows is derived from those two read operations of the source
 * under test, so every adapter is held to one self-consistent definition of its own graph.
 */
import assert from 'node:assert/strict';
import { ERROR_CODES, isGraphSourceError } from '../contract/errors';
import type { ConformanceHarness, GraphSource } from '../contract/graph-source';
import { HARD_MAX_NODES, HARD_MAX_PAGE, MAX_EXTERNAL_EDGES, MAX_IDS_PER_EDGE_QUERY } from '../contract/wire';
import type { GraphWindow, NodeId, WireEdge, WireNode } from '../contract/wire';

export interface ConformanceCase {
  /** The behavioural-contract case number in API-CONTRACT.md B. */
  number: number;
  title: string;
  run(h: ConformanceHarness): Promise<void>;
}

const MAX_PAGES = 2000;
const PROMPT_MS = 250;
const MUTATING = /^(write|put|delete|update|create|invalidate|set)/i;
/** Every member of the `GraphSource` interface (exhaustive: the `satisfies` + never-check below fail the build on drift). */
const GRAPH_SOURCE_MEMBERS = [
  'id',
  'flavor',
  'info',
  'schema',
  'overview',
  'node',
  'neighbourhood',
  'communityMembers',
  'edgesBetween',
  'listNodes',
  'search',
  'watermark',
  'close',
] as const satisfies readonly (keyof GraphSource)[];
const noMissingMember: [Exclude<keyof GraphSource, (typeof GRAPH_SOURCE_MEMBERS)[number]>] extends [never] ? true : never = true;
void noMissingMember;

const signal = (): AbortSignal => new AbortController().signal;
const withCursor = (cursor: string | undefined): { cursor?: string } => (cursor === undefined ? {} : { cursor });

// ---------- helpers ----------
async function rejection(p: Promise<unknown>, what: string): Promise<unknown> {
  let value: unknown;
  try {
    value = await p;
  } catch (e) {
    return e;
  }
  assert.fail(`${what}: expected a rejection but the call resolved (${typeof value})`);
}

async function promptly<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new assert.AssertionError({ message: `${what}: did not settle within ${ms} ms` })), ms);
  });
  try {
    return await Promise.race([p, deadline]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function assertContractError(e: unknown, what: string): void {
  assert.ok(isGraphSourceError(e), `${what}: rejected with ${e instanceof Error ? `${e.name}: ${e.message}` : String(e)}, which is not a GraphSourceError`);
  assert.ok(ERROR_CODES.includes(e.code), `${what}: code '${String(e.code)}' is not in the ErrorCode union`);
}

async function expectCode(p: Promise<unknown>, code: string, what: string): Promise<void> {
  const e = await rejection(p, what);
  assertContractError(e, what);
  assert.equal((e as { code: string }).code, code, `${what}: wrong code`);
}

async function pages<P extends { next?: string }>(fetchPage: (cursor: string | undefined) => Promise<P>, what: string): Promise<P[]> {
  const out: P[] = [];
  let cursor: string | undefined;
  for (let i = 0; i < MAX_PAGES; i += 1) {
    const p = await fetchPage(cursor);
    out.push(p);
    if (p.next === undefined) return out;
    cursor = p.next;
  }
  return assert.fail(`${what}: pagination did not terminate after ${MAX_PAGES} pages`);
}

async function allNodes(s: GraphSource, limit = 100): Promise<WireNode[]> {
  const ps = await pages((cursor) => s.listNodes({ limit, ...withCursor(cursor), signal: signal() }), 'listNodes');
  return ps.flatMap((p) => p.nodes);
}

const chunk = <T>(xs: readonly T[], n: number): T[][] => {
  const out: T[][] = [];
  for (let i = 0; i < xs.length; i += n) out.push(xs.slice(i, i + n));
  return out;
};

/** Every edge of E incident to `id`, found by asking edgesBetween against all of N in chunks. */
async function edgesOf(s: GraphSource, id: NodeId, allIds: readonly NodeId[]): Promise<WireEdge[]> {
  const byId = new Map<string, WireEdge>();
  for (const part of chunk(allIds, MAX_IDS_PER_EDGE_QUERY)) {
    const r = await s.edgesBetween({ fromIds: [id], toIds: part, signal: signal() });
    assert.equal(r.truncated, false, `edgesBetween([${id}], ...) truncated: the fixture node is denser than HARD_MAX_PAGE`);
    for (const e of r.edges) byId.set(e.id, e);
  }
  return [...byId.values()];
}

function neighboursOf(edges: readonly WireEdge[], id: NodeId, direction: 'in' | 'out' | 'both'): Set<NodeId> {
  const out = new Set<NodeId>();
  for (const e of edges) {
    if (e.source === e.target) continue;
    if ((direction === 'out' || direction === 'both') && e.source === id) out.add(e.target);
    if ((direction === 'in' || direction === 'both') && e.target === id) out.add(e.source);
  }
  return out;
}

function assertInduced(w: GraphWindow, what: string): void {
  const ids = new Set(w.nodes.map((n) => n.id));
  assert.equal(ids.size, w.nodes.length, `${what}: duplicate node ids in one window`);
  for (const e of w.edges) {
    assert.ok(ids.has(e.source) && ids.has(e.target), `${what}: edge ${e.id} (${e.source} -> ${e.target}) has an endpoint outside the window's nodes`);
  }
}

async function communityMetas(s: GraphSource): Promise<WireNode[]> {
  const ps = await pages((cursor) => s.overview({ limit: HARD_MAX_PAGE, ...withCursor(cursor), signal: signal() }), 'overview');
  return ps.flatMap((p) => p.nodes).filter((n) => n.meta !== undefined);
}

async function membersOf(s: GraphSource, communityId: NodeId, limit = HARD_MAX_PAGE): Promise<WireNode[]> {
  const ps = await pages((cursor) => s.communityMembers(communityId, { limit, ...withCursor(cursor), signal: signal() }), `communityMembers(${communityId})`);
  return ps.flatMap((p) => p.nodes);
}

// ---------- cases ----------
const case1: ConformanceCase = {
  number: 1,
  title: 'neighbourhood never returns more than min(maxNodes, HARD_MAX_NODES) nodes and always includes the seed',
  async run({ source, fixture }) {
    for (const seed of [fixture.knownHubId, fixture.knownNodeId]) {
      for (const depth of [1, 2, 3] as const) {
        for (const maxNodes of [1, 2, 5, 17, 400, 5000]) {
          for (const maxPerNode of [3, 1000]) {
            const w = await source.neighbourhood(seed, { depth, direction: 'both', maxNodes, maxPerNode, signal: signal() });
            const cap = Math.min(maxNodes, HARD_MAX_NODES);
            const what = `neighbourhood(${seed}, depth ${depth}, maxNodes ${maxNodes}, maxPerNode ${maxPerNode})`;
            assert.ok(w.nodes.length <= cap, `${what}: returned ${w.nodes.length} nodes, cap is ${cap}`);
            assert.ok(w.nodes.some((n) => n.id === seed), `${what}: the seed is missing`);
            if (maxNodes === 1) assert.deepEqual(w.nodes.map((n) => n.id), [seed], `${what}: maxNodes 1 must return exactly the seed`);
          }
        }
      }
    }
  },
};

const case2: ConformanceCase = {
  number: 2,
  title: 'every omitted neighbour is accounted for: per anchor, sum(stub.hiddenCount) equals the real number omitted',
  async run({ source, fixture }) {
    const ids = (await allNodes(source)).map((n) => n.id);
    const hubEdges = await edgesOf(source, fixture.knownHubId, ids);
    const configs = [
      { direction: 'both', maxNodes: 6, maxPerNode: 25 },
      { direction: 'both', maxNodes: 400, maxPerNode: 3 },
      { direction: 'out', maxNodes: 400, maxPerNode: 2 },
      { direction: 'in', maxNodes: 4, maxPerNode: 25 },
      { direction: 'both', maxNodes: 400, maxPerNode: 1000 },
    ] as const;
    let sawStub = false;
    for (const c of configs) {
      const what = `neighbourhood(hub, depth 1, ${c.direction}, maxNodes ${c.maxNodes}, maxPerNode ${c.maxPerNode})`;
      const w = await source.neighbourhood(fixture.knownHubId, { depth: 1, ...c, signal: signal() });
      const real = neighboursOf(hubEdges, fixture.knownHubId, c.direction);
      const returned = new Set(w.nodes.map((n) => n.id));
      const omitted = [...real].filter((n) => !returned.has(n)).length;
      const reported = w.stubs.filter((x) => x.anchor === fixture.knownHubId).reduce((n, x) => n + x.hiddenCount, 0);
      assert.equal(reported, omitted, `${what}: stubs report ${reported} hidden neighbours of the seed, ${omitted} were really omitted`);
      if (omitted > 0) sawStub = true;
      if (w.stubs.length > 0) assert.equal(w.truncated, true, `${what}: stubs were reported but truncated is false`);
      if (omitted > 0) assert.equal(w.truncated, true, `${what}: omitted neighbours but truncated is false`);
      for (const stub of w.stubs) {
        assert.ok(returned.has(stub.anchor), `${what}: stub anchor ${stub.anchor} is not a returned node`);
        assert.ok(stub.hiddenCount > 0, `${what}: a stub with hiddenCount ${stub.hiddenCount}`);
        const byRel = Object.values(stub.byRel);
        assert.ok(byRel.every((n) => n <= stub.hiddenCount), `${what}: byRel entry exceeds hiddenCount`);
        assert.ok(byRel.reduce((a, b) => a + b, 0) >= stub.hiddenCount, `${what}: byRel does not cover hiddenCount`);
      }
    }
    assert.ok(sawStub, 'the fixture hub is too small to exercise stubs (needs >= 8 neighbours)');
    // deeper windows: every reported stub must be exact for its own anchor and direction
    const deep = await source.neighbourhood(fixture.knownHubId, { depth: 2, direction: 'both', maxNodes: 40, maxPerNode: 4, signal: signal() });
    const deepIds = new Set(deep.nodes.map((n) => n.id));
    for (const stub of deep.stubs) {
      const edges = await edgesOf(source, stub.anchor, ids);
      const hidden = [...neighboursOf(edges, stub.anchor, stub.direction)].filter((n) => !deepIds.has(n)).length;
      assert.equal(stub.hiddenCount, hidden, `depth-2 stub on ${stub.anchor}: reports ${stub.hiddenCount}, really omitted ${hidden}`);
    }
  },
};

const case3: ConformanceCase = {
  number: 3,
  title: 'every returned edge has both endpoints in the returned nodes (neighbourhood, overview, communityMembers)',
  async run({ source, fixture }) {
    for (const depth of [1, 2, 3] as const) {
      for (const maxNodes of [3, 25, 400]) {
        assertInduced(await source.neighbourhood(fixture.knownHubId, { depth, direction: 'both', maxNodes, maxPerNode: 10, signal: signal() }), `neighbourhood depth ${depth} maxNodes ${maxNodes}`);
      }
    }
    const ov = await source.overview({ limit: HARD_MAX_PAGE, signal: signal() });
    assertInduced(ov, 'overview');
    assertInduced(await source.overview({ limit: 3, signal: signal() }), 'overview(limit 3)');
    if (fixture.hasCommunities) {
      for (const meta of ov.nodes.filter((n) => n.meta !== undefined)) {
        assertInduced(await source.communityMembers(meta.id, { limit: 7, signal: signal() }), `communityMembers(${meta.id}, limit 7)`);
      }
    }
  },
};

const case4: ConformanceCase = {
  number: 4,
  title: 'identical inputs on an unchanged source give byte-identical output',
  async run({ source, fixture }) {
    const calls: Array<[string, () => Promise<unknown>]> = [
      ['neighbourhood', () => source.neighbourhood(fixture.knownHubId, { depth: 2, direction: 'both', maxNodes: 30, maxPerNode: 5, signal: signal() })],
      ['overview', () => source.overview({ limit: 10, signal: signal() })],
      ['listNodes', () => source.listNodes({ limit: 25, signal: signal() })],
      ['search', () => source.search({ text: fixture.searchTerm, limit: 10, signal: signal() })],
      ['node', () => source.node(fixture.knownNodeId, signal())],
      ['edgesBetween', () => source.edgesBetween({ fromIds: [fixture.knownHubId], toIds: [fixture.knownNodeId, fixture.searchHitId], signal: signal() })],
    ];
    if (fixture.hasCommunities) {
      const meta = (await communityMetas(source))[0];
      assert.ok(meta, 'a community fixture must expose at least one meta-node');
      calls.push(['communityMembers', () => source.communityMembers(meta.id, { limit: 10, signal: signal() })]);
    }
    for (const [name, call] of calls) {
      const first = JSON.stringify(await call());
      for (let i = 0; i < 3; i += 1) assert.equal(JSON.stringify(await call()), first, `${name}: repeated call returned different bytes`);
    }
  },
};

const case5: ConformanceCase = {
  number: 5,
  title: 'cursor pagination over listNodes / overview / communityMembers visits every item exactly once',
  async run({ source, fixture }) {
    const every = await allNodes(source, HARD_MAX_PAGE);
    assert.equal(every.length, fixture.nodeCount, 'listNodes (one big page) does not enumerate nodeCount nodes');
    const expected = new Set(every.map((n) => n.id));
    assert.equal(expected.size, every.length, 'listNodes returned a duplicate id in a single page');
    for (const limit of [1, 7, 33, 64]) {
      const seen = (await allNodes(source, limit)).map((n) => n.id);
      assert.equal(seen.length, new Set(seen).size, `listNodes(limit ${limit}) repeated an item`);
      assert.deepEqual(new Set(seen), expected, `listNodes(limit ${limit}) missed or invented items`);
    }
    const schema = await source.schema(signal());
    for (const k of schema.kinds) {
      const ps = await pages((cursor) => source.listNodes({ kind: k.kind, limit: 11, ...withCursor(cursor), signal: signal() }), `listNodes(kind ${k.kind})`);
      const ids = ps.flatMap((p) => p.nodes.map((n) => n.id));
      assert.equal(ids.length, new Set(ids).size, `listNodes(kind ${k.kind}) repeated an item`);
      assert.equal(ids.length, k.count, `listNodes(kind ${k.kind}) visited ${ids.length} items, schema says ${k.count}`);
      assert.ok(ps.flatMap((p) => p.nodes).every((n) => n.kind === k.kind), `listNodes(kind ${k.kind}) returned another kind`);
    }
    if (fixture.hasCommunities) {
      const whole = await communityMetas(source);
      for (const limit of [1, 2, 4]) {
        const ps = await pages((cursor) => source.overview({ limit, ...withCursor(cursor), signal: signal() }), `overview(limit ${limit})`);
        const ids = ps.flatMap((p) => p.nodes.filter((n) => n.meta !== undefined).map((n) => n.id));
        assert.equal(ids.length, new Set(ids).size, `overview(limit ${limit}) repeated a meta-node`);
        assert.deepEqual(new Set(ids), new Set(whole.map((n) => n.id)), `overview(limit ${limit}) missed or invented meta-nodes`);
      }
      for (const meta of whole) {
        const count = meta.meta?.memberCount ?? -1;
        for (const limit of [1, 5, 13]) {
          const members = await membersOf(source, meta.id, limit);
          const ids = members.map((n) => n.id);
          assert.equal(ids.length, new Set(ids).size, `communityMembers(${meta.id}, limit ${limit}) repeated a member`);
          assert.equal(ids.length, count, `communityMembers(${meta.id}, limit ${limit}) visited ${ids.length}, memberCount is ${count}`);
          assert.ok(ids.every((id) => expected.has(id)), `communityMembers(${meta.id}) returned a node that listNodes does not enumerate`);
        }
      }
    } else {
      const ps = await pages((cursor) => source.overview({ limit: 7, ...withCursor(cursor), signal: signal() }), 'overview fallback');
      const ids = ps.flatMap((p) => p.nodes.map((n) => n.id));
      assert.equal(ids.length, new Set(ids).size, 'overview fallback repeated an item across pages');
    }
  },
};

const case6: ConformanceCase = {
  number: 6,
  title: 'an aborted signal rejects promptly, releases resources and issues no further queries',
  async run({ source, fixture, probes }) {
    const aborted = new AbortController();
    aborted.abort();
    const calls: Array<[string, () => Promise<unknown>]> = [
      ['schema', () => source.schema(aborted.signal)],
      ['overview', () => source.overview({ limit: 5, signal: aborted.signal })],
      ['node', () => source.node(fixture.knownNodeId, aborted.signal)],
      ['neighbourhood', () => source.neighbourhood(fixture.knownHubId, { depth: 2, direction: 'both', maxNodes: 50, maxPerNode: 5, signal: aborted.signal })],
      ['edgesBetween', () => source.edgesBetween({ fromIds: [fixture.knownHubId], toIds: [fixture.knownNodeId], signal: aborted.signal })],
      ['listNodes', () => source.listNodes({ limit: 5, signal: aborted.signal })],
      ['search', () => source.search({ text: fixture.searchTerm, limit: 5, signal: aborted.signal })],
      ['watermark', () => source.watermark(aborted.signal)],
    ];
    if (fixture.hasCommunities) {
      const meta = (await communityMetas(source))[0];
      assert.ok(meta, 'a community fixture must expose at least one meta-node');
      calls.push(['communityMembers', () => source.communityMembers(meta.id, { limit: 5, signal: aborted.signal })]);
    }
    const before = probes?.queryCount?.();
    for (const [name, call] of calls) {
      const e = await promptly(rejection(call(), `${name} with a pre-aborted signal`), PROMPT_MS, `${name} with a pre-aborted signal`);
      assertAbortError(e, name, aborted.signal);
    }
    if (before !== undefined && probes?.queryCount !== undefined) {
      assert.equal(probes.queryCount(), before, 'queries were issued although the signal was already aborted');
    }
    // mid-flight: abort right after the call is made
    const c = new AbortController();
    const inflight = source.neighbourhood(fixture.knownHubId, { depth: 3, direction: 'both', maxNodes: 400, maxPerNode: 25, signal: c.signal });
    c.abort();
    const e = await promptly(rejection(inflight, 'neighbourhood aborted mid-flight'), PROMPT_MS, 'neighbourhood aborted mid-flight');
    assertAbortError(e, 'neighbourhood (mid-flight)', c.signal);
    if (probes?.queryCount !== undefined) {
      const settled = probes.queryCount();
      await new Promise<void>((resolve) => setTimeout(resolve, 30));
      assert.equal(probes.queryCount(), settled, 'the source kept issuing queries after the abort');
    }
    await promptly(source.close(), PROMPT_MS, 'close() after an abort');
  },
};

function assertAbortError(e: unknown, what: string, s: AbortSignal): void {
  if (isGraphSourceError(e)) {
    assertContractError(e, `${what} abort`);
    return;
  }
  const named = e instanceof Error && (e.name === 'AbortError' || e === s.reason);
  assert.ok(named, `${what}: an aborted call must reject with a GraphSourceError or the abort reason, got ${e instanceof Error ? `${e.name}: ${e.message}` : String(e)}`);
}

const case7: ConformanceCase = {
  number: 7,
  title: 'info() on an idle source reports health.state "idle" without opening it',
  async run({ source, probes }) {
    await source.schema(signal());
    await source.close();
    const before = probes?.queryCount?.();
    const info = await source.info(signal());
    assert.equal(info.health.state, 'idle', 'info() after close() must report idle');
    assert.equal(info.readOnly, true, 'SourceInfo.readOnly must be the literal true');
    assert.equal(info.id, source.id, 'SourceInfo.id must equal the source id');
    if (before !== undefined && probes?.queryCount !== undefined) assert.equal(probes.queryCount(), before, 'info() opened the store while idle');
    assert.equal((await source.info(signal())).health.state, 'idle', 'a second info() must still report idle (info must not reopen)');
    await source.schema(signal());
    assert.equal((await source.info(signal())).health.state, 'ready', 'after a query the source is ready again (lazy reopen)');
    await source.close();
    await source.close();
    assert.equal((await source.info(signal())).health.state, 'idle', 'close() is idempotent and leaves the source idle');
  },
};

const case8: ConformanceCase = {
  number: 8,
  title: 'watermark() changes after a write to the fixture and stays equal otherwise',
  async run({ source, probes }) {
    const w0 = await source.watermark(signal());
    await source.schema(signal());
    await source.listNodes({ limit: 5, signal: signal() });
    assert.equal(await source.watermark(signal()), w0, 'watermark changed although nothing was written');
    if (probes?.mutate === undefined) {
      assert.equal(w0, null, 'a non-null watermark can only be proven to change with a probes.mutate hook; supply one (or return null)');
      return;
    }
    await probes.mutate();
    const w1 = await source.watermark(signal());
    if (w0 === null) assert.equal(w1, null, 'a source that cannot tell must keep returning null');
    else assert.notEqual(w1, w0, 'watermark did not change after a write to the fixture');
    assert.equal(await source.watermark(signal()), w1, 'watermark is not stable after the write settled');
  },
};

const case9: ConformanceCase = {
  number: 9,
  title: 'no method issues a write (observable half; the backend spy half is the adapter spec via probes.assertNoWrites)',
  async run({ source, fixture, probes }) {
    // Only the GraphSource surface is judged: private helpers and test affordances on a concrete class are not part of
    // the contract (a public write-shaped member on a class is stopped by the read-only typecheck + the backend spy).
    // Own enumerable *methods* that are not on the interface are judged too: an object-literal adapter has no other
    // way to hide a `writeX` member (data fields such as a private `updatedAt` are not operations and are ignored).
    const surface = new Set<string>(GRAPH_SOURCE_MEMBERS);
    const members = source as unknown as Record<string, unknown>;
    const extras = Object.keys(source).filter((n) => !surface.has(n) && typeof members[n] === 'function');
    for (const n of GRAPH_SOURCE_MEMBERS) {
      assert.ok(n in source, `the source is missing the GraphSource member ${n}`);
      if (n !== 'id' && n !== 'flavor') assert.equal(typeof members[n], 'function', `GraphSource.${n} must be a method`);
    }
    const offenders = [...surface, ...extras].filter((n) => MUTATING.test(n));
    assert.deepEqual(offenders, [], `the source exposes write-shaped members: ${offenders.join(', ')}`);
    const wBefore = await source.watermark(signal());
    const sBefore = await source.schema(signal());
    await source.overview({ limit: 10, signal: signal() });
    await source.node(fixture.knownNodeId, signal());
    await source.neighbourhood(fixture.knownHubId, { depth: 2, direction: 'both', maxNodes: 50, maxPerNode: 5, signal: signal() });
    await source.edgesBetween({ fromIds: [fixture.knownHubId], toIds: [fixture.knownNodeId], signal: signal() });
    await source.listNodes({ limit: 10, signal: signal() });
    await source.search({ text: fixture.searchTerm, limit: 5, signal: signal() });
    const sAfter = await source.schema(signal());
    assert.equal(sBefore.nodeCount, fixture.nodeCount, 'schema().nodeCount differs from the fixture');
    assert.equal(sBefore.edgeCount, fixture.edgeCount, 'schema().edgeCount differs from the fixture');
    assert.equal(sAfter.nodeCount, sBefore.nodeCount, 'a read changed the node count');
    assert.equal(sAfter.edgeCount, sBefore.edgeCount, 'a read changed the edge count');
    assert.equal(await source.watermark(signal()), wBefore, 'reads moved the watermark');
    const hub = await source.node(fixture.knownHubId, signal());
    assert.equal(hub.degree.in + hub.degree.out, fixture.hubDegree, 'node(hub).degree disagrees with fixture.hubDegree');
    await probes?.assertNoWrites?.();
  },
};

const case10: ConformanceCase = {
  number: 10,
  title: 'every failure is a GraphSourceError with a code from ErrorCode',
  async run({ source, fixture }) {
    await expectCode(source.node('__no_such_node__', signal()), 'E_NOT_FOUND', 'node(unknown)');
    await expectCode(source.neighbourhood('__no_such_node__', { depth: 1, direction: 'both', maxNodes: 10, maxPerNode: 5, signal: signal() }), 'E_NOT_FOUND', 'neighbourhood(unknown)');
    await expectCode(source.listNodes({ limit: 5, cursor: 'not-a-cursor!!', signal: signal() }), 'E_BAD_REQUEST', 'listNodes(tampered cursor)');
    await expectCode(
      source.edgesBetween({ fromIds: Array.from({ length: MAX_IDS_PER_EDGE_QUERY + 1 }, (_, i) => `x${i}`), toIds: [fixture.knownNodeId], signal: signal() }),
      'E_BAD_REQUEST',
      'edgesBetween(201 ids)',
    );
    const notACommunity = await rejection(source.communityMembers(fixture.knownNodeId, { limit: 5, signal: signal() }), 'communityMembers(a plain node)');
    assertContractError(notACommunity, 'communityMembers(a plain node)');
    if (!fixture.hasCommunities) assert.equal((notACommunity as { code: string }).code, 'E_UNSUPPORTED', 'a source without communities must answer E_UNSUPPORTED');
  },
};

const case11: ConformanceCase = {
  number: 11,
  title: 'communityMembers returns exact, ordered, honest externalEdges to other community meta-nodes',
  async run({ source, fixture }) {
    if (!fixture.hasCommunities) {
      const info = await source.info(signal());
      assert.equal(info.capabilities.communities, false, 'hasCommunities=false but capabilities.communities is not false');
      await expectCode(source.communityMembers(fixture.knownNodeId, { limit: 5, signal: signal() }), 'E_UNSUPPORTED', 'communityMembers without communities');
      return;
    }
    const metas = await communityMetas(source);
    assert.ok(metas.length >= 2, 'case 11 needs at least two communities');
    const metaIds = new Set(metas.map((m) => m.id));
    const memberSets = new Map<string, Set<string>>();
    for (const m of metas) memberSets.set(m.id, new Set((await membersOf(source, m.id)).map((n) => n.id)));
    for (const meta of metas) {
      const w = await source.communityMembers(meta.id, { limit: HARD_MAX_PAGE, signal: signal() });
      assert.ok(w.externalEdges !== undefined, `communityMembers(${meta.id}) must return externalEdges`);
      const ext = w.externalEdges;
      const memberIds = new Set(w.nodes.map((n) => n.id));
      assert.ok(ext.length <= MAX_EXTERNAL_EDGES, `externalEdges has ${ext.length} entries, the cap is ${MAX_EXTERNAL_EDGES}`);
      for (let i = 0; i < ext.length; i += 1) {
        const e = ext[i] as WireEdge;
        assert.equal(e.aggregated, true, `external edge ${e.id} is not aggregated`);
        assert.ok(metaIds.has(e.target) && e.target !== meta.id, `external edge ${e.id} target ${e.target} is not another community meta-node`);
        assert.ok(!memberIds.has(e.target), `external edge ${e.id} target is among the returned nodes`);
        assert.ok(memberIds.has(e.source), `external edge ${e.id} source ${e.source} is not a returned member`);
        const prev = ext[i - 1];
        if (prev !== undefined) {
          const ok = (prev.weight ?? 0) > (e.weight ?? 0) || ((prev.weight ?? 0) === (e.weight ?? 0) && prev.target <= e.target);
          assert.ok(ok, `externalEdges are not ordered by weight desc then target id asc at index ${i}`);
        }
      }
      // exact weights against the underlying edges, via edgesBetween
      const truth = new Map<string, number>();
      for (const member of memberIds) {
        for (const other of metas) {
          if (other.id === meta.id) continue;
          const targets = [...(memberSets.get(other.id) ?? [])];
          const seen = new Set<string>();
          for (const part of chunk(targets, MAX_IDS_PER_EDGE_QUERY)) {
            for (const e of (await source.edgesBetween({ fromIds: [member], toIds: part, signal: signal() })).edges) seen.add(e.id);
          }
          if (seen.size > 0) truth.set(`${member}>${other.id}`, seen.size);
        }
      }
      for (const e of ext) {
        assert.equal(e.weight, truth.get(`${e.source}>${e.target}`), `external edge ${e.source} -> ${e.target}: weight ${String(e.weight)} != true underlying edge count ${String(truth.get(`${e.source}>${e.target}`))}`);
      }
      if (truth.size > MAX_EXTERNAL_EDGES) {
        assert.equal(ext.length, MAX_EXTERNAL_EDGES, 'more pairs exist than the cap, so externalEdges must be full');
        assert.equal(w.truncated, true, 'externalEdges were cut at the cap but truncated is false');
      } else if (w.next === undefined) {
        assert.equal(ext.length, truth.size, `externalEdges has ${ext.length} entries, ${truth.size} (member, community) pairs have underlying edges`);
      }
    }
  },
};

const case12: ConformanceCase = {
  number: 12,
  title: 'edgesBetween returns only live edges between the two sets, rejects > 200 ids per side, never scans by rel alone',
  async run({ source, fixture }) {
    const ids = (await allNodes(source)).map((n) => n.id);
    const hub = fixture.knownHubId;
    const others = ids.filter((i) => i !== hub).slice(0, 60);
    const all = await source.edgesBetween({ fromIds: [hub], toIds: others, signal: signal() });
    assert.ok(all.edges.length > 0, 'the hub should have edges to its 60 first peers');
    const fromSet = new Set([hub]);
    const toSet = new Set(others);
    for (const e of all.edges) {
      const ok = (fromSet.has(e.source) && toSet.has(e.target)) || (toSet.has(e.source) && fromSet.has(e.target));
      assert.ok(ok, `edge ${e.id} (${e.source} -> ${e.target}) is not between the two sets`);
    }
    const swapped = await source.edgesBetween({ fromIds: others, toIds: [hub], signal: signal() });
    assert.deepEqual(new Set(swapped.edges.map((e) => e.id)), new Set(all.edges.map((e) => e.id)), 'edgesBetween is not symmetric in its two sets');
    const singles = new Set<string>();
    for (const o of others) for (const e of (await source.edgesBetween({ fromIds: [hub], toIds: [o], signal: signal() })).edges) singles.add(e.id);
    assert.deepEqual(singles, new Set(all.edges.map((e) => e.id)), 'the batched call disagrees with the union of single-pair calls');
    const rel = all.edges[0]?.rel;
    assert.ok(rel !== undefined);
    const filtered = await source.edgesBetween({ fromIds: [hub], toIds: others, rels: [rel], signal: signal() });
    assert.ok(filtered.edges.length > 0 && filtered.edges.every((e) => e.rel === rel), 'the rels filter did not restrict to the requested rel');
    assert.ok(filtered.edges.length <= all.edges.length, 'the rels filter widened the result');
    assert.deepEqual((await source.edgesBetween({ fromIds: [], toIds: [], rels: [rel], signal: signal() })).edges, [], 'empty id sets with a rel returned edges (rel-only scan)');
    assert.deepEqual((await source.edgesBetween({ fromIds: [hub], toIds: [], rels: [rel], signal: signal() })).edges, [], 'an empty to-set returned edges');
    assert.ok(all.edges.length <= HARD_MAX_PAGE, 'result exceeds HARD_MAX_PAGE');
    const unknown = await source.edgesBetween({ fromIds: [hub, '__unknown__'], toIds: [...others, '__also_unknown__'], signal: signal() });
    assert.deepEqual(new Set(unknown.edges.map((e) => e.id)), new Set(all.edges.map((e) => e.id)), 'unknown ids must be ignored, not change the result');
    const pad = (n: number): string[] => Array.from({ length: n }, (_, i) => `__pad_${i}__`);
    const exactly = await source.edgesBetween({ fromIds: [hub, ...pad(MAX_IDS_PER_EDGE_QUERY - 1)], toIds: others, signal: signal() });
    assert.ok(exactly.edges.length > 0, 'exactly 200 ids per side must be accepted');
    await expectCode(source.edgesBetween({ fromIds: [hub, ...pad(MAX_IDS_PER_EDGE_QUERY)], toIds: others, signal: signal() }), 'E_BAD_REQUEST', 'edgesBetween(201 fromIds)');
    await expectCode(source.edgesBetween({ fromIds: [hub], toIds: pad(MAX_IDS_PER_EDGE_QUERY + 1), signal: signal() }), 'E_BAD_REQUEST', 'edgesBetween(201 toIds)');
  },
};

const case13: ConformanceCase = {
  number: 13,
  title: 'when the source has community membership every returned node carries communityId (lowest id if several)',
  async run({ source, fixture }) {
    const nodes = await allNodes(source);
    if (!fixture.hasCommunities) {
      assert.ok(nodes.every((n) => n.communityId === undefined), 'a source without communities must not set communityId');
      return;
    }
    const metas = await communityMetas(source);
    const owner = new Map<string, string>();
    for (const m of [...metas].sort((a, b) => (a.id < b.id ? -1 : 1))) {
      for (const member of await membersOf(source, m.id)) if (!owner.has(member.id)) owner.set(member.id, m.id);
    }
    const check = (n: WireNode, where: string): void => {
      const expected = owner.get(n.id);
      assert.equal(n.communityId, expected, `${where}: node ${n.id} has communityId ${String(n.communityId)}, its MEMBER_OF target is ${String(expected)}`);
    };
    for (const n of nodes) check(n, 'listNodes');
    const nb = await source.neighbourhood(fixture.knownHubId, { depth: 2, direction: 'both', maxNodes: 60, maxPerNode: 6, signal: signal() });
    for (const n of nb.nodes) check(n, 'neighbourhood');
    for (const m of metas.slice(0, 3)) for (const n of (await source.communityMembers(m.id, { limit: 9, signal: signal() })).nodes) check(n, `communityMembers(${m.id})`);
    for (const h of (await source.search({ text: fixture.searchTerm, limit: 5, signal: signal() })).hits) check(h.node, 'search');
    check((await source.node(fixture.knownNodeId, signal())).node, 'node');
  },
};

const case14: ConformanceCase = {
  number: 14,
  title: 'overview({kinds}) restricts the no-community fallback to those kinds and never changes community results',
  async run({ source, fixture }) {
    const schema = await source.schema(signal());
    const kind = schema.kinds[0]?.kind;
    assert.ok(kind !== undefined, 'the fixture has no kinds');
    const plain = await source.overview({ limit: 50, signal: signal() });
    const restricted = await source.overview({ kinds: [kind], limit: 50, signal: signal() });
    if (fixture.hasCommunities) {
      assert.equal(JSON.stringify(restricted), JSON.stringify(plain), 'kinds must not change community overview results');
      return;
    }
    assert.ok(restricted.nodes.length > 0, 'the kind restriction produced an empty overview');
    assert.ok(restricted.nodes.every((n) => n.kind === kind), `overview({kinds:[${kind}]}) returned nodes of another kind`);
    assert.ok(plain.nodes.some((n) => n.kind !== kind), 'the unrestricted overview should include other kinds (the restriction is untestable otherwise)');
  },
};

export const CONFORMANCE_CASES: readonly ConformanceCase[] = [case1, case2, case3, case4, case5, case6, case7, case8, case9, case10, case11, case12, case13, case14];
