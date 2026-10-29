import type { NodeId } from '@adhd/sox-graph-source/wire';
import { describe, expect, it, vi } from 'vitest';
import type { XY } from '../../state/layout-engine';
import { PLACE_BUDGET_MS } from '../limits';
import { wedge, wnode } from '../testing';
import { computePlace, iterationTarget, type LayoutJob } from './compute';
import { abortError, createLayoutEngine, createWorkerRunner, inlineRunner, type WorkerLike, type WorkerReply } from './engine';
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
  it('7aa7ca41 AC-G42 placing 40 members next to 4,999 pinned nodes moves none of the 4,999 (engine + mergePositions)', async () => {
    const { pinned, incoming, edges } = expansionFixture(4999, 40);
    const engine = createLayoutEngine(inlineRunner);
    const placed = await engine.place({ incoming, edges, pinned, anchor: { x: 250, y: 250 }, signal: new AbortController().signal, budgetMs: PLACE_BUDGET_MS, animate: false });
    expect([...placed.keys()].sort()).toEqual(incoming.map((m) => m.id).sort());
    const { merged } = mergePositions(pinned, placed);
    expect(maxDisplacement(pinned, merged)).toBe(0);
    expect(merged.size).toBe(5039);
  });

  it('7aa7ca41 AC-G42 the returned positions are finite and land near the anchor, not at the origin', async () => {
    const { pinned, incoming, edges } = expansionFixture(60, 40);
    const engine = createLayoutEngine(inlineRunner);
    const placed = await engine.place({ incoming, edges: [], pinned, anchor: { x: 5000, y: 5000 }, signal: new AbortController().signal, budgetMs: PLACE_BUDGET_MS, animate: false });
    void edges;
    for (const p of placed.values()) {
      expect(Number.isFinite(p.x) && Number.isFinite(p.y)).toBe(true);
      expect(Math.hypot(p.x - 5000, p.y - 5000)).toBeLessThan(1500);
    }
  });

  it('7aa7ca41 AC-UI4 the incremental layout of one 40-member expansion stays inside its 1,500 ms budget (computational proxy for the worker run)', async () => {
    const { pinned, incoming, edges } = expansionFixture(4999, 40);
    const engine = createLayoutEngine(inlineRunner);
    const t0 = performance.now();
    await engine.place({ incoming, edges, pinned, anchor: { x: 0, y: 0 }, signal: new AbortController().signal, budgetMs: PLACE_BUDGET_MS, animate: false });
    expect(performance.now() - t0).toBeLessThan(PLACE_BUDGET_MS + 500);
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

  it('7aa7ca41 AC-G42 abortError is an AbortError DOMException', () => {
    expect(abortError().name).toBe('AbortError');
  });
});
