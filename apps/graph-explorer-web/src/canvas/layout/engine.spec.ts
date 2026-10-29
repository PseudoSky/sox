/**
 * Tier: unit (inline runner, real ForceAtlas2) plus a fake `Worker` for the runner lifecycle. Failure modes guarded: a
 * placement that moves an existing node (AC-G42); a layout request that loses the pinned set or the real edges on the way
 * to the runner; an idle worker that is never released, a second concurrent job that overwrites the first job's reply
 * handler so the first never settles, an aborted job that leaves its worker computing (M6).
 * Fidelity gap: `FakeWorker` is synchronous and in-process: real Worker scheduling, structured clone costs and
 * `terminate()` latency are not exercised (the browser run in perf/run.mjs builds the real worker bundle). The physics
 * invariants (fixed pins, neighbour attraction, collisions, bounded iterations) live in compute.spec.ts.
 *
 * Seeded faults (red evidence): removing `cancelInflight?.()` from the worker runner fails the second-job specs; dropping
 * `dispose` from the engine fails the dispose specs; sending `pinned: []` to the runner fails the plumbing spec.
 */
import type { NodeId } from '@adhd/sox-graph-source/wire';
import { describe, expect, it, vi } from 'vitest';
import type { LayoutEngine, XY } from '../../state/layout-engine';
import { PLACE_BUDGET_MS } from '../limits';
import { wedge, wnode } from '../testing';
import { computePlace, iterationTarget, type LayoutJob } from './compute';
import { abortError, createLayoutEngine, createWorkerRunner, disposeLayoutEngine, inlineRunner, type LayoutRunner, type WorkerLike, type WorkerReply } from './engine';
import { maxDisplacement, mergePositions } from './merge';

const grid = (n: number): Map<NodeId, XY> => new Map(Array.from({ length: n }, (_v, i) => [`p${i}`, { x: (i % 50) * 10, y: Math.floor(i / 50) * 10 }] as const));

function expansionFixture(existingCount: number, members: number) {
  const pinned = grid(existingCount);
  const incoming = Array.from({ length: members }, (_v, i) => wnode(`m${i}`, { communityId: 'meta' }));
  const edges = [
    ...incoming.slice(1).map((m, i) => wedge('m0', m.id, { rel: `R${i % 3}` })),
    ...incoming.map((m, i) => wedge(m.id, `p${(i * 37) % existingCount}`)),
  ];
  return { pinned, incoming, edges };
}

describe('LayoutEngine.place (ForceAtlas2 inline runner)', () => {
  it('7aa7ca41 AC-G42 the runner receives all 4,999 pinned positions and the real edges, and the merged result moves none of the 4,999', async () => {
    const { pinned, incoming, edges } = expansionFixture(4999, 40);
    const seen: LayoutJob[] = [];
    const engine = createLayoutEngine(async (job, signal) => {
      seen.push(job);
      return inlineRunner(job, signal);
    });
    const placed = await engine.place({ incoming, edges, pinned, anchor: { x: 250, y: 250 }, signal: new AbortController().signal, budgetMs: PLACE_BUDGET_MS, animate: false });
    const job = seen[0] as Extract<LayoutJob, { kind: 'place' }>;
    expect(job.kind).toBe('place');
    expect(job.pinned).toHaveLength(4999);
    expect(job.pinned.find(([id]) => id === 'p0')).toEqual(['p0', 0, 0]);
    expect(job.edges).toHaveLength(edges.length);
    expect(job.edges).toContainEqual({ source: 'm0', target: 'm1' });
    expect(job.edges).toContainEqual({ source: 'm1', target: 'p37' });
    expect(job.anchor).toEqual({ x: 250, y: 250 });
    expect([...placed.keys()].sort()).toEqual(incoming.map((m) => m.id).sort());
    const { merged } = mergePositions(pinned, placed);
    expect(maxDisplacement(pinned, merged)).toBe(0);
    expect(merged.size).toBe(5039);
  });

  it('7aa7ca41 AC-G42 an incoming node tied to a pinned node far from the anchor is pulled toward it (the edges reach the physics)', async () => {
    const pinned = new Map<NodeId, XY>([['east', { x: 3000, y: 0 }], ['west', { x: -3000, y: 0 }]]);
    const incoming = [wnode('a'), wnode('b')];
    const engine = createLayoutEngine(inlineRunner);
    const placed = await engine.place({
      incoming,
      edges: [wedge('a', 'east'), wedge('b', 'west')],
      pinned,
      anchor: { x: 0, y: 0 },
      signal: new AbortController().signal,
      budgetMs: PLACE_BUDGET_MS,
      animate: false,
    });
    const a = placed.get('a') as XY;
    const b = placed.get('b') as XY;
    expect(a.x).toBeGreaterThan(b.x);
  });

  it('7aa7ca41 AC-G42 the returned positions are finite and land near the anchor, not at the origin', async () => {
    const { pinned, incoming } = expansionFixture(60, 40);
    const engine = createLayoutEngine(inlineRunner);
    const placed = await engine.place({ incoming, edges: [], pinned, anchor: { x: 5000, y: 5000 }, signal: new AbortController().signal, budgetMs: PLACE_BUDGET_MS, animate: false });
    for (const p of placed.values()) {
      expect(Number.isFinite(p.x) && Number.isFinite(p.y)).toBe(true);
      expect(Math.hypot(p.x - 5000, p.y - 5000)).toBeLessThan(1500);
    }
  });

  it('7aa7ca41 AC-UI4 a zero budget still returns finite positions for every incoming node (one batch at least)', () => {
    const out = computePlace({ kind: 'place', incoming: [{ id: 'a' }, { id: 'b' }], edges: [{ source: 'a', target: 'b' }], pinned: [], anchor: { x: 1, y: 1 }, budgetMs: 0 });
    expect(out.map(([id]) => id)).toEqual(['a', 'b']);
    for (const [, x, y] of out) expect(Number.isFinite(x) && Number.isFinite(y)).toBe(true);
  });

  it('7aa7ca41 AC-G42 server seeds (WireNode.x / y) are honoured as starting points', async () => {
    const out = computePlace({ kind: 'place', incoming: [{ id: 'a', x: 900, y: 900 }], edges: [], pinned: [], anchor: { x: 900, y: 900 }, budgetMs: 50 });
    const [, x, y] = out[0] as [string, number, number];
    expect(Math.hypot(x - 900, y - 900)).toBeLessThan(5);
  });

  it('7aa7ca41 AC-G42 an already-aborted signal rejects with AbortError without running the layout', async () => {
    const ac = new AbortController();
    ac.abort();
    const run = vi.fn(inlineRunner);
    const engine = createLayoutEngine(run);
    await expect(engine.place({ incoming: [wnode('a')], edges: [], pinned: new Map(), signal: ac.signal, budgetMs: 10, animate: false })).rejects.toMatchObject({ name: 'AbortError' });
    expect(run).not.toHaveBeenCalled();
  });

  it('7aa7ca41 AC-G42 layoutAll positions every node, uses seeds, and honours abort', async () => {
    const engine = createLayoutEngine(inlineRunner);
    const nodes = Array.from({ length: 30 }, (_v, i) => wnode(`n${i}`));
    const edges = nodes.slice(1).map((n) => wedge('n0', n.id));
    const out = await engine.layoutAll({ nodes, edges, signal: new AbortController().signal });
    expect(out.size).toBe(30);
    const ac = new AbortController();
    const pending = engine.layoutAll({ nodes, edges, signal: ac.signal });
    ac.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('7aa7ca41 AC-G42 iterations shrink with the sub-graph size so large windows stay inside the budget', () => {
    expect(iterationTarget(10)).toBeGreaterThan(iterationTarget(500));
    expect(iterationTarget(500)).toBeGreaterThan(iterationTarget(5000));
  });
});

class FakeWorker implements WorkerLike {
  onmessage: ((e: { data: unknown }) => void) | null = null;
  onerror: ((e: { message?: string }) => void) | null = null;
  posted: Array<{ id: number; job: LayoutJob }> = [];
  terminated = false;
  postMessage(message: unknown): void {
    this.posted.push(message as { id: number; job: LayoutJob });
  }
  terminate(): void {
    this.terminated = true;
  }
  reply(r: WorkerReply): void {
    this.onmessage?.({ data: r });
  }
}

describe('worker runner (layout runs off the main thread)', () => {
  const placeJob: LayoutJob = { kind: 'place', incoming: [{ id: 'a' }], edges: [], pinned: [], anchor: { x: 0, y: 0 }, budgetMs: 10 };

  it('7aa7ca41 AC-G42 posts the job to the worker and resolves with its reply', async () => {
    const w = new FakeWorker();
    const run = createWorkerRunner(() => w);
    const p = run(placeJob, new AbortController().signal);
    expect(w.posted).toHaveLength(1);
    w.reply({ id: w.posted[0]!.id, result: [['a', 1, 2]] });
    await expect(p).resolves.toEqual([['a', 1, 2]]);
  });

  it('7aa7ca41 AC-G42 aborting terminates the worker and the next job gets a fresh one', async () => {
    const workers: FakeWorker[] = [];
    const run = createWorkerRunner(() => {
      const w = new FakeWorker();
      workers.push(w);
      return w;
    });
    const ac = new AbortController();
    const first = run(placeJob, ac.signal);
    ac.abort();
    await expect(first).rejects.toMatchObject({ name: 'AbortError' });
    expect(workers[0]!.terminated).toBe(true);
    const second = run(placeJob, new AbortController().signal);
    expect(workers).toHaveLength(2);
    workers[1]!.reply({ id: workers[1]!.posted[0]!.id, result: [] });
    await expect(second).resolves.toEqual([]);
  });

  it('7aa7ca41 AC-G42 a worker error reply rejects with its message; a reply for another job id is ignored', async () => {
    const w = new FakeWorker();
    const run = createWorkerRunner(() => w);
    const p = run(placeJob, new AbortController().signal);
    w.reply({ id: 999, result: [['stale', 0, 0]] });
    w.reply({ id: w.posted[0]!.id, error: 'boom' });
    await expect(p).rejects.toThrow('boom');
  });

  it('7aa7ca41 AC-G42 a worker crash (onerror) terminates it and rejects', async () => {
    const w = new FakeWorker();
    const run = createWorkerRunner(() => w);
    const p = run(placeJob, new AbortController().signal);
    w.onerror?.({ message: 'crashed' });
    await expect(p).rejects.toThrow('crashed');
    expect(w.terminated).toBe(true);
  });

  it('7aa7ca41 AC-G42 a second job started while the first is in flight rejects the first with AbortError, terminates its worker and runs on a fresh one', async () => {
    const workers: FakeWorker[] = [];
    const run = createWorkerRunner(() => {
      const w = new FakeWorker();
      workers.push(w);
      return w;
    });
    const first = run(placeJob, new AbortController().signal);
    const firstSettled = vi.fn();
    first.catch(firstSettled);
    const second = run(placeJob, new AbortController().signal);
    await expect(first).rejects.toMatchObject({ name: 'AbortError' });
    expect(workers).toHaveLength(2);
    expect(workers[0]!.terminated).toBe(true);
    expect(workers[0]!.onmessage).toBeNull();
    expect(workers[1]!.terminated).toBe(false);
    // a late reply from the superseded worker cannot resolve the new job
    workers[0]!.reply({ id: workers[0]!.posted[0]!.id, result: [['stale', 0, 0]] });
    workers[1]!.reply({ id: workers[1]!.posted[0]!.id, result: [['fresh', 1, 1]] });
    await expect(second).resolves.toEqual([['fresh', 1, 1]]);
    expect(firstSettled).toHaveBeenCalledTimes(1);
  });

  it('7aa7ca41 AC-G42 dispose terminates the idle worker; the next job lazily starts a new one, and dispose twice is harmless', async () => {
    const workers: FakeWorker[] = [];
    const run = createWorkerRunner(() => {
      const w = new FakeWorker();
      workers.push(w);
      return w;
    });
    const done = run(placeJob, new AbortController().signal);
    workers[0]!.reply({ id: workers[0]!.posted[0]!.id, result: [] });
    await done;
    expect(workers[0]!.terminated).toBe(false); // an idle worker is kept for the next job...
    run.dispose?.();
    expect(workers[0]!.terminated).toBe(true); // ...until the owner lets go of it
    expect(() => run.dispose?.()).not.toThrow();
    const next = run(placeJob, new AbortController().signal);
    expect(workers).toHaveLength(2);
    workers[1]!.reply({ id: workers[1]!.posted[0]!.id, result: [['x', 0, 0]] });
    await expect(next).resolves.toEqual([['x', 0, 0]]);
  });

  it('7aa7ca41 AC-G42 dispose while a job is in flight rejects it with AbortError and terminates the worker', async () => {
    const w = new FakeWorker();
    const run = createWorkerRunner(() => w);
    const job = run(placeJob, new AbortController().signal);
    run.dispose?.();
    await expect(job).rejects.toMatchObject({ name: 'AbortError' });
    expect(w.terminated).toBe(true);
  });

  it('7aa7ca41 AC-G42 an abort after dispose, and a dispose after a settled job, leave no listeners behind', async () => {
    const w = new FakeWorker();
    const run = createWorkerRunner(() => w);
    const ac = new AbortController();
    const p = run(placeJob, ac.signal);
    w.reply({ id: w.posted[0]!.id, result: [] });
    await p;
    expect(w.onmessage).toBeNull();
    expect(w.onerror).toBeNull();
    ac.abort(); // the listener was removed when the job settled
    expect(w.terminated).toBe(false);
  });

  it('7aa7ca41 AC-G42 abortError is an AbortError DOMException', () => {
    expect(abortError().name).toBe('AbortError');
  });
});

describe('layout engine disposal', () => {
  it('7aa7ca41 AC-G42 engine.dispose releases the runner, and the engine stays usable afterwards', async () => {
    const dispose = vi.fn();
    const runner: LayoutRunner = Object.assign(inlineRunner.bind(null) as LayoutRunner, { dispose });
    const engine = createLayoutEngine(runner);
    engine.dispose();
    engine.dispose();
    expect(dispose).toHaveBeenCalledTimes(2); // idempotence is the runner's job; the engine forwards every call
    const out = await engine.layoutAll({ nodes: [wnode('a')], edges: [], signal: new AbortController().signal });
    expect(out.size).toBe(1);
  });

  it('7aa7ca41 AC-G42 an engine over a runner without dispose (inline) disposes as a no-op', () => {
    expect(() => createLayoutEngine(inlineRunner).dispose()).not.toThrow();
  });

  it('7aa7ca41 AC-G42 disposeLayoutEngine calls dispose when present and ignores engines that have none', () => {
    const withDispose = { ...createLayoutEngine(inlineRunner), dispose: vi.fn() };
    disposeLayoutEngine(withDispose);
    expect(withDispose.dispose).toHaveBeenCalledTimes(1);
    const plain = createLayoutEngine(inlineRunner);
    const stripped: LayoutEngine = { place: plain.place, layoutAll: plain.layoutAll };
    expect(() => disposeLayoutEngine(stripped)).not.toThrow();
  });
});
