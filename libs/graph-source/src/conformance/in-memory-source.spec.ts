/**
 * Failure mode guarded: the reference source (the executable form of API-CONTRACT.md B that adapter authors
 * copy from) drifts from the contract - non-deterministic fixture, wrong ranking, silent budget overrun, a cursor
 * that tolerates tampering, idle reporting that reopens the store.
 * Tier: S (in-process; injected clock, no timers, no process, no store).
 * Gap statement: P/H/X - none; the reference is pure in-memory data.
 * Cites: item 404cb35a, AC-G7 (fixture shape, ranking, cursors, idle, watermark, abort) and AC-G8 (errors are GraphSourceError).
 * Red runs (assertion-level, seeded faults reverted after each run; unbroken tree exit 0):
 *   (1) fixture constants edgeCount 523 / hubDegree 106 (the pre-fix values): `npx nx test graph-source` exit 1,
 *       "Tests  6 failed | 68 passed (74)":
 *         "the declared fixture constants equal an independent BigInt recount - AssertionError: expected 523 to be 528 // Object.is equality"
 *         "fixture is deterministic ... matches the declared expectations - AssertionError: expected 96 to be 106 // Object.is equality"
 *         "case 9 ... AssertionError: schema().edgeCount differs from the fixture" (conformance + mutants specs)
 *   (2) the float LCG (`(state * 1103515245 + 12345) % 2147483648`) restored: exit 1, the same recount assertion
 *       "expected 523 to be 528" - the float generator really does drift from the exact one.
 *   Also: module-load red before implementation (errors.spec.ts header).
 * Independence of the recount: `recountFixture` below re-derives the edge set with BigInt arithmetic (exact by
 * construction, unlike the source's int32 Math.imul LCG) and its own edge bookkeeping, sharing no code with the
 * source; the literals 528 / 96 were also produced by an exact-integer python3 script outside the repo.
 *
 * Light risk map:
 *   AC-G7 -> fixture != 200/3/6 or non-deterministic | ranking != (importance desc, degree desc, id asc) |
 *            overrun of maxNodes/maxPerNode | tampered cursor accepted | idle not reported / info() reopens | watermark flat after mutate
 *   AC-G8 -> unknown node / bad cursor / oversize edge query not a GraphSourceError with the contract code.
 */
import { describe, expect, it } from 'vitest';
import { isGraphSourceError } from '../contract/errors';
import type { GraphSource } from '../contract/graph-source';
import { createInMemoryGraphSource, IN_MEMORY_FIXTURE } from './in-memory-source';

const sig = (): AbortSignal => new AbortController().signal;

/**
 * Independent recount of the reference fixture's edge set and hub degree. Mirrors the documented recipe (hub edges,
 * then per-node intra-community / anywhere / extra edges from a modulus-2^31 LCG) but runs the LCG on BigInt so no
 * step can round, and counts edges as a set of `src>rel>dst` strings.
 */
function recountFixture(): { edges: number; hubDegree: number } {
  const N = 200;
  const COMMUNITIES = 6;
  const edges = new Set<string>();
  const hub = new Set<string>();
  let state = 12345n;
  const next = (n: number): number => {
    state = (state * 1103515245n + 12345n) % 2147483648n;
    return Number(state % BigInt(n));
  };
  const add = (a: number, b: number, relIdx: number): void => {
    if (a === b) return;
    const key = `${a}>${relIdx % 3}>${b}`;
    edges.add(key);
    if (a === 0 || b === 0) hub.add(key);
  };
  for (let k = 1; k < N; k += 1) {
    if (k % 3 === 0) add(0, k, 0);
    if (k % 7 === 0) add(k, 0, 1);
  }
  for (let i = 1; i < N; i += 1) {
    const block = Math.floor((i * COMMUNITIES) / N);
    const lo = Math.ceil((block * N) / COMMUNITIES);
    const hi = Math.ceil(((block + 1) * N) / COMMUNITIES);
    add(i, lo + next(hi - lo), i);
    add(i, next(N), i + 1);
    if (i % 5 === 0) add(i, next(N), i + 2);
  }
  return { edges: edges.size, hubDegree: hub.size };
}

async function allNodes(s: GraphSource): Promise<string[]> {
  const ids: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await s.listNodes({ limit: 50, ...(cursor !== undefined ? { cursor } : {}), signal: sig() });
    ids.push(...page.nodes.map((n) => n.id));
    cursor = page.next;
  } while (cursor !== undefined);
  return ids;
}

describe('404cb35a AC-G7: in-memory reference source', () => {
  it('404cb35a AC-G7: the declared fixture constants equal an independent BigInt recount (and the pinned literals)', async () => {
    const recount = recountFixture();
    expect(recount).toEqual({ edges: 528, hubDegree: 96 });
    expect(IN_MEMORY_FIXTURE.edgeCount).toBe(recount.edges);
    expect(IN_MEMORY_FIXTURE.hubDegree).toBe(recount.hubDegree);
    const s = createInMemoryGraphSource();
    expect((await s.schema(sig())).edgeCount).toBe(recount.edges);
    const hub = await s.node(IN_MEMORY_FIXTURE.knownHubId, sig());
    expect(hub.degree.in + hub.degree.out).toBe(recount.hubDegree);
  });

  it('404cb35a AC-G7: fixture is deterministic across instances and matches the declared expectations', async () => {
    const a = createInMemoryGraphSource();
    const b = createInMemoryGraphSource();
    const idsA = await allNodes(a);
    expect(idsA).toEqual(await allNodes(b));
    expect(idsA).toHaveLength(IN_MEMORY_FIXTURE.nodeCount);
    expect(new Set(idsA).size).toBe(200);
    const hub = await a.node(IN_MEMORY_FIXTURE.knownHubId, sig());
    expect(hub.degree.in + hub.degree.out).toBe(IN_MEMORY_FIXTURE.hubDegree);
    const schema = await a.schema(sig());
    expect(schema.edgeCount).toBe(IN_MEMORY_FIXTURE.edgeCount);
    expect(schema.rels.length).toBeGreaterThanOrEqual(3);
    expect(schema.kinds.map((k) => k.kind).sort()).toEqual(['doc', 'person', 'task']);
    expect(schema.kinds.reduce((n, k) => n + k.count, 0)).toBe(200);
  });

  it('404cb35a AC-G7: neighbourhood ranks by importance desc, degree desc, id asc and reports exact stubs', async () => {
    const s = createInMemoryGraphSource();
    const w = await s.neighbourhood(IN_MEMORY_FIXTURE.knownHubId, { depth: 1, direction: 'both', maxNodes: 6, maxPerNode: 25, signal: sig() });
    expect(w.nodes).toHaveLength(6);
    expect(w.nodes[0]?.id).toBe(IN_MEMORY_FIXTURE.knownHubId);
    const rest = w.nodes.slice(1);
    for (let i = 1; i < rest.length; i += 1) {
      const p = rest[i - 1]!;
      const c = rest[i]!;
      const key = (n: typeof p): [number, number] => [-(n.importance ?? 0), -(n.degree ?? 0)];
      const [pi, pd] = key(p);
      const [ci, cd] = key(c);
      expect(pi < ci || (pi === ci && (pd < cd || (pd === cd && p.id < c.id)))).toBe(true);
    }
    expect(w.truncated).toBe(true);
    const hidden = w.stubs.filter((x) => x.anchor === IN_MEMORY_FIXTURE.knownHubId).reduce((n, x) => n + x.hiddenCount, 0);
    expect(hidden).toBeGreaterThan(0);
  });

  it('404cb35a AC-G7: maxPerNode caps the fan-out and the remainder is counted exactly', async () => {
    const s = createInMemoryGraphSource();
    const open = await s.neighbourhood(IN_MEMORY_FIXTURE.knownHubId, { depth: 1, direction: 'both', maxNodes: 500, maxPerNode: 1000, signal: sig() });
    const total = open.nodes.length - 1;
    const capped = await s.neighbourhood(IN_MEMORY_FIXTURE.knownHubId, { depth: 1, direction: 'both', maxNodes: 500, maxPerNode: 4, signal: sig() });
    expect(capped.nodes).toHaveLength(5);
    expect(capped.stubs.reduce((n, x) => n + x.hiddenCount, 0)).toBe(total - 4);
  });

  it('404cb35a AC-G7: maxNodes is clamped to HARD_MAX_NODES and a request above it is reported via clamped', async () => {
    const s = createInMemoryGraphSource();
    const w = await s.neighbourhood(IN_MEMORY_FIXTURE.knownHubId, { depth: 3, direction: 'both', maxNodes: 99_999, maxPerNode: 25, signal: sig() });
    expect(w.nodes.length).toBeLessThanOrEqual(2000);
    expect(w.clamped).toEqual({ requestedMaxNodes: 99_999, appliedMaxNodes: 2000 });
  });

  it('404cb35a AC-G7: stub.next pages the seed neighbours with no duplicate and no gap', async () => {
    const s = createInMemoryGraphSource();
    const seen = new Set<string>();
    let cursor: string | undefined;
    let pages = 0;
    do {
      const w = await s.neighbourhood(IN_MEMORY_FIXTURE.knownHubId, {
        depth: 1, direction: 'both', maxNodes: 9, maxPerNode: 8, signal: sig(), ...(cursor !== undefined ? { cursor } : {}),
      });
      for (const n of w.nodes) if (n.id !== IN_MEMORY_FIXTURE.knownHubId) {
        expect(seen.has(n.id), `duplicate ${n.id}`).toBe(false);
        seen.add(n.id);
      }
      cursor = w.stubs.find((x) => x.anchor === IN_MEMORY_FIXTURE.knownHubId)?.next;
      pages += 1;
    } while (cursor !== undefined && pages < 100);
    const open = await s.neighbourhood(IN_MEMORY_FIXTURE.knownHubId, { depth: 1, direction: 'both', maxNodes: 500, maxPerNode: 1000, signal: sig() });
    expect(seen.size).toBe(open.nodes.length - 1);
  });

  it('404cb35a AC-G7 / AC-G8: a tampered cursor is E_BAD_REQUEST; an unknown node is E_NOT_FOUND', async () => {
    const s = createInMemoryGraphSource();
    const bad = await s.listNodes({ limit: 5, cursor: 'not-a-cursor!!', signal: sig() }).catch((e: unknown) => e);
    expect(isGraphSourceError(bad) && bad.code).toBe('E_BAD_REQUEST');
    const first = await s.listNodes({ limit: 5, signal: sig() });
    const forged = Buffer.from(JSON.stringify({ v: 1, k: 'overview', o: 3 })).toString('base64url');
    const wrongKind = await s.listNodes({ limit: 5, cursor: forged, signal: sig() }).catch((e: unknown) => e);
    expect(first.next).toBeDefined();
    expect(isGraphSourceError(wrongKind) && wrongKind.code).toBe('E_BAD_REQUEST');
    const missing = await s.node('does-not-exist', sig()).catch((e: unknown) => e);
    expect(isGraphSourceError(missing) && missing.code).toBe('E_NOT_FOUND');
    const huge = Array.from({ length: 201 }, (_, i) => `n${i}`);
    const oversize = await s.edgesBetween({ fromIds: huge, toIds: ['n001'], signal: sig() }).catch((e: unknown) => e);
    expect(isGraphSourceError(oversize) && oversize.code).toBe('E_BAD_REQUEST');
  });

  it('404cb35a AC-G7: idle is reported from the injected clock without reopening, and the next query reopens', async () => {
    let now = 1_000;
    const s = createInMemoryGraphSource({ now: () => now, idleReleaseMs: 30_000 });
    expect((await s.info(sig())).health.state).toBe('idle');
    await s.schema(sig());
    expect((await s.info(sig())).health.state).toBe('ready');
    const before = s.queryCount();
    now += 30_001;
    expect((await s.info(sig())).health.state).toBe('idle');
    expect(s.queryCount()).toBe(before);
    await s.schema(sig());
    expect((await s.info(sig())).health.state).toBe('ready');
    await s.close();
    await s.close();
    expect((await s.info(sig())).health.state).toBe('idle');
  });

  it('404cb35a AC-G7: watermark is stable until the fixture is mutated, then changes', async () => {
    const s = createInMemoryGraphSource();
    const w0 = await s.watermark(sig());
    expect(await s.watermark(sig())).toBe(w0);
    s.mutateFixture();
    expect(await s.watermark(sig())).not.toBe(w0);
    expect((await s.schema(sig())).nodeCount).toBe(201);
  });

  it('404cb35a AC-G7: a pre-aborted signal rejects without counting a query; a mid-flight abort rejects', async () => {
    const s = createInMemoryGraphSource();
    const c = new AbortController();
    c.abort();
    const e1 = await s.schema(c.signal).catch((e: unknown) => e);
    expect(isGraphSourceError(e1)).toBe(true);
    expect(s.queryCount()).toBe(0);
    const c2 = new AbortController();
    const p = s.neighbourhood(IN_MEMORY_FIXTURE.knownHubId, { depth: 3, direction: 'both', maxNodes: 400, maxPerNode: 25, signal: c2.signal });
    c2.abort();
    expect(isGraphSourceError(await p.catch((e: unknown) => e))).toBe(true);
  });

  it('404cb35a AC-G7: search ranks the exact hit first and is case-insensitive; short text is E_BAD_REQUEST', async () => {
    const s = createInMemoryGraphSource();
    const page = await s.search({ text: IN_MEMORY_FIXTURE.searchTerm.toUpperCase(), limit: 10, signal: sig() });
    expect(page.hits[0]?.node.id).toBe(IN_MEMORY_FIXTURE.searchHitId);
    const e = await s.search({ text: 'a', limit: 10, signal: sig() }).catch((x: unknown) => x);
    expect(isGraphSourceError(e) && e.code).toBe('E_BAD_REQUEST');
  });

  it('404cb35a AC-G7: a source without communities reports capabilities.communities=false and rejects community calls with E_UNSUPPORTED', async () => {
    const s = createInMemoryGraphSource({ communities: false });
    expect((await s.info(sig())).capabilities.communities).toBe(false);
    const ov = await s.overview({ limit: 10, signal: sig() });
    expect(ov.nodes.some((n) => n.meta !== undefined)).toBe(false);
    expect(ov.truncated).toBe(true);
    const e = await s.communityMembers('community:c0', { limit: 5, signal: sig() }).catch((x: unknown) => x);
    expect(isGraphSourceError(e) && e.code).toBe('E_UNSUPPORTED');
  });
});
