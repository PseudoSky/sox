/**
 * Failure mode guarded: the GitNexus adapter (a) spawns something other than `gitnexus cypher -r <repo> <query>` with
 * `shell:false`, or builds a query from unvalidated caller text (command/Cypher injection); (b) lets a write clause reach the
 * process; (c) leaves a hung child, a timer or a temp directory behind, or reports a kill as success; (d) maps communities,
 * health, watermark or capabilities wrongly; (e) emits a relation name, node kind or node id containing a comma (the wire
 * list encoding of kinds/rels/ids is comma-separated).
 * Tier: S (child_process.spawn mocked by FakeGitNexus, which prints gitnexus 1.6.5's real output format).
 * Gap statement: P/H/X - the fake answers from an in-memory graph; real process semantics (pipes, signals, exit codes) are
 * covered by the decision record's live run and by the temp-file capture, not here. Timeouts use fake timers for
 * setTimeout/clearTimeout only (setImmediate stays real), so the 10 s query budget is advanced, not slept.
 * Cites: item 9b35237c, AC-G22 (spawn shape + injection), AC-G23 (allowlist before spawn), AC-G26 (timeout/abort kill,
 *        E_SOURCE_TIMEOUT), AC-G27 (communities), AC-G89 (no comma), AC-G71 (transport = CLI spawn).
 *
 * Red runs (each fault applied alone to the named src file, the whole adapters/gitnexus suite run with
 * `npx vitest run --root libs/graph-source src/adapters/gitnexus`, exit status 1 in every case, then the file restored; the
 * driver is the scratch script red.py recorded in the work-item report):
 *   RED-1 allowlist.ts: assertReadOnlyCypher returns before checking anything
 *         -> 32 failures, e.g. allowlist.spec.ts "AC-G23: rejects CREATE": AssertionError: expected ... to match object { code: 'E_BAD_REQUEST' }
 *   RED-2 parse.ts: the row_count check disabled
 *         -> parse.spec.ts "a row_count that disagrees with the data lines ...": AssertionError: expected function to throw an error, but it didn't
 *   RED-3 parse.ts: the header/separator check disabled
 *         -> parse.spec.ts "a one-column table under a foreign header ..." and "... with a foreign separator": expected function to throw an error, but it didn't
 *   RED-4 fake-gitnexus.ts: renderRows separator `---` -> `-`
 *         -> fake-gitnexus.spec.ts "renderRows reproduces rows-with-pipes.stdout" (and 47 more through the adapter): byte mismatch / "unexpected table header"
 *   RED-5 runner.ts: `shell: false` -> `shell: true`
 *         -> adapter.spec.ts "AC-G22: every spawn is gitnexus cypher -r <repo> <query> with shell:false": AssertionError: expected true to be false
 *   RED-6 runner.ts: the timeout handler no longer kills the child
 *         -> adapter.spec.ts "AC-G26: a hung child is killed after queryTimeoutMs ...": AssertionError: expected undefined to be 'SIGKILL'
 *   RED-7 runner.ts: finish() no longer clears the timer
 *         -> adapter.spec.ts "AC-G26: aborting the signal kills the child ... leaves no timer": AssertionError: expected 1 to be +0
 *   RED-8 ids.ts: `"` removed from both unsafe-character sets (wire check and canonical-form check)
 *         -> adapter.spec.ts "AC-G22: an injection payload \"x\\\" OR 1=1 //\" is E_BAD_REQUEST ...": expected GraphSourceError: node not found: x" OR 1... to match object { code: 'E_BAD_REQUEST' }
 *   RED-9 model.ts: wireId no longer encodes (a comma id is emitted raw)
 *         -> adapter.spec.ts "AC-G89: the conformance fixture (comma id, pipe id) emits no comma anywhere" (and the comma fixture, and conformance cases 2 and 11)
 *   RED-10 source.ts communityMembers: the own-community filter replaced by `if (true)`
 *         -> adapter.spec.ts "AC-G27: no external edge of a members page targets the viewed community ...": AssertionError: expected false to be true
 *   RED-11 runner.ts: the output-file read failure rethrown from the close handler instead of rejecting with E_INTERNAL
 *         -> adapter.spec.ts "AC-G26: an output file that disappears before it is read is E_INTERNAL ...": Error: Test timed out in 5000ms (the promise never settles) plus an uncaught exception
 *
 * Light risk map:
 *   AC-G22 -> argv order/extra args, shell true, a query containing caller text outside a quoted literal, repo name that
 *             starts with '-' or carries shell metacharacters.
 *   AC-G23 -> the runner spawning after the allowlist rejects; a write query reaching the fake.
 *   AC-G26 -> timeout not killing; abort not killing; timer/temp-dir/semaphore leak; spawn ENOENT surfaced as success.
 *   AC-G27 -> meta-node count/kind/memberCount; external edge targeting own community; unsupported vs bad request.
 *   AC-G89 -> any emitted string with ','.
 */
import { EventEmitter } from 'node:events';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeGitNexus, buildConformanceGraph } from './fake-gitnexus';
import type { FakeGraph } from './fake-gitnexus';
import { createGitNexusGraphSource } from './index';
import type { GitNexusGraphSource } from './index';
import { Q } from './queries';
import { CypherRunner } from './runner';
import type { GraphWindow, NodeDetail } from '../../contract/wire';

const { spawnMock } = vi.hoisted(() => ({ spawnMock: vi.fn() }));
vi.mock('node:child_process', () => ({ spawn: spawnMock }));

const REPO = 'fixture';
const TIMEOUT = 10_000;
const signal = (): AbortSignal => new AbortController().signal;
const recorded = (name: string): string => readFileSync(join(__dirname, 'recorded', name), 'utf8');

interface Rig {
  source: GitNexusGraphSource;
  fake: FakeGitNexus;
  clock: { now: number };
  registry: { entries: unknown[] | string | Error };
}

function rig(graph: FakeGraph, over: { communitiesInRegistry?: number; command?: string; repo?: string; idleReleaseMs?: number } = {}): Rig {
  const fake = new FakeGitNexus(graph, over.repo ?? REPO);
  spawnMock.mockImplementation(fake.spawn);
  const clock = { now: 1_000 };
  const registry: Rig['registry'] = {
    entries: [{ name: over.repo ?? REPO, path: '/fixture', indexedAt: '2026-10-28T00:00:00.000Z', lastCommit: 'abc123', stats: { communities: over.communitiesInRegistry ?? graph.communities.length } }],
  };
  const source = createGitNexusGraphSource({
    id: 'code:fixture',
    label: 'fixture',
    repo: over.repo ?? REPO,
    idleReleaseMs: over.idleReleaseMs ?? 30_000,
    queryTimeoutMs: TIMEOUT,
    ...(over.command === undefined ? {} : { command: over.command }),
    registryPath: '/fake/registry.json',
    now: () => clock.now,
    readText: async () => {
      if (registry.entries instanceof Error) throw registry.entries;
      return typeof registry.entries === 'string' ? registry.entries : JSON.stringify(registry.entries);
    },
  }) as GitNexusGraphSource;
  return { source, fake, clock, registry };
}

const withComms = (): Rig => rig(buildConformanceGraph({ communities: true }).graph);
const noComms = (): Rig => rig(buildConformanceGraph({ communities: false }).graph);
const throwsCode = async (p: Promise<unknown>, code: string): Promise<void> => {
  await expect(p).rejects.toMatchObject({ code });
};
// Temp-directory accounting needs a private TMPDIR: spec files run in parallel and each creates `sox-gx-*` directories.
// This redirects the test process's own temp root only; it is not a product switch and nothing in src reads it.
const realTmp = process.env['TMPDIR'];
let privateTmp = '';
const tempDirs = (): Set<string> => new Set(readdirSync(privateTmp).filter((n) => n.startsWith('sox-gx-')));
beforeAll(() => {
  privateTmp = mkdtempSync(join(tmpdir(), 'g3-adapter-spec-'));
  process.env['TMPDIR'] = privateTmp;
});
afterAll(() => {
  if (realTmp === undefined) delete process.env['TMPDIR'];
  else process.env['TMPDIR'] = realTmp;
  rmSync(privateTmp, { recursive: true, force: true });
});

beforeEach(() => {
  spawnMock.mockReset();
});
afterEach(() => vi.useRealTimers());

// ---------------------------------------------------------------------------------------------------------------------
describe('9b35237c AC-G22/AC-G71: spawn shape', () => {
  it('9b35237c AC-G22: every spawn is gitnexus cypher -r <repo> <query> with shell:false', async () => {
    const { source, fake } = withComms();
    const hub = buildConformanceGraph({ communities: true }).expect.knownHubId;
    await source.overview({ limit: 50, signal: signal() });
    await source.schema(signal());
    const detail = await source.node(encodeURIComponent(hub).replace(/%3A/g, ':'), signal()).catch(() => undefined);
    void detail;
    await source.listNodes({ limit: 5, signal: signal() });
    await source.search({ text: 'quokka', limit: 5, signal: signal() });
    await source.edgesBetween({ fromIds: [hub.replace(/,/g, '%2C')], toIds: [hub.replace(/,/g, '%2C')], signal: signal() });
    expect(fake.spawns.length).toBeGreaterThan(4);
    for (const s of fake.spawns) {
      expect(s.command).toBe('gitnexus');
      expect(s.args).toHaveLength(4);
      expect(s.args.slice(0, 3)).toEqual(['cypher', '-r', REPO]);
      expect(typeof s.args[3]).toBe('string');
      expect(s.options.shell).toBe(false);
      expect((s.options.stdio as unknown[])[0]).toBe('ignore'); // no stdin: the child cannot block on a prompt
    }
    fake.assertNoWrites();
  });

  it('9b35237c AC-G22: a configured command path is the executable, never a shell string', async () => {
    const { source, fake } = rig(buildConformanceGraph({ communities: true }).graph, { command: '/opt/node/bin/gitnexus' });
    await source.listNodes({ limit: 2, signal: signal() });
    expect(fake.spawns[0]?.command).toBe('/opt/node/bin/gitnexus');
  });

  it('9b35237c AC-G22: the repo is passed as a single argv element, even when registered as an absolute path', async () => {
    const { source, fake } = rig(buildConformanceGraph({ communities: true }).graph, { repo: '/Users/x/my repo' });
    await source.listNodes({ limit: 2, signal: signal() }).catch(() => undefined);
    expect(fake.spawns[0]?.args.slice(0, 3)).toEqual(['cypher', '-r', '/Users/x/my repo']);
  });

  it.each([
    ['a leading dash (would be read as a flag)', '--help'],
    ['shell metacharacters', 'repo; rm -rf /'],
    ['a command substitution', '$(id)'],
    ['an empty string', ''],
    ['a newline', 'a\nb'],
    ['a relative path with ..', '../x y'],
  ])('9b35237c AC-G22: refuses to construct a source for a repo name with %s', (_why, repo) => {
    expect(() =>
      createGitNexusGraphSource({ id: 'x', label: 'x', repo, idleReleaseMs: 1, queryTimeoutMs: 1, registryPath: '/r', readText: async () => '[]' }),
    ).toThrowError(expect.objectContaining({ code: 'E_BAD_REQUEST' }));
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it.each([
    ['queryTimeoutMs 0', { queryTimeoutMs: 0 }],
    ['a fractional queryTimeoutMs', { queryTimeoutMs: 1.5 }],
    ['a negative idleReleaseMs', { idleReleaseMs: -1 }],
    ['maxConcurrent 0', { maxConcurrent: 0 }],
  ])('9b35237c AC-G22: rejects config with %s', (_why, over) => {
    expect(() =>
      createGitNexusGraphSource({ id: 'x', label: 'x', repo: 'r', idleReleaseMs: 1, queryTimeoutMs: 1, ...over }),
    ).toThrowError(expect.objectContaining({ code: 'E_BAD_REQUEST' }));
  });
});

describe('9b35237c AC-G22: queries are built only from validated identifiers', () => {
  const payloads = [`'; MATCH (n) DETACH DELETE n //`, `"; MATCH (n) DELETE n; "`, `x" OR 1=1 //`, 'a\\', 'a;b', 'a|b&c'];

  it.each(payloads)('9b35237c AC-G22: an injection payload %j is E_BAD_REQUEST and nothing is spawned', async (payload) => {
    const { source, fake } = withComms();
    await throwsCode(source.node(payload, signal()), 'E_BAD_REQUEST');
    await throwsCode(source.neighbourhood(payload, { depth: 1, direction: 'both', maxNodes: 10, maxPerNode: 5, signal: signal() }), 'E_BAD_REQUEST');
    await throwsCode(source.communityMembers(payload, { limit: 5, signal: signal() }), 'E_BAD_REQUEST');
    await throwsCode(source.edgesBetween({ fromIds: [payload], toIds: ['a'], signal: signal() }), 'E_BAD_REQUEST');
    await throwsCode(source.edgesBetween({ fromIds: ['a'], toIds: ['b'], rels: [payload], signal: signal() }), 'E_BAD_REQUEST');
    await throwsCode(source.listNodes({ kind: payload, limit: 5, signal: signal() }), 'E_BAD_REQUEST');
    await throwsCode(source.overview({ kinds: [payload], limit: 5, signal: signal() }), 'E_BAD_REQUEST');
    await throwsCode(source.neighbourhood('a', { depth: 1, direction: 'both', rels: [payload], maxNodes: 10, maxPerNode: 5, signal: signal() }), 'E_BAD_REQUEST');
    if (!/[|&]/.test(payload)) await throwsCode(source.search({ text: payload, limit: 5, signal: signal() }), 'E_BAD_REQUEST');
    expect(fake.spawns).toHaveLength(0);
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it('9b35237c AC-G22: a hostile but well-formed id appears only inside one double-quoted literal', async () => {
    const graph = buildConformanceGraph({ communities: true }).graph;
    const { source, fake } = rig(graph);
    // `Function:createUser;drop` style text with a DELETE-like word is data: it must reach the query verbatim but only quoted.
    await source.node('Function:src/DELETE%3Bdrop.ts:set', signal()).catch((e: unknown) => expect(e).toMatchObject({ code: 'E_NOT_FOUND' }));
    const q = fake.queries.find((x) => x.includes('DELETE;drop')) ?? '';
    expect(q).toContain('"Function:src/DELETE;drop.ts:set"');
    expect(q.replace(/"[^"\\]*(?:\\.[^"\\]*)*"/g, '""')).not.toMatch(/DELETE|drop/);
  });

  it('9b35237c AC-G22: ids and rels that are well-formed are accepted (the validator does not over-block)', async () => {
    const { source } = withComms();
    const res = await source.edgesBetween({ fromIds: ['Class:src/m0.ts:sym000'], toIds: ['Function:src/m1.ts:sym001'], rels: ['CALLS', 'DEFINES'], signal: signal() });
    expect(res.edges).toEqual(expect.any(Array));
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe('9b35237c AC-G23: the allowlist runs before spawn', () => {
  const runner = (): CypherRunner => new CypherRunner({ command: 'gitnexus', repo: REPO, timeoutMs: TIMEOUT, maxConcurrent: 2, maxOutputBytes: 1 << 20 });

  it.each(['CREATE', 'MERGE', 'DELETE', 'SET', 'DROP', 'COPY', 'CALL', 'LOAD', 'ALTER'])('9b35237c AC-G23: a %s query never spawns', async (kw) => {
    await expect(runner().run(`MATCH (n) ${kw} (m)`, signal())).rejects.toMatchObject({ code: 'E_BAD_REQUEST' });
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it('9b35237c AC-G23: a rejected query leaves no temp directory and does not count as issued', async () => {
    const before = tempDirs();
    const r = runner();
    await expect(r.run('MATCH (n) DELETE n', signal())).rejects.toMatchObject({ code: 'E_BAD_REQUEST' });
    expect([...tempDirs()].filter((d) => !before.has(d))).toEqual([]);
    expect(r.queryCount).toBe(0);
  });

  it('9b35237c AC-G23: after a full sweep of every operation, no query that reached the process could write', async () => {
    const { source, fake } = withComms();
    const ex = buildConformanceGraph({ communities: true }).expect;
    const id = ex.knownHubId.replace(/,/g, '%2C');
    await source.overview({ limit: 20, signal: signal() });
    await source.node(id, signal());
    await source.neighbourhood(id, { depth: 2, direction: 'both', maxNodes: 50, maxPerNode: 10, signal: signal() });
    await source.communityMembers('comm_0', { limit: 20, signal: signal() });
    await source.listNodes({ kind: 'Function', limit: 10, signal: signal() });
    await source.search({ text: 'quokka', limit: 5, signal: signal() });
    await source.schema(signal());
    expect(fake.spawns.length).toBeGreaterThan(10);
    expect(() => fake.assertNoWrites()).not.toThrow();
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe('9b35237c AC-G26: timeout, abort, failure mapping, cleanup', () => {
  const runner = (over: Partial<ConstructorParameters<typeof CypherRunner>[0]> = {}): CypherRunner =>
    new CypherRunner({ command: 'gitnexus', repo: REPO, timeoutMs: TIMEOUT, maxConcurrent: 1, maxOutputBytes: 1 << 20, ...over });

  it('9b35237c AC-G26: a hung child is killed after queryTimeoutMs and the call is E_SOURCE_TIMEOUT', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const before = tempDirs();
    const { source, fake } = withComms();
    fake.queueBehaviour({ hang: true });
    const outcome = source.listNodes({ limit: 5, signal: signal() }).then(() => undefined, (e: unknown) => e);
    await vi.advanceTimersByTimeAsync(0);
    expect(fake.spawns).toHaveLength(1);
    expect(fake.spawns[0]?.child.killed).toBeUndefined(); // not killed before the budget elapses
    await vi.advanceTimersByTimeAsync(TIMEOUT - 1);
    expect(fake.spawns[0]?.child.killed).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(await outcome).toMatchObject({ code: 'E_SOURCE_TIMEOUT', retryable: true });
    expect(fake.spawns[0]?.child.killed).toBe('SIGKILL');
    expect(vi.getTimerCount()).toBe(0);
    expect([...tempDirs()].filter((d) => !before.has(d))).toEqual([]);
  });

  it('9b35237c AC-G26: the timeout is reported by info() as an unavailable source, and a later good query clears it', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { source, fake } = withComms();
    fake.queueBehaviour({ hang: true });
    const outcome = source.listNodes({ limit: 5, signal: signal() }).then(() => undefined, (e: unknown) => e);
    await vi.advanceTimersByTimeAsync(TIMEOUT);
    await outcome;
    const down = await source.info(signal());
    expect(down.health).toMatchObject({ state: 'unavailable', code: 'E_SOURCE_TIMEOUT' });
    vi.useRealTimers(); // the fake answers through setTimeout(0); normal calls need the real clock
    await source.listNodes({ limit: 5, signal: signal() });
    expect((await source.info(signal())).health).toEqual({ state: 'ready' });
  });

  it('9b35237c AC-G26: aborting the signal kills the child, rejects with a GraphSourceError carrying the abort reason and leaves no timer', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const before = tempDirs();
    const { source, fake } = withComms();
    fake.queueBehaviour({ hang: true });
    const ac = new AbortController();
    const outcome = source.listNodes({ limit: 5, signal: ac.signal }).then(() => undefined, (e: unknown) => e);
    await vi.advanceTimersByTimeAsync(0);
    expect(fake.spawns).toHaveLength(1);
    const reason = new Error('client went away');
    ac.abort(reason);
    expect(await outcome).toMatchObject({ code: 'E_SOURCE_TIMEOUT', message: 'query aborted', cause: reason });
    expect(fake.spawns[0]?.child.killed).toBe('SIGKILL');
    expect(vi.getTimerCount()).toBe(0);
    expect([...tempDirs()].filter((d) => !before.has(d))).toEqual([]);
  });

  it('9b35237c AC-G26: an already-aborted signal spawns nothing', async () => {
    const { source, fake } = withComms();
    const ac = new AbortController();
    ac.abort();
    await expect(source.listNodes({ limit: 5, signal: ac.signal })).rejects.toBeDefined();
    await expect(source.overview({ limit: 5, signal: ac.signal })).rejects.toBeDefined();
    await expect(source.info(ac.signal)).rejects.toBeDefined();
    expect(fake.spawns).toHaveLength(0);
  });

  it('9b35237c AC-G26: close() kills in-flight children and the source is usable again afterwards', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { source, fake } = withComms();
    fake.queueBehaviour({ hang: true });
    const outcome = source.listNodes({ limit: 5, signal: signal() }).then(() => undefined, (e: unknown) => e);
    await vi.advanceTimersByTimeAsync(0);
    await source.close();
    await outcome;
    expect(fake.spawns[0]?.child.killed).toBe('SIGKILL');
    expect(vi.getTimerCount()).toBe(0);
    vi.useRealTimers();
    await expect(source.listNodes({ limit: 2, signal: signal() })).resolves.toBeDefined();
    await source.close();
    await source.close(); // idempotent
  });

  it('9b35237c AC-G26: a waiter queued behind the concurrency limit is dropped on abort and the slot is released', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const fake = new FakeGitNexus(buildConformanceGraph({ communities: true }).graph, REPO);
    spawnMock.mockImplementation(fake.spawn);
    const r = runner({ maxConcurrent: 1 });
    fake.queueBehaviour({ hang: true });
    const first = new AbortController();
    const second = new AbortController();
    const p1 = r.run(Q.kindCounts(), first.signal).then(() => undefined, (e: unknown) => e);
    const p2 = r.run(Q.kindCounts(), second.signal).then(() => undefined, (e: unknown) => e);
    await vi.advanceTimersByTimeAsync(0);
    expect(fake.spawns).toHaveLength(1); // the second waits for a slot
    second.abort(new Error('second gone'));
    expect(await p2).toMatchObject({ code: 'E_SOURCE_TIMEOUT', cause: expect.objectContaining({ message: 'second gone' }) });
    expect(fake.spawns).toHaveLength(1);
    first.abort(new Error('first gone'));
    await p1;
    vi.useRealTimers();
    const third = await r.run(Q.kindCounts(), signal());
    expect(third).toContain('row_count');
    expect(fake.spawns).toHaveLength(2); // the aborted waiter never spawned; the freed slot served the third call
  });

  it('9b35237c AC-G26: ENOENT (gitnexus not installed) is E_SOURCE_UNAVAILABLE naming the command', async () => {
    const { source, fake } = withComms();
    fake.queueBehaviour({ spawnError: 'ENOENT' });
    await expect(source.listNodes({ limit: 2, signal: signal() })).rejects.toMatchObject({ code: 'E_SOURCE_UNAVAILABLE', message: expect.stringContaining("'gitnexus' was not found on PATH") });
    expect((await source.info(signal())).health).toMatchObject({ state: 'unavailable', code: 'E_SOURCE_UNAVAILABLE' });
  });

  it('9b35237c AC-G26: spawn throwing synchronously is E_SOURCE_UNAVAILABLE and leaks no temp directory', async () => {
    const before = tempDirs();
    spawnMock.mockImplementation(() => {
      throw new Error('EAGAIN: resource temporarily unavailable');
    });
    await expect(runner().run(Q.kindCounts(), signal())).rejects.toMatchObject({ code: 'E_SOURCE_UNAVAILABLE' });
    expect([...tempDirs()].filter((d) => !before.has(d))).toEqual([]);
  });

  it('9b35237c AC-G26: a non-zero exit with the recorded unknown-repo stderr is E_SOURCE_UNAVAILABLE', async () => {
    const { source, fake } = withComms();
    fake.queueBehaviour({ fail: { code: 1, stderr: recorded('unknown-repo.stderr') } });
    await expect(source.listNodes({ limit: 2, signal: signal() })).rejects.toMatchObject({ code: 'E_SOURCE_UNAVAILABLE', message: expect.stringContaining('nosuchrepo') });
  });

  it('9b35237c AC-G26: a dialect error payload on exit 0 is E_INTERNAL, not an empty result', async () => {
    const { source, fake } = withComms();
    fake.queueBehaviour({ stdout: recorded('binder-error.stdout') });
    await expect(source.listNodes({ limit: 2, signal: signal() })).rejects.toMatchObject({ code: 'E_INTERNAL' });
  });

  it('9b35237c AC-G26: an output larger than the cap is refused rather than read', async () => {
    const fake = new FakeGitNexus(buildConformanceGraph({ communities: true }).graph, REPO);
    spawnMock.mockImplementation(fake.spawn);
    await expect(runner({ maxOutputBytes: 64 }).run(Q.kindCounts(), signal())).rejects.toMatchObject({ code: 'E_INTERNAL', message: expect.stringContaining('limit 64') });
  });

  it('9b35237c AC-G26: an output file that disappears before it is read is E_INTERNAL, not an uncaught exception or a hang', { timeout: 5_000 }, async () => {
    // A process that reaps the temp directory (a tmp cleaner, a crashed sibling) and then exits 0.
    spawnMock.mockImplementation(() => {
      const child = Object.assign(new EventEmitter(), { stderr: new EventEmitter(), kill: () => true });
      setImmediate(() => {
        for (const d of tempDirs()) rmSync(join(privateTmp, d), { recursive: true, force: true });
        child.emit('close', 0, null);
      });
      return child;
    });
    await expect(runner().run(Q.kindCounts(), signal())).rejects.toMatchObject({ code: 'E_INTERNAL', message: expect.stringContaining('cannot read the gitnexus output file') });
  });

  it('9b35237c AC-G26: an unusable temp root is E_INTERNAL before anything is spawned', async () => {
    const saved = process.env['TMPDIR'];
    process.env['TMPDIR'] = join(privateTmp, 'does-not-exist');
    try {
      await expect(runner().run(Q.kindCounts(), signal())).rejects.toMatchObject({ code: 'E_INTERNAL', message: expect.stringContaining('temporary directory') });
    } finally {
      process.env['TMPDIR'] = saved;
    }
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it('9b35237c AC-G26: the temp directory is removed after a successful run too', async () => {
    const before = tempDirs();
    const fake = new FakeGitNexus(buildConformanceGraph({ communities: true }).graph, REPO);
    spawnMock.mockImplementation(fake.spawn);
    await runner().run(Q.kindCounts(), signal());
    expect([...tempDirs()].filter((d) => !before.has(d))).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe('9b35237c AC-G27: communities', () => {
  const ex = buildConformanceGraph({ communities: true }).expect;

  it('9b35237c AC-G27: overview returns one community meta-node per Community, sized by real member counts', async () => {
    const { source } = withComms();
    const w = await source.overview({ limit: 50, signal: signal() });
    expect(w.nodes).toHaveLength(6);
    expect(w.nodes.every((n) => n.kind === 'community' && n.meta !== undefined)).toBe(true);
    const total = w.nodes.reduce((a, n) => a + (n.meta?.memberCount ?? 0), 0);
    expect(total).toBe(199); // node 199 belongs to no community
    for (const n of w.nodes) expect(Object.values(n.meta?.memberKinds ?? {}).reduce((a, b) => a + b, 0)).toBe(n.meta?.memberCount);
    expect(w.edges.length).toBeGreaterThan(0);
    expect(w.edges.every((e) => e.aggregated === true && (e.weight ?? 0) >= 1 && e.source !== e.target)).toBe(true);
    const ids = new Set(w.nodes.map((n) => n.id));
    expect(w.edges.every((e) => ids.has(e.source) && ids.has(e.target))).toBe(true);
  });

  it('9b35237c AC-G27: communityMembers lists real members with communityId and aggregated external edges', async () => {
    const { source } = withComms();
    const w = await source.communityMembers('comm_0', { limit: 200, signal: signal() });
    expect(w.nodes.length).toBeGreaterThan(20);
    expect(w.nodes.every((n) => n.communityId === 'comm_0')).toBe(true);
    expect(w.externalEdges?.length).toBeGreaterThan(0);
    const members = new Set(w.nodes.map((n) => n.id));
    for (const e of w.externalEdges ?? []) {
      expect(e.aggregated).toBe(true);
      expect(members.has(e.source)).toBe(true);
      expect(e.target).toMatch(/^comm_[1-5]$/);
    }
  });

  it('9b35237c AC-G27: no external edge of a members page targets the viewed community, even when members span pages', async () => {
    const { source } = withComms();
    const page1 = await source.communityMembers('comm_0', { limit: 10, signal: signal() });
    expect(page1.next).toBeDefined();
    expect(page1.truncated).toBe(true);
    expect((page1.externalEdges ?? []).every((e) => e.target !== 'comm_0')).toBe(true);
    const page2 = await source.communityMembers('comm_0', { limit: 10, cursor: page1.next as string, signal: signal() });
    expect(new Set(page2.nodes.map((n) => n.id)).size).toBe(page2.nodes.length);
    expect(page2.nodes.some((n) => page1.nodes.some((m) => m.id === n.id))).toBe(false);
    expect((page2.externalEdges ?? []).every((e) => e.target !== 'comm_0')).toBe(true);
  });

  it('9b35237c AC-G27: nodes loaded by node() carry their community and a link to it', async () => {
    const { source } = withComms();
    const d: NodeDetail = await source.node(ex.knownHubId.replace(/,/g, '%2C'), signal());
    expect(d.node.communityId).toBe('comm_0');
    expect(d.related).toEqual([{ label: 'Community comm_0', nodeId: 'comm_0' }]);
  });

  it('9b35237c AC-G27: a community meta-node is itself readable through node()', async () => {
    const { source } = withComms();
    const d = await source.node('comm_3', signal());
    expect(d.node.kind).toBe('community');
    expect(d.node.meta?.memberCount).toBeGreaterThan(0);
  });

  it('9b35237c AC-G27: communityMembers error codes - unknown id, non-community id, source without communities', async () => {
    const withC = withComms();
    await throwsCode(withC.source.communityMembers('comm_99', { limit: 5, signal: signal() }), 'E_NOT_FOUND');
    await throwsCode(withC.source.communityMembers(ex.knownNodeId, { limit: 5, signal: signal() }), 'E_BAD_REQUEST');
    const without = noComms();
    await throwsCode(without.source.communityMembers(ex.knownNodeId, { limit: 5, signal: signal() }), 'E_UNSUPPORTED');
  });

  it('9b35237c AC-G27: a source without communities falls back to a degree-ranked overview and reports the capability off', async () => {
    const { source } = noComms();
    const w = await source.overview({ limit: 20, signal: signal() });
    expect(w.nodes).toHaveLength(20);
    expect(w.nodes.some((n) => n.kind === 'community')).toBe(false);
    expect(w.truncated).toBe(true);
    expect((await source.info(signal())).capabilities).toEqual({ search: true, communities: false, temporal: false });
    const withC = withComms();
    expect((await withC.source.info(signal())).capabilities.communities).toBe(true);
  });

  it('9b35237c AC-G27: community ids and kinds are excluded from schema counts and from listNodes', async () => {
    const { source } = withComms();
    const schema = await source.schema(signal());
    expect(schema.nodeCount).toBe(200);
    expect(schema.kinds.map((k) => k.kind)).not.toContain('Community');
    expect(schema.rels.map((r) => r.rel)).not.toContain('MEMBER_OF');
    await throwsCode(source.listNodes({ kind: 'Community', limit: 5, signal: signal() }), 'E_BAD_REQUEST');
    await throwsCode(source.listNodes({ kind: 'community', limit: 5, signal: signal() }), 'E_BAD_REQUEST');
  });
});

// ---------------------------------------------------------------------------------------------------------------------
function commaGraph(): FakeGraph {
  const kind = 'Weird,Kind';
  const nodes = ['a,1', 'b,2', 'c|3', 'd'].map((id, i) => ({ id: `${kind}:${id}`, kind, name: `n${i},x`, filePath: 'f,g.ts', startLine: i + 1, content: 'x', communities: ['co,0'] }));
  const ids = nodes.map((n) => n.id);
  return {
    nodes,
    communities: [{ id: 'co,0', label: 'Comma, community' }],
    edges: [
      { s: ids[0] as string, t: 'REL,ONE', d: ids[1] as string },
      { s: ids[1] as string, t: 'REL,ONE', d: ids[2] as string },
      { s: ids[2] as string, t: 'PLAIN', d: ids[3] as string },
      { s: ids[3] as string, t: 'REL,TWO', d: ids[0] as string },
    ],
  };
}

function collectEmitted(value: unknown, out: string[] = []): string[] {
  if (Array.isArray(value)) {
    for (const v of value) collectEmitted(v, out);
    return out;
  }
  if (typeof value !== 'object' || value === null) return out;
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (['id', 'kind', 'rel', 'source', 'target', 'anchor', 'nodeId', 'communityId', 'sourceId'].includes(k) && typeof v === 'string') out.push(v);
    if (['byRel', 'memberKinds'].includes(k) && typeof v === 'object' && v !== null) out.push(...Object.keys(v));
    if (k === 'next' && typeof v === 'string') out.push(v);
    collectEmitted(v, out);
  }
  return out;
}

describe('9b35237c AC-G89: no relation name, node kind or node id emitted contains a comma', () => {
  it('9b35237c AC-G89: the conformance fixture (comma id, pipe id) emits no comma anywhere', async () => {
    const { source } = withComms();
    const ex = buildConformanceGraph({ communities: true }).expect;
    const hub = ex.knownHubId.replace(/,/g, '%2C');
    const windows: unknown[] = [
      await source.overview({ limit: 50, signal: signal() }),
      await source.neighbourhood(hub, { depth: 2, direction: 'both', maxNodes: 60, maxPerNode: 8, signal: signal() }),
      await source.communityMembers('comm_0', { limit: 200, signal: signal() }),
      await source.listNodes({ limit: 200, signal: signal() }),
      await source.search({ text: 'sym01', limit: 50, signal: signal() }),
      await source.schema(signal()),
      await source.node(hub, signal()),
      await source.edgesBetween({ fromIds: [hub], toIds: (await source.listNodes({ limit: 100, signal: signal() })).nodes.map((n) => n.id), signal: signal() }),
    ];
    const emitted = windows.flatMap((w) => collectEmitted(w));
    expect(emitted.length).toBeGreaterThan(500);
    expect(emitted.filter((s) => s.includes(','))).toEqual([]);
    expect(emitted.some((s) => s.includes('%2C'))).toBe(true); // the comma id really was emitted, encoded
  });

  it('9b35237c AC-G89: a fixture with commas in kinds, relations, node ids and a community id emits none, and ids round-trip', async () => {
    const { source, fake } = rig(commaGraph());
    const list = await source.listNodes({ limit: 50, signal: signal() });
    expect(list.nodes).toHaveLength(4);
    const schema = await source.schema(signal());
    expect(schema.kinds.map((k) => k.kind)).toEqual(['Weird%2CKind']);
    expect(schema.rels.map((r) => r.rel).sort()).toEqual(['PLAIN', 'REL%2CONE', 'REL%2CTWO']);
    const first = list.nodes[0];
    expect(first).toBeDefined();
    const window = await source.neighbourhood((first as { id: string }).id, { depth: 2, direction: 'both', maxNodes: 10, maxPerNode: 10, signal: signal() });
    const overview: GraphWindow = await source.overview({ limit: 10, signal: signal() });
    const members = await source.communityMembers('co%2C0', { limit: 10, signal: signal() });
    const detail = await source.node((first as { id: string }).id, signal());
    const emitted = [window, overview, members, list, schema, detail].flatMap((w) => collectEmitted(w));
    expect(emitted.length).toBeGreaterThan(30);
    expect(emitted.filter((s) => s.includes(','))).toEqual([]);
    expect(window.edges.map((e) => e.rel)).toEqual(expect.arrayContaining(['REL%2CONE']));
    // the encoded id is accepted back and reaches the index decoded (the real comma, inside one quoted literal)
    expect(fake.queries.some((q) => q.includes('"Weird,Kind:a,1"'))).toBe(true);
    expect(overview.nodes[0]?.id).toBe('co%2C0');
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe('9b35237c AC-G25/AC-G27: info, health, watermark never spawn', () => {
  it('9b35237c AC-G25: info() and watermark() read the registry and spawn nothing', async () => {
    const { source, fake } = withComms();
    const info = await source.info(signal());
    expect(info).toMatchObject({ id: 'code:fixture', flavor: 'gitnexus', readOnly: true, health: { state: 'idle' } });
    expect(info.watermark).toBe('2026-10-28T00:00:00.000Z@abc123');
    expect(await source.watermark(signal())).toBe(info.watermark);
    expect(fake.spawns).toHaveLength(0);
  });

  it('9b35237c AC-G25: the watermark changes iff the registry entry (indexedAt or lastCommit) changes', async () => {
    const { source, registry } = withComms();
    const a = await source.watermark(signal());
    expect(await source.watermark(signal())).toBe(a);
    registry.entries = [{ name: REPO, path: '/fixture', indexedAt: '2026-10-29T00:00:00.000Z', lastCommit: 'abc123', stats: { communities: 6 } }];
    const b = await source.watermark(signal());
    expect(b).not.toBe(a);
    registry.entries = [{ name: REPO, path: '/fixture', indexedAt: '2026-10-29T00:00:00.000Z', lastCommit: 'def456', stats: { communities: 6 } }];
    expect(await source.watermark(signal())).not.toBe(b);
  });

  it('9b35237c AC-G25: health goes idle -> ready after a query -> idle again once idleReleaseMs has passed', async () => {
    const { source, clock } = rig(buildConformanceGraph({ communities: true }).graph, { idleReleaseMs: 5_000 });
    expect((await source.info(signal())).health.state).toBe('idle');
    await source.listNodes({ limit: 2, signal: signal() });
    expect((await source.info(signal())).health.state).toBe('ready');
    clock.now += 4_999;
    expect((await source.info(signal())).health.state).toBe('ready');
    clock.now += 1;
    expect((await source.info(signal())).health.state).toBe('idle');
  });

  it('9b35237c AC-G25: a repository missing from the registry is unavailable with a null watermark and no capabilities', async () => {
    const { source, registry } = withComms();
    registry.entries = [{ name: 'other', path: '/o', indexedAt: 'x', lastCommit: 'y' }];
    const info = await source.info(signal());
    expect(info.health).toMatchObject({ state: 'unavailable', code: 'E_SOURCE_UNAVAILABLE' });
    expect(info.watermark).toBeNull();
    expect(info.capabilities.communities).toBe(false);
    expect(await source.watermark(signal())).toBeNull();
  });

  it.each([
    ['an unreadable registry file', new Error('ENOENT: no such file')],
    ['invalid JSON', '{not json'],
    ['a registry that is not an array', '{"a":1}'],
  ])('9b35237c AC-G25: %s is unavailable, not a thrown error from info()', async (_why, content) => {
    const { source, registry, fake } = withComms();
    registry.entries = content as Rig['registry']['entries'];
    expect((await source.info(signal())).health).toMatchObject({ state: 'unavailable' });
    expect(fake.spawns).toHaveLength(0);
  });

  it('9b35237c AC-G25: with a repo registered under several checkouts the first name match wins, and a path selects its own entry', async () => {
    const entries = [
      { name: 'dup', path: '/one', indexedAt: 'T1', lastCommit: 'c1', stats: { communities: 1 } },
      { name: 'DUP', path: '/two', indexedAt: 'T2', lastCommit: 'c2', stats: { communities: 2 } },
    ];
    const byName = rig(buildConformanceGraph({ communities: true }).graph, { repo: 'dup' });
    byName.registry.entries = entries;
    expect(await byName.source.watermark(signal())).toBe('T1@c1');
    const byPath = rig(buildConformanceGraph({ communities: true }).graph, { repo: '/two' });
    byPath.registry.entries = entries;
    expect(await byPath.source.watermark(signal())).toBe('T2@c2');
  });

  it('9b35237c AC-G25: windows carry the registry watermark read at the same time', async () => {
    const { source } = withComms();
    const w = await source.overview({ limit: 10, signal: signal() });
    expect(w.watermark).toBe('2026-10-28T00:00:00.000Z@abc123');
  });
});

describe('9b35237c AC-G25: documented limits are explicit errors, not silent behaviour', () => {
  it('9b35237c AC-G25: a neighbourhood cursor is rejected because this source mints no stub cursors', async () => {
    const { source, fake } = withComms();
    await throwsCode(source.neighbourhood('Class:src/m0.ts:sym000', { depth: 1, direction: 'both', maxNodes: 10, maxPerNode: 5, cursor: 'abc', signal: signal() }), 'E_BAD_REQUEST');
    expect(fake.spawns).toHaveLength(0);
  });

  it('9b35237c AC-G25: stubs never carry `next`', async () => {
    const { source } = withComms();
    const w = await source.neighbourhood(buildConformanceGraph({ communities: true }).expect.knownHubId.replace(/,/g, '%2C'), { depth: 1, direction: 'both', maxNodes: 5, maxPerNode: 3, signal: signal() });
    expect(w.stubs.length).toBeGreaterThan(0);
    expect(w.stubs.every((s) => s.next === undefined)).toBe(true);
    expect(w.truncated).toBe(true);
  });
});
