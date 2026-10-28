/**
 * Failure mode guarded: the GitNexus adapter diverges from the GraphSource behavioural contract (budgets, exact stubs,
 * induced edges, determinism, paging, abort, idle, watermark, read-only, error codes, community external edges,
 * edgesBetween limits, communityId, overview kinds) while its own unit tests stay green.
 * Tier: S (spawn mocked by a fake CLI that prints gitnexus 1.6.5's real output format over a fixture graph).
 * Gap statement: P/H/X - the fake answers from an in-memory graph, so Cypher semantics (binder, planner, collation) are not
 * exercised here; the live run recorded in DECISION-OD3-gitnexus-transport.md runs the same builders against the real
 * `-r sox` index. The output FORMAT is not faked from memory: fake-gitnexus.spec.ts proves it reproduces recorded real stdout
 * byte for byte.
 * Cites: item 9b35237c, AC-G25 (conformance against recorded-output fixtures), AC-G80 (cases 11-14: Community/MEMBER_OF
 *        supply communityId and externalEdges; edgesBetween rejects > 200 ids before spawn), AC-G27, API-CONTRACT.md B.
 * Red runs: see the header of adapter.spec.ts for the seeded-fault record (same commit).
 *
 * Light risk map:
 *   AC-G25 -> any of cases 1-10 failing on the adapter; the no-community variant skipping a case.
 *   AC-G80 -> case 11 (externalEdges weight/order/target), 12 (limits, symmetry, rel-only scan), 13 (communityId), 14 (kinds).
 *   AC-G27 -> overview/communityMembers meta-nodes built from Community + MEMBER_OF.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { runGraphSourceConformance } from '../../conformance';
import type { ConformanceHarness, MakeConformanceHarness } from '../../contract/graph-source';
import { FakeGitNexus, buildConformanceGraph } from './fake-gitnexus';
import { createGitNexusGraphSource } from './index';

const { spawnMock } = vi.hoisted(() => ({ spawnMock: vi.fn() }));
vi.mock('node:child_process', () => ({ spawn: spawnMock }));

const REPO = 'fixture';

function makeHarness(withCommunities: boolean): MakeConformanceHarness {
  return async (): Promise<ConformanceHarness> => {
    const { graph, expect: expectations } = buildConformanceGraph({ communities: withCommunities });
    const fake = new FakeGitNexus(graph, REPO);
    spawnMock.mockImplementation(fake.spawn);
    let indexedAt = '2026-10-28T00:00:00.000Z';
    const registry = (): string =>
      JSON.stringify([
        { name: 'other', path: '/elsewhere', indexedAt: '2020-01-01T00:00:00.000Z', lastCommit: 'ffff', stats: { communities: 9 } },
        { name: REPO, path: '/fixture', indexedAt, lastCommit: 'abc123', stats: { communities: withCommunities ? 6 : 0 } },
      ]);
    const source = createGitNexusGraphSource({
      id: 'code:fixture',
      label: 'fixture',
      repo: REPO,
      idleReleaseMs: 30_000,
      queryTimeoutMs: 10_000,
      readText: async () => registry(),
      registryPath: '/fake/registry.json',
      now: () => 1_000,
    });
    return {
      source,
      fixture: { ...expectations, hasCommunities: withCommunities },
      probes: {
        mutate: async () => {
          indexedAt = '2026-10-29T08:30:00.000Z';
        },
        queryCount: () => fake.spawns.length,
        assertNoWrites: () => fake.assertNoWrites(),
      },
      dispose: () => source.close(),
    };
  };
}

describe('9b35237c AC-G25/AC-G80: conformance harness shape', () => {
  beforeEach(() => {
    spawnMock.mockReset();
  });

  it('9b35237c AC-G25: the fixture is 200 nodes, 3 kinds, 6 communities and carries the awkward rows', () => {
    const { graph, expect: e } = buildConformanceGraph({ communities: true });
    expect(graph.nodes).toHaveLength(200);
    expect(new Set(graph.nodes.map((n) => n.kind)).size).toBe(3);
    expect(graph.communities).toHaveLength(6);
    expect(graph.nodes.some((n) => n.id.includes(','))).toBe(true);
    expect(graph.nodes.some((n) => n.id.includes('|'))).toBe(true);
    expect(graph.edges.some((x) => x.s === x.d)).toBe(true);
    expect(graph.nodes.some((n) => n.communities === undefined)).toBe(true);
    expect(e.edgeCount).toBeLessThan(graph.edges.length); // duplicates and the self-loop are not counted
    expect(e.hubDegree).toBeGreaterThanOrEqual(8);
  });
});

// AC-G25 + AC-G80: the full suite, once per model (with and without Community nodes).
runGraphSourceConformance(makeHarness(true), '9b35237c AC-G25/AC-G80: GitNexusGraphSource over recorded-format fixture (communities)');
runGraphSourceConformance(makeHarness(false), '9b35237c AC-G25/AC-G80: GitNexusGraphSource over recorded-format fixture (no communities)');
