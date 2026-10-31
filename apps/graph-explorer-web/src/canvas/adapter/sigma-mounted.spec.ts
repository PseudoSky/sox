/**
 * Tier: unit against a FAKE sigma (`vi.mock('sigma')`), mounted for real through `createSigmaAdapter().mount(...)`.
 * Failure modes guarded: hull polygons stale after a drag / `setPositions` (L12); a WebGL context leaked by every mount's
 * support probe (L13); the hovered-node label breaking the label budget (L14); `removeNodes` scanning every edge per removed
 * node (L15); an edge to a not-yet-present node being dropped for good, and a re-added node keeping a stale overlay
 * decoration (L16); every selection delta recomputing all hulls (M9) and every overlay frame re-padding / re-parsing them
 * (M10); one `getBoundingClientRect` per projected point (M10); keyboard focus moving off screen with nothing panning (M5).
 * Fidelity gap: the fake has no WebGL, no real projection (viewport = graph coordinates unless a spec overrides it) and no
 * render loop; it records calls. Anything that depends on sigma's real behaviour (draw output, framing, event timing, fps)
 * is measured in a real Chrome by the tier-P run (`node src/canvas/perf/run.mjs`), not here.
 *
 * Seeded faults (red evidence): `webgl2Available` without `loseContext` fails L13; the edge scan in `removeNodes` fails L15;
 * dropping the pending-edge retry fails L16; recomputing hulls on every `apply` fails M9; dropping the overlay cache fails
 * M10; `setPositions` without `refreshHullsFor` fails L12.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CameraState } from '../../state/types';
import type { createSigmaAdapter as CreateSigmaAdapter, SIGMA_CAPABILITIES as Capabilities } from './sigma';
import type { RenderEdge, RenderHull, RenderNode, RendererAdapter, RendererEvents } from './types';
import { CONTRACT_THEME, noopEvents } from './contract';

type Handler = (payload?: unknown) => void;

const fake = await vi.hoisted(async () => {
  class FakeCamera {
    state = { x: 0.5, y: 0.5, ratio: 1, angle: 0 };
    handlers = new Map<string, Set<(s: unknown) => void>>();
    setCalls: unknown[] = [];
    animateCalls: unknown[] = [];
    on(e: string, f: (s: unknown) => void): void {
      const set = this.handlers.get(e) ?? new Set();
      set.add(f);
      this.handlers.set(e, set);
    }
    off(e: string, f: (s: unknown) => void): void {
      this.handlers.get(e)?.delete(f);
    }
    getState(): typeof this.state {
      return { ...this.state };
    }
    setState(s: Partial<typeof this.state>): void {
      this.setCalls.push(s);
      this.state = { ...this.state, ...s };
    }
    animate(s: Partial<typeof this.state>, o: unknown): Promise<void> {
      this.animateCalls.push([s, o]);
      this.state = { ...this.state, ...s };
      return Promise.resolve();
    }
    cancelAnimation(): void {}
  }
  class FakeSigma {
    static instances: FakeSigma[] = [];
    handlers = new Map<string, Handler[]>();
    camera = new FakeCamera();
    overlay: HTMLCanvasElement | null = null;
    renders = 0;
    refreshes = 0;
    viewport: (p: { x: number; y: number }) => { x: number; y: number } = (p) => ({ x: p.x, y: p.y });
    viewportCalls = 0;
    dims = { width: 800, height: 600 };
    killed = false;
    constructor(
      public graph: unknown,
      public el: HTMLElement,
      public opts: { settings: Record<string, unknown>; styles: { nodes: Record<string, unknown> } },
    ) {
      FakeSigma.instances.push(this);
    }
    createCanvas(id: string): HTMLCanvasElement {
      const c = document.createElement('canvas');
      c.id = id;
      this.overlay = c;
      return c;
    }
    on(e: string, f: Handler): void {
      this.handlers.set(e, [...(this.handlers.get(e) ?? []), f]);
    }
    fire(e: string, payload?: unknown): void {
      for (const f of this.handlers.get(e) ?? []) f(payload);
    }
    getCamera(): FakeCamera {
      return this.camera;
    }
    getDimensions(): { width: number; height: number } {
      return this.dims;
    }
    graphToViewport(p: { x: number; y: number }): { x: number; y: number } {
      this.viewportCalls++;
      return this.viewport(p);
    }
    graphToFramedGraph(p: { x: number; y: number }): { x: number; y: number } {
      return { x: p.x / 1000, y: p.y / 1000 };
    }
    scaleSize(n: number): number {
      return n;
    }
    scheduleRender(): void {
      this.renders++;
    }
    refresh(): void {
      this.refreshes++;
    }
    kill(): void {
      this.killed = true;
    }
  }
  const lose = { calls: 0 };
  return { FakeSigma, FakeCamera, lose };
});

vi.mock('sigma', () => ({ default: fake.FakeSigma }));
vi.mock('sigma/rendering', () => ({
  extremityArrow: () => ({}),
  layerFill: () => ({}),
  pathLine: () => ({}),
  sdfCircle: () => ({}),
  sdfDiamond: () => ({}),
  sdfSquare: () => ({}),
  sdfTriangle: () => ({}),
}));
const geometry = vi.hoisted(() => ({ convexHull: vi.fn(), padPolygon: vi.fn() }));
vi.mock('./geometry', async (importOriginal) => {
  const real = await importOriginal<typeof import('./geometry')>();
  geometry.convexHull.mockImplementation(real.convexHull);
  geometry.padPolygon.mockImplementation(real.padPolygon);
  return { ...real, convexHull: geometry.convexHull, padPolygon: geometry.padPolygon };
});

const { createSigmaAdapter, SIGMA_CAPABILITIES } = (await import('./sigma')) as { createSigmaAdapter: typeof CreateSigmaAdapter; SIGMA_CAPABILITIES: typeof Capabilities };

const node = (id: string, x: number, y: number, over: Partial<RenderNode> = {}): RenderNode => ({
  id, x, y, size: 6, colorSlot: 0, shape: 'circle', label: null, meta: false, state: 'default', expired: false, pinned: false, ...over,
});
const edge = (id: string, source: string, target: string): RenderEdge => ({
  id, source, target, colorSlot: 1, width: 1, dashed: false, arrow: false, hidden: false, dimmed: false,
});
const hull = (id: string, memberIds: string[]): RenderHull => ({ id, label: `${id} - ${memberIds.length} members`, slot: 0, memberIds });

interface Rec {
  fn: string;
  args: unknown[];
}
let drawn: Rec[] = [];

/** A 2D context that records every call; WebGL2 probe contexts count `loseContext`. */
function stubCanvasContexts(opts: { webgl2?: boolean; loseExtension?: boolean } = {}): void {
  const webgl2 = opts.webgl2 ?? true;
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (this: HTMLCanvasElement, kind: string) {
    if (kind === 'webgl2') {
      if (!webgl2) return null;
      return {
        getExtension: (name: string) => (name === 'WEBGL_lose_context' && opts.loseExtension !== false ? { loseContext: () => void fake.lose.calls++ } : null),
      } as unknown as RenderingContext;
    }
    if (kind !== '2d') return null;
    const target: Record<string, unknown> = {};
    const ctx = new Proxy(target, {
      get(t, prop: string) {
        if (prop in t) return t[prop];
        return (...args: unknown[]) => {
          drawn.push({ fn: prop, args });
        };
      },
      set(t, prop: string, value: unknown) {
        t[prop] = value;
        return true;
      },
    });
    return ctx as unknown as CanvasRenderingContext2D;
  } as never);
}

let adapter: RendererAdapter;
let sigma: InstanceType<typeof fake.FakeSigma>;
let el: HTMLElement;
let events: RendererEvents;

function mount(over: Partial<RendererEvents> = {}): void {
  adapter = createSigmaAdapter();
  el = document.createElement('div');
  document.body.appendChild(el);
  events = { ...noopEvents(), ...over };
  adapter.mount(el, events, CONTRACT_THEME);
  sigma = fake.FakeSigma.instances.at(-1) as InstanceType<typeof fake.FakeSigma>;
}
const fireAfterRender = (): void => {
  drawn = [];
  sigma.fire('afterRender');
};
const edgeCount = (): number => (sigma.graph as { size: number }).size;
const hasEdge = (id: string): boolean => (sigma.graph as { hasEdge(k: string): boolean }).hasEdge(id);

beforeEach(() => {
  fake.FakeSigma.instances.length = 0;
  fake.lose.calls = 0;
  drawn = [];
  geometry.convexHull.mockClear();
  geometry.padPolygon.mockClear();
  stubCanvasContexts();
});
afterEach(() => {
  vi.restoreAllMocks();
  document.body.innerHTML = '';
});

describe('WebGL2 support probe (L13)', () => {
  it('7aa7ca41 AC-UI3 every mount releases the probe context it created instead of leaking one per mount', () => {
    for (let i = 0; i < 3; i++) {
      mount();
      adapter.destroy();
    }
    expect(fake.lose.calls).toBe(3);
  });

  it('7aa7ca41 AC-UI3 a context without the lose-context extension is still a supported context', () => {
    stubCanvasContexts({ loseExtension: false });
    expect(() => mount()).not.toThrow();
  });

  it('7aa7ca41 AC-UI2 no WebGL2 context throws the WEBGL2_UNAVAILABLE error and creates no sigma instance', () => {
    stubCanvasContexts({ webgl2: false });
    expect(() => mount()).toThrowError(expect.objectContaining({ message: 'WEBGL2_UNAVAILABLE' }) as Error);
    expect(fake.FakeSigma.instances).toHaveLength(0);
  });
});

describe('capabilities and settings', () => {
  it('7aa7ca41 AC-G43 sigma declares that it forces the hovered node\'s label, and the style really does (the label reducer keeps a slot free for it)', () => {
    expect(SIGMA_CAPABILITIES.forcesHoverLabel).toBe(true);
    mount();
    const visibility = sigma.opts.styles.nodes['labelVisibility'] as (a: { labelVisibility: string }, s: { isHovered: boolean }) => string;
    expect(visibility({ labelVisibility: 'hidden' }, { isHovered: true })).toBe('visible');
    expect(visibility({ labelVisibility: 'hidden' }, { isHovered: false })).toBe('hidden');
  });

  it('7aa7ca41 AC-G41 / AC-UI12 edges are hidden while the camera moves by default, and a measurement can turn that off', () => {
    mount();
    expect(sigma.opts.settings['hideEdgesOnMove']).toBe(true);
    adapter.destroy();
    adapter = createSigmaAdapter({ hideEdgesOnMove: false });
    adapter.mount(document.createElement('div'), noopEvents(), CONTRACT_THEME);
    expect((fake.FakeSigma.instances.at(-1) as InstanceType<typeof fake.FakeSigma>).opts.settings['hideEdgesOnMove']).toBe(false);
  });
});

describe('picking resolution (config pin)', () => {
  // Tier: unit / contract CONFIG PIN against the fake sigma. It pins the constructor option only; it cannot show that picking
  // works (jsdom has no WebGL). The behavioural proof is the tier-P AC-G44 hit-rate check (perf/run.mjs): ratio 2 -> 0.317, ratio 1 -> 0.95.
  it('f67d20a8 (736d9428) AC-G44 sigma is built with pickingDownSizingRatio 1, and the option can override it', () => {
    mount();
    expect(sigma.opts.settings['pickingDownSizingRatio']).toBe(1);
    adapter.destroy();
    adapter = createSigmaAdapter({ pickingDownSizingRatio: 2 });
    adapter.mount(document.createElement('div'), noopEvents(), CONTRACT_THEME);
    expect((fake.FakeSigma.instances.at(-1) as InstanceType<typeof fake.FakeSigma>).opts.settings['pickingDownSizingRatio']).toBe(2);
  });
});

describe('node and edge bookkeeping', () => {
  it('7aa7ca41 AC-UI3 removing a node never walks the whole edge map (cost is O(degree), not O(edges))', () => {
    mount();
    const nodes = Array.from({ length: 200 }, (_v, i) => node(`n${i}`, i, 0));
    const edges = Array.from({ length: 3000 }, (_v, i) => edge(`e${i}`, `n${i % 200}`, `n${(i + 1 + (i % 5)) % 200}`));
    adapter.apply({ addNodes: nodes, addEdges: edges });
    const sizes: number[] = [];
    const entries = Map.prototype[Symbol.iterator];
    vi.spyOn(Map.prototype, Symbol.iterator).mockImplementation(function (this: Map<unknown, unknown>) {
      sizes.push(this.size);
      return entries.call(this);
    } as never);
    adapter.apply({ removeNodes: Array.from({ length: 20 }, (_v, i) => `n${i}`) });
    expect(Math.max(0, ...sizes)).toBeLessThan(edges.length);
    expect(edgeCount()).toBeLessThan(edges.length);
  });

  it('7aa7ca41 AC-UI3 after a node is removed its edges are gone from the bookkeeping too: they cannot be updated or resurrected by id', () => {
    mount();
    adapter.apply({ addNodes: [node('a', 0, 0), node('b', 1, 1)], addEdges: [edge('ab', 'a', 'b')] });
    adapter.apply({ removeNodes: ['a'], removeEdges: ['ab'] });
    expect(hasEdge('ab')).toBe(false);
    adapter.apply({ updateEdges: [{ id: 'ab', hidden: true }] });
    expect(hasEdge('ab')).toBe(false);
    adapter.apply({ addNodes: [node('a', 0, 0)] });
    expect(hasEdge('ab')).toBe(false);
  });

  it('7aa7ca41 AC-UI3 an edge whose endpoint arrives later is kept and drawn once that node exists (the snapshot already counts it as applied)', () => {
    mount();
    adapter.apply({ addNodes: [node('a', 0, 0)], addEdges: [edge('ag', 'a', 'ghost')] });
    expect(hasEdge('ag')).toBe(false);
    adapter.apply({ addNodes: [node('ghost', 5, 5)] });
    expect(hasEdge('ag')).toBe(true);
  });

  it('7aa7ca41 AC-UI3 a pending edge follows its updates and its removal, and a removed endpoint returns it to pending', () => {
    mount();
    adapter.apply({ addNodes: [node('a', 0, 0)], addEdges: [edge('ag', 'a', 'ghost'), edge('ah', 'a', 'hole')] });
    adapter.apply({ updateEdges: [{ id: 'ag', hidden: true }], removeEdges: ['ah'] });
    adapter.apply({ addNodes: [node('ghost', 1, 1), node('hole', 2, 2)] });
    expect(hasEdge('ag')).toBe(true);
    expect(hasEdge('ah')).toBe(false);
    expect((sigma.graph as { getEdgeAttribute(k: string, a: string): unknown }).getEdgeAttribute('ag', 'hidden')).toBe(true);
    adapter.apply({ removeNodes: ['ghost'] });
    expect(hasEdge('ag')).toBe(false);
    adapter.apply({ addNodes: [node('ghost', 1, 1)] });
    expect(hasEdge('ag')).toBe(true);
  });

  it('7aa7ca41 AC-UI3 a self loop is still skipped for good', () => {
    mount();
    adapter.apply({ addNodes: [node('a', 0, 0)], addEdges: [edge('l', 'a', 'a')] });
    adapter.apply({ addNodes: [node('b', 1, 1)] });
    expect(hasEdge('l')).toBe(false);
  });

  it('7aa7ca41 AC-UI49 re-adding a node without decorations clears the ones it had (no stale ring is drawn)', () => {
    mount();
    adapter.apply({ addNodes: [node('a', 10, 10, { state: 'selected' })] });
    fireAfterRender();
    expect(drawn.filter((c) => c.fn === 'arc')).toHaveLength(1);
    adapter.apply({ addNodes: [node('a', 10, 10)] });
    const projected = sigma.viewportCalls;
    fireAfterRender();
    expect(drawn.filter((c) => c.fn === 'arc')).toHaveLength(0);
    expect(sigma.viewportCalls).toBe(projected); // a stale entry would still cost a projection per frame
  });
});

describe('hulls', () => {
  const members = [node('a', 0, 0), node('b', 100, 0), node('c', 0, 100), node('d', 50, 40)];
  const maxY = (): number => Math.max(...drawn.filter((c) => c.fn === 'moveTo' || c.fn === 'lineTo').map((c) => c.args[1] as number));

  it('7aa7ca41 AC-UI49 moving a member with setPositions moves the hull outline with it', () => {
    mount();
    adapter.apply({ addNodes: members });
    adapter.setHulls([hull('h', ['a', 'b', 'c', 'd'])]);
    fireAfterRender();
    expect(maxY()).toBeLessThan(200);
    adapter.setPositions(new Map([['c', { x: 0, y: 400 }]]));
    fireAfterRender();
    expect(maxY()).toBeGreaterThan(400);
  });

  it('7aa7ca41 AC-UI49 a drag end recomputes the hulls that contain the dragged node', () => {
    mount();
    adapter.apply({ addNodes: members });
    adapter.setHulls([hull('h', ['a', 'b', 'c', 'd'])]);
    (sigma.graph as { setNodeAttribute(n: string, k: string, v: number): void }).setNodeAttribute('c', 'y', 500);
    sigma.fire('nodeDragEnd', { node: 'c' });
    fireAfterRender();
    expect(maxY()).toBeGreaterThan(500);
  });

  it('7aa7ca41 AC-UI49 only the hulls that contain a moved node are recomputed', () => {
    mount();
    adapter.apply({ addNodes: [...members, node('x', 900, 900), node('y', 950, 900), node('z', 900, 950)] });
    adapter.setHulls([hull('h', ['a', 'b', 'c', 'd']), hull('k', ['x', 'y', 'z'])]);
    geometry.convexHull.mockClear();
    adapter.setPositions(new Map([['x', { x: 880, y: 880 }]]));
    expect(geometry.convexHull).toHaveBeenCalledTimes(1);
  });

  it('7aa7ca41 AC-UI49 a selection-only delta does not recompute any hull; a position, member-add or member-remove delta does', () => {
    mount();
    adapter.apply({ addNodes: members });
    adapter.setHulls([hull('h', ['a', 'b', 'c', 'd', 'e'])]);
    geometry.convexHull.mockClear();
    adapter.apply({ updateNodes: [{ id: 'a', state: 'selected', label: 'a' }, { id: 'b', state: 'neighbor' }], updateEdges: [] });
    adapter.apply({ addEdges: [edge('ab', 'a', 'b')], updateEdges: [{ id: 'ab', dimmed: true }] });
    expect(geometry.convexHull).not.toHaveBeenCalled();
    adapter.apply({ updateNodes: [{ id: 'a', x: 5, y: 5 }] });
    expect(geometry.convexHull).toHaveBeenCalledTimes(1);
    adapter.apply({ addNodes: [node('e', 3, 3)] });
    expect(geometry.convexHull).toHaveBeenCalledTimes(2);
    adapter.apply({ removeNodes: ['e'] });
    expect(geometry.convexHull).toHaveBeenCalledTimes(3);
  });

  it('7aa7ca41 AC-UI49 a position update that changes nothing (same x and y) is not a position change', () => {
    mount();
    adapter.apply({ addNodes: members });
    adapter.setHulls([hull('h', ['a', 'b', 'c', 'd'])]);
    geometry.convexHull.mockClear();
    adapter.apply({ updateNodes: [{ id: 'a', x: 0, y: 0, state: 'selected' }] });
    expect(geometry.convexHull).not.toHaveBeenCalled();
  });
});

describe('overlay frame cost (M10)', () => {
  const members = [node('a', 0, 0), node('b', 100, 0), node('c', 0, 100)];

  it('7aa7ca41 AC-G41 two overlay frames at the same camera pad and project each hull once; a camera change redoes it', () => {
    mount();
    adapter.apply({ addNodes: members });
    adapter.setHulls([hull('h', ['a', 'b', 'c'])]);
    fireAfterRender();
    expect(geometry.padPolygon).toHaveBeenCalledTimes(1);
    const projected = sigma.viewportCalls;
    fireAfterRender();
    fireAfterRender();
    expect(geometry.padPolygon).toHaveBeenCalledTimes(1);
    expect(sigma.viewportCalls).toBe(projected);
    sigma.camera.state = { ...sigma.camera.state, x: 0.7 };
    fireAfterRender();
    expect(geometry.padPolygon).toHaveBeenCalledTimes(2);
  });

  it('7aa7ca41 AC-G41 the cache never serves a stale outline: a moved member, a new theme and a new size each rebuild it', () => {
    mount();
    adapter.apply({ addNodes: members });
    adapter.setHulls([hull('h', ['a', 'b', 'c'])]);
    fireAfterRender();
    const base = geometry.padPolygon.mock.calls.length;
    adapter.setPositions(new Map([['c', { x: 0, y: 300 }]]));
    fireAfterRender();
    expect(geometry.padPolygon.mock.calls.length).toBe(base + 1);
    adapter.setTheme({ ...CONTRACT_THEME, text: '#000000' });
    fireAfterRender();
    expect(drawn.some((c) => c.fn === 'fill')).toBe(true);
    sigma.dims = { width: 400, height: 300 };
    fireAfterRender();
    expect(geometry.padPolygon.mock.calls.length).toBe(base + 2);
  });

  it('7aa7ca41 AC-G41 graphToClient reads the container rect once per synchronous batch, not once per point', async () => {
    mount();
    const rect = vi.spyOn(el, 'getBoundingClientRect').mockReturnValue({ left: 10, top: 20, right: 0, bottom: 0, width: 0, height: 0, x: 10, y: 20, toJSON: () => ({}) });
    const out = Array.from({ length: 300 }, (_v, i) => adapter.graphToClient({ x: i, y: 0 }));
    expect(rect).toHaveBeenCalledTimes(1);
    expect(out[5]).toEqual({ x: 15, y: 20 });
    await Promise.resolve();
    adapter.graphToClient({ x: 0, y: 0 });
    expect(rect).toHaveBeenCalledTimes(2); // a later task sees a fresh rect (the page may have scrolled or resized)
  });
});

describe('ensureVisible (M5)', () => {
  const cam = (): CameraState => adapter.getCamera();

  it('7aa7ca41 AC-UI45 a node inside the viewport leaves the camera alone', () => {
    mount();
    adapter.apply({ addNodes: [node('a', 100, 100)] });
    adapter.ensureVisible('a', { animate: false });
    expect(sigma.camera.setCalls).toHaveLength(0);
    expect(sigma.camera.animateCalls).toHaveLength(0);
  });

  it('7aa7ca41 AC-UI45 an off-screen node is centred without changing the zoom, animated or not', () => {
    mount();
    adapter.apply({ addNodes: [node('far', 5000, 3000)] });
    const ratio = cam().ratio;
    adapter.ensureVisible('far', { animate: false });
    expect(sigma.camera.setCalls).toEqual([{ x: 5, y: 3 }]);
    expect(cam().ratio).toBe(ratio);
    adapter.ensureVisible('far', { animate: true });
    expect(sigma.camera.animateCalls).toHaveLength(1);
    expect((sigma.camera.animateCalls[0] as unknown[])[0]).toEqual({ x: 5, y: 3 });
  });

  it('7aa7ca41 AC-UI45 a node near the edge (inside the margin) counts as off screen; an unknown id and an unmounted adapter are no-ops', () => {
    mount();
    adapter.apply({ addNodes: [node('edge', 790, 300)] });
    adapter.ensureVisible('edge', { animate: false });
    expect(sigma.camera.setCalls).toHaveLength(1);
    adapter.ensureVisible('nobody', { animate: false });
    expect(sigma.camera.setCalls).toHaveLength(1);
    adapter.destroy();
    expect(() => adapter.ensureVisible('edge', { animate: false })).not.toThrow();
  });
});

describe('hover does not touch the graph (M8 unit side; the real-GL count is in the tier-P run)', () => {
  it('7aa7ca41 AC-G44 enterNode / leaveNode only call the hover event: no render, refresh or graph write from the adapter', () => {
    const hovered: Array<string | null> = [];
    mount({ onNodeHover: (id) => hovered.push(id) });
    adapter.apply({ addNodes: [node('a', 0, 0)] });
    const renders = sigma.renders;
    const refreshes = sigma.refreshes;
    sigma.fire('enterNode', { node: 'a', event: { x: 3, y: 4, original: { clientX: 7, clientY: 8 } } });
    sigma.fire('leaveNode');
    expect(hovered).toEqual(['a', null]);
    expect(sigma.renders).toBe(renders);
    expect(sigma.refreshes).toBe(refreshes);
  });
});
