/**
 * Failure mode guarded: static-review findings on GitNexusGraphSource (correction bucket g-3c):
 *  - M1  a second JSON.parse failure is dropped without trace;
 *  - M2/m4  a cursor-supplied `after` value reaches a query unvalidated (NUL byte -> spawn throws -> E_SOURCE_UNAVAILABLE ->
 *    info() flips to unavailable; NaN/non-integer -> a malformed query -> E_INTERNAL);
 *  - m1  a timeout/abort kills only the direct pid and leaves grandchildren running;
 *  - m2  maxOutputBytes is checked only after the child exits (a runaway fills the disk until the timeout);
 *  - m3  the busy matcher fires on 'block'/'clock'/'unlock';
 *  - m5  a registry entry without stats.communities makes communityMembers answer E_UNSUPPORTED for a source that has communities;
 *  - nit  a `__proto__` property key is silently dropped from NodeDetail.props.
 * Tier: S (child_process.spawn mocked; the fake answers from an in-memory graph).
 * Gap statement: P/H/X - no real process, signal or process-group semantics run here; m1 was additionally reproduced once
 * against a real shell + grandchild (commit message). Timers are faked, so poll cadence is advanced, not slept.
 * Cites: item 9b35237c, AC-G22, AC-G24, AC-G26, AC-G71, AC-G80.
 *
 * Light risk map:
 *   AC-G22 -> cursor text reaching a query unvalidated; a bad cursor changing info() health; NUL in argv.
 *   AC-G24 -> busy matcher over-matching; parse failure with no recorded cause.
 *   AC-G26 -> grandchild survives a kill; output cap checked late; poll interval leaked on a settle path.
 *   AC-G80 -> communityMembers error code when the registry does not know the community count; the 200-id edgesBetween bound.
 *   AC-G71 -> decision record missing or not naming the CLI transport.
 */
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { MAX_IDS_PER_EDGE_QUERY } from '../../contract/wire';
import { encodeCursor } from '../../window';
import { FakeGitNexus, buildConformanceGraph } from './fake-gitnexus';
import type { FakeGraph } from './fake-gitnexus';
import { createGitNexusGraphSource } from './index';
import type { GitNexusGraphSource } from './index';
import { mapQueryError, parseCliOutput } from './parse';
import { Q } from './queries';
import { CypherRunner } from './runner';

const { spawnMock } = vi.hoisted(() => ({ spawnMock: vi.fn() }));
vi.mock('node:child_process', () => ({ spawn: spawnMock }));

const REPO = 'fixture';
const TIMEOUT = 10_000;
const signal = (): AbortSignal => new AbortController().signal;
const realTmp = process.env['TMPDIR'];
let privateTmp = '';
const tempDirs = (): Set<string> => new Set(readdirSync(privateTmp).filter((n) => n.startsWith('sox-gx-')));
beforeAll(() => {
  privateTmp = mkdtempSync(join(tmpdir(), 'g3c-review-spec-'));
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
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

interface Rig {
  source: GitNexusGraphSource;
  fake: FakeGitNexus;
  registry: { entries: unknown[] };
}

/** Spawn as node really behaves: an argv element holding a NUL byte throws ERR_INVALID_ARG_VALUE synchronously. */
function nodeLikeSpawn(fake: FakeGitNexus): typeof fake.spawn {
  return ((command: string, args: readonly string[], options: { stdio?: unknown; shell?: unknown }) => {
    if (args.some((a) => a.includes('\u0000'))) {
      throw Object.assign(new TypeError("The argument 'args[3]' must be a string without null bytes."), { code: 'ERR_INVALID_ARG_VALUE' });
    }
    return fake.spawn(command, args, options);
  }) as typeof fake.spawn;
}

function rig(graph: FakeGraph, stats: { communities?: number } | 'absent' = { communities: graph.communities.length }): Rig {
  const fake = new FakeGitNexus(graph, REPO);
  spawnMock.mockImplementation(nodeLikeSpawn(fake));
  const registry: Rig['registry'] = {
    entries: [{ name: REPO, path: '/fixture', indexedAt: '2026-10-28T00:00:00.000Z', lastCommit: 'abc123', ...(stats === 'absent' ? {} : { stats }) }],
  };
  const source = createGitNexusGraphSource({
    id: 'code:fixture',
    label: 'fixture',
    repo: REPO,
    idleReleaseMs: 30_000,
    queryTimeoutMs: TIMEOUT,
    registryPath: '/fake/registry.json',
    readText: async () => JSON.stringify(registry.entries),
  }) as GitNexusGraphSource;
  return { source, fake, registry };
}
const withComms = (stats?: { communities?: number } | 'absent'): Rig => rig(buildConformanceGraph({ communities: true }).graph, stats);
const noComms = (): Rig => rig(buildConformanceGraph({ communities: false }).graph);
const expectBadRequestAndHealthy = async (r: Rig, p: Promise<unknown>): Promise<void> => {
  await expect(p).rejects.toMatchObject({ code: 'E_BAD_REQUEST' });
  expect(r.fake.spawns).toHaveLength(0);
  expect((await r.source.info(signal())).health).toEqual({ state: 'idle' });
};
/** The no-community overview first runs one community probe; the bad cursor must stop everything after it. */
const expectBadOverviewCursor = async (r: Rig, p: Promise<unknown>): Promise<void> => {
  await expect(p).rejects.toMatchObject({ code: 'E_BAD_REQUEST' });
  expect(r.fake.queries.filter((q) => q.includes('deg DESC') || q.includes('\u0000'))).toEqual([]);
  expect((await r.source.info(signal())).health.state).not.toBe('unavailable');
};

/** A child whose stdout file already holds `stdout` (written synchronously, as the fake does) and which then never exits on its own. */
function hangingChild(stdout: string, pid: number | undefined = undefined) {
  return (_cmd: string, _args: readonly string[], options: { stdio?: unknown }) => {
    const fd = (options.stdio as unknown[])[1];
    if (typeof fd === 'number' && stdout !== '') writeSync(fd, stdout);
    const child = Object.assign(new EventEmitter(), {
      pid,
      stderr: new EventEmitter(),
      killed: [] as string[],
      kill(sig: string) {
        child.killed.push(sig);
        setImmediate(() => child.emit('close', null, sig));
        return true;
      },
    });
    return child;
  };
}

// ---------------------------------------------------------------------------------------------------------------------
describe('9b35237c AC-G24: parse failures keep every recorded cause (M1)', () => {
  it('9b35237c AC-G24: when both JSON.parse attempts fail, the second error is the cause and the first is named in the message', () => {
    let thrown: unknown;
    try {
      parseCliOutput('Loaded 3 plugins\n{"markdown": "| r |');
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toMatchObject({ code: 'E_INTERNAL', message: expect.stringContaining('whole document: Unexpected token') });
    const cause = (thrown as { cause?: unknown }).cause;
    expect(cause).toBeInstanceOf(SyntaxError);
    // the cause is the failure to parse the document from its start, not the failure on the log line
    expect((cause as Error).message).not.toContain('Loaded');
    expect((cause as Error).message).toMatch(/Unterminated|Unexpected end|Expected/);
  });

  it('9b35237c AC-G24: with no document start to retry, the single parse error is the cause', () => {
    let thrown: unknown;
    try {
      parseCliOutput('not json at all');
    } catch (e) {
      thrown = e;
    }
    expect((thrown as { cause?: unknown }).cause).toBeInstanceOf(SyntaxError);
  });
});

describe('9b35237c AC-G24: the busy matcher matches words, not substrings (m3)', () => {
  it.each(['block size mismatch in page 4', 'clock skew detected', 'unlock failed: handle closed', 'deadlock-free path', 'blocked_by edge missing'])(
    '9b35237c AC-G24: %j is not E_SOURCE_BUSY',
    (message) => {
      expect(mapQueryError(message).code).toBe('E_INTERNAL');
    },
  );

  it.each(['database is locked', 'IO exception: Could not set lock on file', 'resource busy', 'Resource is in use', 'held by another process', 'Database LOCKED'])(
    '9b35237c AC-G24: %j is still E_SOURCE_BUSY',
    (message) => {
      expect(mapQueryError(message).code).toBe('E_SOURCE_BUSY');
    },
  );
});

// ---------------------------------------------------------------------------------------------------------------------
describe('9b35237c AC-G22: cursor-supplied values are validated before a query exists (M2, m4)', () => {
  it('9b35237c AC-G22: a NUL byte in a listNodes cursor is E_BAD_REQUEST, nothing is spawned and info() stays healthy', async () => {
    const r = withComms();
    const cursor = encodeCursor({ kind: 'list:*', after: ['Function:a\u0000b'] });
    await expectBadRequestAndHealthy(r, r.source.listNodes({ limit: 5, cursor, signal: signal() }));
  });

  it('9b35237c AC-G22: a NUL byte in a search cursor id is E_BAD_REQUEST, nothing is spawned and info() stays healthy', async () => {
    const r = withComms();
    const cursor = encodeCursor({ kind: 'search:sym:', after: [2, 'Function:a\u0000b'] });
    await expectBadRequestAndHealthy(r, r.source.search({ text: 'sym', limit: 5, cursor, signal: signal() }));
  });

  it('9b35237c AC-G22: a NUL byte in a no-community overview cursor is E_BAD_REQUEST, nothing is spawned and info() stays healthy', async () => {
    const r = noComms();
    const cursor = encodeCursor({ kind: 'overview:top', after: [3, 'Function:a\u0000b'] });
    await expectBadOverviewCursor(r, r.source.overview({ limit: 5, cursor, signal: signal() }));
  });

  it.each([
    ['a control character', ['Function:a\u0007b']],
    ['an empty id', ['']],
    ['an id past the length bound', ['x'.repeat(2000)]],
    ['a number instead of an id', [7]],
    ['no id at all', []],
    ['a trailing extra element', ['Function:a', 'extra']],
  ])('9b35237c AC-G22: a listNodes cursor holding %s is E_BAD_REQUEST before any spawn', async (_why, after) => {
    const r = withComms();
    await expectBadRequestAndHealthy(r, r.source.listNodes({ limit: 5, cursor: encodeCursor({ kind: 'list:*', after }), signal: signal() }));
  });

  it.each([
    ['a non-numeric score', ['abc', 'Function:a']],
    ['a fractional score', [1.5, 'Function:a']],
    ['a negative score', [-1, 'Function:a']],
    ['a numeric string score', ['2', 'Function:a']],
    ['a missing id', [2]],
    ['a numeric id', [2, 9]],
  ])('9b35237c AC-G22: a search cursor holding %s is E_BAD_REQUEST, never a malformed query (m4)', async (_why, after) => {
    const r = withComms();
    await expectBadRequestAndHealthy(r, r.source.search({ text: 'sym', limit: 5, cursor: encodeCursor({ kind: 'search:sym:', after }), signal: signal() }));
  });

  it.each([
    ['a non-numeric degree (Number() would give NaN)', ['abc', 'Function:a']],
    ['a fractional degree', [2.5, 'Function:a']],
    ['a negative degree', [-3, 'Function:a']],
    ['a missing id (String(undefined) would be sent)', [4]],
    ['a numeric id', [4, 12]],
  ])('9b35237c AC-G22: a no-community overview cursor holding %s is E_BAD_REQUEST, not E_INTERNAL (m4)', async (_why, after) => {
    const r = noComms();
    await expectBadOverviewCursor(r, r.source.overview({ limit: 5, cursor: encodeCursor({ kind: 'overview:top', after }), signal: signal() }));
  });

  it('9b35237c AC-G22: genuine cursors still page the whole fixture (validation does not over-block ids with quotes, pipes or commas)', async () => {
    const r = noComms();
    const seen = new Set<string>();
    let cursor: string | undefined;
    for (let i = 0; i < 40; i += 1) {
      const page = await r.source.listNodes({ limit: 50, ...(cursor === undefined ? {} : { cursor }), signal: signal() });
      for (const n of page.nodes) seen.add(n.id);
      cursor = page.next;
      if (cursor === undefined) break;
    }
    expect(seen.size).toBe(200);
    let search: string | undefined;
    let hits = 0;
    do {
      const page = await r.source.search({ text: 'sym', limit: 20, ...(search === undefined ? {} : { cursor: search }), signal: signal() });
      hits += page.hits.length;
      search = page.next;
    } while (search !== undefined && hits < 400);
    expect(hits).toBeGreaterThan(20);
    const first = await r.source.overview({ limit: 10, signal: signal() });
    expect(first.next).toBeDefined();
    const second = await r.source.overview({ limit: 10, cursor: first.next as string, signal: signal() });
    expect(second.nodes).toHaveLength(10);
  });

  it('9b35237c AC-G22: the runner itself refuses a query holding a NUL byte as E_BAD_REQUEST, without spawning or counting it', async () => {
    const before = tempDirs();
    const runner = new CypherRunner({ command: 'gitnexus', repo: REPO, timeoutMs: TIMEOUT, maxConcurrent: 1, maxOutputBytes: 1 << 20 });
    await expect(runner.run('MATCH (n) WHERE n.id = "a\u0000b" RETURN n', signal())).rejects.toMatchObject({ code: 'E_BAD_REQUEST' });
    expect(spawnMock).not.toHaveBeenCalled();
    expect(runner.queryCount).toBe(0);
    expect([...tempDirs()].filter((d) => !before.has(d))).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe('9b35237c AC-G26: the whole process group is killed (m1)', () => {
  const runner = (): CypherRunner => new CypherRunner({ command: 'gitnexus', repo: REPO, timeoutMs: TIMEOUT, maxConcurrent: 1, maxOutputBytes: 1 << 20 });

  it('9b35237c AC-G26: spawn is detached (own process group) and still shell:false', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    spawnMock.mockImplementation(hangingChild('', 4242));
    vi.spyOn(process, 'kill').mockImplementation(() => true);
    const ac = new AbortController();
    const outcome = runner().run(Q.kindCounts(), ac.signal).then(() => undefined, (e: unknown) => e);
    await vi.advanceTimersByTimeAsync(0);
    const options = spawnMock.mock.calls[0]?.[2] as { detached?: unknown; shell?: unknown };
    expect(options.detached).toBe(true);
    expect(options.shell).toBe(false);
    ac.abort();
    await outcome;
  });

  it('9b35237c AC-G26: a timeout SIGKILLs the group (negative pid), not just the direct child', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    spawnMock.mockImplementation(hangingChild('', 4242));
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => true);
    const outcome = runner().run(Q.kindCounts(), signal()).then(() => undefined, (e: unknown) => e);
    await vi.advanceTimersByTimeAsync(TIMEOUT);
    expect(await outcome).toMatchObject({ code: 'E_SOURCE_TIMEOUT' });
    expect(kill).toHaveBeenCalledWith(-4242, 'SIGKILL');
  });

  it('9b35237c AC-G26: an abort SIGKILLs the group', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    spawnMock.mockImplementation(hangingChild('', 4243));
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => true);
    const ac = new AbortController();
    const outcome = runner().run(Q.kindCounts(), ac.signal).then(() => undefined, (e: unknown) => e);
    await vi.advanceTimersByTimeAsync(0);
    ac.abort();
    expect(await outcome).toMatchObject({ code: 'E_SOURCE_TIMEOUT', message: 'query aborted' });
    expect(kill).toHaveBeenCalledWith(-4243, 'SIGKILL');
  });

  it('9b35237c AC-G26: when the group kill throws (ESRCH/EPERM) the direct child is killed instead', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let child: ReturnType<ReturnType<typeof hangingChild>> | undefined;
    spawnMock.mockImplementation((...a: Parameters<ReturnType<typeof hangingChild>>) => (child = hangingChild('', 4244)(...a)));
    vi.spyOn(process, 'kill').mockImplementation(() => {
      throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' });
    });
    const outcome = runner().run(Q.kindCounts(), signal()).then(() => undefined, (e: unknown) => e);
    await vi.advanceTimersByTimeAsync(TIMEOUT);
    expect(await outcome).toMatchObject({ code: 'E_SOURCE_TIMEOUT' });
    expect(child?.killed).toEqual(['SIGKILL']);
  });

  it('9b35237c AC-G26: with no pid the direct child is killed and process.kill is never called', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let child: ReturnType<ReturnType<typeof hangingChild>> | undefined;
    spawnMock.mockImplementation((...a: Parameters<ReturnType<typeof hangingChild>>) => (child = hangingChild('', undefined)(...a)));
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => true);
    const outcome = runner().run(Q.kindCounts(), signal()).then(() => undefined, (e: unknown) => e);
    await vi.advanceTimersByTimeAsync(TIMEOUT);
    await outcome;
    expect(kill).not.toHaveBeenCalled();
    expect(child?.killed).toEqual(['SIGKILL']);
  });

  it('9b35237c AC-G26: killing is idempotent - an abort after the timeout has settled kills nothing more', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    spawnMock.mockImplementation(hangingChild('', 4245));
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => true);
    const ac = new AbortController();
    const outcome = runner().run(Q.kindCounts(), ac.signal).then(() => undefined, (e: unknown) => e);
    await vi.advanceTimersByTimeAsync(TIMEOUT);
    await outcome;
    ac.abort();
    await vi.advanceTimersByTimeAsync(10);
    expect(kill).toHaveBeenCalledTimes(1);
  });

  it('9b35237c AC-G26: a child that exits normally is never group-killed', async () => {
    const fake = new FakeGitNexus(buildConformanceGraph({ communities: true }).graph, REPO);
    spawnMock.mockImplementation(fake.spawn);
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => true);
    await runner().run(Q.kindCounts(), signal());
    expect(kill).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe('9b35237c AC-G26: maxOutputBytes is enforced while the child runs (m2)', () => {
  const BIG = 'x'.repeat(200);
  const FAKE_ALL = ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] as const;
  const runner = (over: { maxOutputBytes?: number } = {}): CypherRunner =>
    new CypherRunner({ command: 'gitnexus', repo: REPO, timeoutMs: TIMEOUT, maxConcurrent: 1, maxOutputBytes: 64, ...over });

  it('9b35237c AC-G26: a runaway child is killed and refused as soon as the file passes the cap, long before the timeout', async () => {
    vi.useFakeTimers({ toFake: [...FAKE_ALL] });
    const before = tempDirs();
    let child: ReturnType<ReturnType<typeof hangingChild>> | undefined;
    spawnMock.mockImplementation((...a: Parameters<ReturnType<typeof hangingChild>>) => (child = hangingChild(BIG, 5151)(...a)));
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => true);
    const outcome = runner().run(Q.kindCounts(), signal()).then(() => undefined, (e: unknown) => e);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await outcome).toMatchObject({ code: 'E_INTERNAL', message: expect.stringContaining('limit 64') });
    expect(kill).toHaveBeenCalledWith(-5151, 'SIGKILL');
    expect(child).toBeDefined();
    expect(vi.getTimerCount()).toBe(0);
    expect([...tempDirs()].filter((d) => !before.has(d))).toEqual([]);
  });

  it('9b35237c AC-G26: the poll interval is cleared on every settle path (timeout, abort, spawn error, exit)', async () => {
    vi.useFakeTimers({ toFake: [...FAKE_ALL] });
    vi.spyOn(process, 'kill').mockImplementation(() => true);
    // timeout
    spawnMock.mockImplementation(hangingChild('', 6001));
    const t = runner({ maxOutputBytes: 1 << 20 }).run(Q.kindCounts(), signal()).then(() => undefined, (e: unknown) => e);
    await vi.advanceTimersByTimeAsync(TIMEOUT);
    expect(await t).toMatchObject({ code: 'E_SOURCE_TIMEOUT' });
    expect(vi.getTimerCount()).toBe(0);
    // abort
    spawnMock.mockImplementation(hangingChild('', 6002));
    const ac = new AbortController();
    const a = runner({ maxOutputBytes: 1 << 20 }).run(Q.kindCounts(), ac.signal).then(() => undefined, (e: unknown) => e);
    await vi.advanceTimersByTimeAsync(0);
    ac.abort();
    await a;
    expect(vi.getTimerCount()).toBe(0);
    // spawn error event
    spawnMock.mockImplementation(() => {
      const child = Object.assign(new EventEmitter(), { stderr: new EventEmitter(), kill: () => true, pid: undefined });
      setImmediate(() => child.emit('error', Object.assign(new Error('spawn gitnexus ENOENT'), { code: 'ENOENT' })));
      return child;
    });
    const e = runner({ maxOutputBytes: 1 << 20 }).run(Q.kindCounts(), signal()).then(() => undefined, (x: unknown) => x);
    await vi.advanceTimersByTimeAsync(10);
    expect(await e).toMatchObject({ code: 'E_SOURCE_UNAVAILABLE' });
    expect(vi.getTimerCount()).toBe(0);
    // normal exit
    const fake = new FakeGitNexus(buildConformanceGraph({ communities: true }).graph, REPO);
    spawnMock.mockImplementation(fake.spawn);
    const ok = runner({ maxOutputBytes: 1 << 20 }).run(Q.kindCounts(), signal());
    await vi.advanceTimersByTimeAsync(10);
    expect(await ok).toContain('row_count');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('9b35237c AC-G26: output under the cap is returned untouched and the poll never kills it', async () => {
    vi.useFakeTimers({ toFake: [...FAKE_ALL] });
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => true);
    const fake = new FakeGitNexus(buildConformanceGraph({ communities: true }).graph, REPO);
    spawnMock.mockImplementation(fake.spawn);
    const ok = runner({ maxOutputBytes: 1 << 20 }).run(Q.kindCounts(), signal());
    await vi.advanceTimersByTimeAsync(10);
    expect(JSON.parse(await ok)).toMatchObject({ row_count: expect.any(Number) });
    expect(kill).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe('9b35237c AC-G80: communityMembers on a registry that does not know the community count (m5)', () => {
  const ex = buildConformanceGraph({ communities: true }).expect;

  it('9b35237c AC-G80: a registry entry without stats.communities answers E_BAD_REQUEST for a non-community node, not E_UNSUPPORTED', async () => {
    const r = withComms('absent');
    await expect(r.source.communityMembers(ex.knownNodeId, { limit: 5, signal: signal() })).rejects.toMatchObject({ code: 'E_BAD_REQUEST' });
  });

  it('9b35237c AC-G80: a stats object without communities behaves the same', async () => {
    const r = withComms({});
    await expect(r.source.communityMembers(ex.knownNodeId, { limit: 5, signal: signal() })).rejects.toMatchObject({ code: 'E_BAD_REQUEST' });
  });

  it('9b35237c AC-G80: a registry that says 0 communities is still E_UNSUPPORTED', async () => {
    const r = withComms({ communities: 0 });
    await expect(r.source.communityMembers(ex.knownNodeId, { limit: 5, signal: signal() })).rejects.toMatchObject({ code: 'E_UNSUPPORTED' });
  });

  it('9b35237c AC-G80: an unknown community count still serves a real community and reports the capability off (it cannot be proven without a spawn)', async () => {
    const r = withComms('absent');
    const w = await r.source.communityMembers('comm_0', { limit: 5, signal: signal() });
    expect(w.nodes.length).toBeGreaterThan(0);
    expect((await r.source.info(signal())).capabilities.communities).toBe(false);
  });

  it('9b35237c AC-G80: edgesBetween rejects more than the id bound per side before any spawn', async () => {
    const r = withComms();
    const ids = Array.from({ length: MAX_IDS_PER_EDGE_QUERY + 1 }, (_v, i) => `Function:src/m${i}.ts:s${i}`);
    await expect(r.source.edgesBetween({ fromIds: ids, toIds: ['a'], signal: signal() })).rejects.toMatchObject({ code: 'E_BAD_REQUEST' });
    await expect(r.source.edgesBetween({ fromIds: ['a'], toIds: ids, signal: signal() })).rejects.toMatchObject({ code: 'E_BAD_REQUEST' });
    expect(MAX_IDS_PER_EDGE_QUERY).toBe(200);
    expect(r.fake.spawns).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe('9b35237c AC-G22: node property bags keep a __proto__ key as data (nit)', () => {
  it('9b35237c AC-G22: a nested property named __proto__ is an own data property, never the prototype; a top-level one is skipped like every _-prefixed key', async () => {
    const fake = new FakeGitNexus(buildConformanceGraph({ communities: true }).graph, REPO);
    const cell =
      '{"k":"Function","cid":null,"bag":{"id":"Function:a:b","name":"n","filePath":"f.ts","startLine":1,"__proto__":"top","note":"kept","meta":{"__proto__":"evil","ok":1}}}';
    const bagStdout = JSON.stringify({ markdown: `| r |\n| --- |\n| ${cell} |`, row_count: 1 });
    spawnMock.mockImplementation((cmd: string, args: readonly string[], options: { stdio?: unknown; shell?: unknown }) =>
      (args[3] ?? '').includes('bag: n') ? closing(options, bagStdout) : fake.spawn(cmd, args, options),
    );
    const source = createGitNexusGraphSource({
      id: 'code:fixture',
      label: 'fixture',
      repo: REPO,
      idleReleaseMs: 1,
      queryTimeoutMs: TIMEOUT,
      registryPath: '/fake/registry.json',
      readText: async () => JSON.stringify([{ name: REPO, path: '/f', indexedAt: 'x', lastCommit: 'y', stats: { communities: 6 } }]),
    });
    const detail = await source.node('Function:a:b', signal());
    const meta = detail.props['meta'] as Record<string, unknown>;
    expect(Object.getOwnPropertyDescriptor(meta, '__proto__')?.value).toBe('evil');
    expect(meta['ok']).toBe(1);
    expect(Object.getPrototypeOf(meta)).toBe(Object.prototype);
    expect(Object.prototype.hasOwnProperty.call(detail.props, '__proto__')).toBe(false);
    expect(detail.props['note']).toBe('kept');
  });
});

/** A child that has written `stdout` into its output file and exits 0 on the next turn. */
function closing(options: { stdio?: unknown }, stdout: string) {
  const fd = (options.stdio as unknown[])[1];
  if (typeof fd === 'number') writeSync(fd, stdout);
  const child = new EventEmitter() as EventEmitter & { stderr: EventEmitter; kill: () => boolean };
  child.stderr = new EventEmitter();
  child.kill = () => true;
  setImmediate(() => child.emit('close', 0, null));
  return child;
}

// ---------------------------------------------------------------------------------------------------------------------
describe('9b35237c AC-G71: transport decision record', () => {
  const doc = join(__dirname, '..', '..', '..', '..', '..', 'docs', 'design', 'graph-explorer', 'DECISION-OD3-gitnexus-transport.md');

  it('9b35237c AC-G71: the OD-3 decision record exists and states the v1 transport is the CLI with a measured per-call latency', () => {
    expect(existsSync(doc)).toBe(true);
    const text = readFileSync(doc, 'utf8');
    expect(text).toMatch(/\*\*v1 uses the CLI:/);
    expect(text).toContain("spawn('gitnexus', ['cypher','-r',<repo>,<query>], {shell:false})");
    expect(text).toMatch(/Measured latency \(AC-G71\)/);
    expect(text).toMatch(/\d+(?:\.\d+)? ?(?:ms|s)\b/);
  });
});
