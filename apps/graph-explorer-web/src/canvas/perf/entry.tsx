/**
 * Tier-P harness page (NOT part of the unit target, never imported by the app). `run.mjs` builds this entry into a
 * scratch directory, opens it in Chrome and measures the real GraphCanvas + sigma adapter. Query parameters pick what the
 * page is:
 *
 *   ?contract=1           runs the shared `runRendererAdapterContract` against the real sigma adapter in real WebGL2.
 *   ?scenario=window5k    the real `GraphCanvas` on the 5,000-node / 12,000-edge window. `lodFor` forces LOD 0 above 1,500
 *                         nodes, and LOD 0 hides every edge that is not incident to the selection (the render model), so
 *                         this window is timed with NO edges drawn. It is the shipped configuration, labelled as such.
 *   ?scenario=lod1500     the real `GraphCanvas` on a 1,500-node / 3,600-edge window: the largest window the LOD ladder
 *                         renders at LOD 1-3, where every edge is visible. The page wires the same loop the app does:
 *                         camera -> (100 ms throttled) `onCameraChange` -> `lodFor` -> the `lod` prop, plus selection.
 *   ?scenario=adapter5k   the sigma adapter alone, fed all 12,000 edges as visible. It BYPASSES `GraphCanvas` and its render
 *                         model on purpose: it answers "can sigma itself hold the frame rate with 12,000 edges drawn".
 *   &edgesOnMove=1        sets sigma's `hideEdgesOnMove: false` (the shipped value is true), so edges are drawn in every
 *                         frame of a pan / zoom instead of being dropped while the camera moves.
 *
 * `window.__gx` exposes counters (apply calls, sigma refresh / render calls, visible edges, labelled nodes, hover and
 * selection events) so `run.mjs` can state exactly what each phase measured.
 */
import { useCallback, useMemo, useRef, useState, type ReactElement } from 'react';
import { createRoot } from 'react-dom/client';
import '../../app/app.css';
import { createSigmaAdapter } from '../adapter/sigma';
import { CONTRACT_THEME, runRendererAdapterContract, type ContractMatchers } from '../adapter/contract';
import type { GraphDelta, RenderEdge, RenderNode, RendererAdapter } from '../adapter/types';
import { GraphCanvas } from '../GraphCanvas';
import type { LayoutEngine, XY } from '../../state/layout-engine';
import { lodFor, type LodLevel } from '../lod';
import { createStyleBook } from '../palette';
import { visibleGraph } from '../testing';
import type { CameraState } from '../../state/types';
import { buildPerfFixture, mulberry32, PERF_FIXTURE, PERF_FIXTURE_LOD, type PerfFixture } from './fixture';

export interface PerfSnapshot {
  apply: number;
  applyMs: number;
  addNodes: number;
  updateNodes: number;
  addEdges: number;
  refresh: number;
  scheduleRender: number;
  render: number;
  hover: number;
  select: number;
  lodChanges: number;
  /** Renders of the `GraphCanvas` function component itself (its `renderProbe`), the AC-UI7 / AC-UI54 render count. */
  canvasRenders: number;
}
export interface PerfGlobals {
  adapter: RendererAdapter;
  scenario: string;
  counts: () => { nodes: number; edges: number };
  /** LOD the page last derived from the camera (what the app's store would hold). */
  readonly lod: number;
  rendererCalls: () => number;
  snapshot: () => PerfSnapshot;
  /** Edges the adapter currently holds with `hidden: false`. */
  visibleEdges: () => number;
  /** Ids the adapter currently holds with a non-null label. */
  labelled: () => string[];
  /** ms from each `onSelect` to the next finished sigma render. */
  selectLatencies: () => number[];
  /** sigma's own picking read (`getHitAtPosition`) at a viewport position relative to the stage. */
  hitAt: (p: { x: number; y: number }) => { kind: string; key: string } | null;
  hideEdgesOnMove: boolean;
  /** Drawn size (px radius, as handed to the adapter) of every node the adapter holds. */
  sizes: () => Array<[string, number]>;
  /** Every `onHover` value (id or null) and every `onSelect` id the page received, sliced from the given offsets. */
  events: (sinceHover: number, sinceSelect: number) => { hovers: Array<string | null>; selects: string[]; hoverLen: number; selectLen: number };
  /** Milliseconds each real pointermove spent in the adapter's `pickNode` path (empty before the adapter reports them). */
  pickTimes: () => number[];
  /** Hit-test index rebuilds the adapter reported: [ms, nodes]. */
  pickRebuilds: () => Array<[number, number]>;
  /** `n` seeded random `adapter.pickNode` calls inside the stage; resolves total ms, or null when the adapter has no `pickNode`. */
  pickBench: (n: number, seed: number) => { n: number; totalMs: number; hits: number } | null;
  /** Smallest positive `performance.now()` step observed, ms (timer resolution). */
  timerResolutionMs: () => number;
}
export interface ContractResult {
  name: string;
  ok: boolean;
  error?: string;
}
declare global {
  interface Window {
    __ready?: boolean;
    __gx?: PerfGlobals;
    __contract?: { done: boolean; results: ContractResult[] };
  }
}

function fail(message: string): never {
  throw new Error(message);
}

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
function matchers(actual: unknown, negate: boolean): ContractMatchers {
  const check = (ok: boolean, what: string): void => {
    if (ok === negate) fail(`${negate ? 'not ' : ''}${what}: actual ${JSON.stringify(actual)}`);
  };
  return {
    toBe: (e) => check(Object.is(actual, e), `toBe ${JSON.stringify(e)}`),
    toEqual: (e) => check(same(actual, e), `toEqual ${JSON.stringify(e)}`),
    toBeCloseTo: (e, digits = 2) => check(Math.abs((actual as number) - e) < 10 ** -digits / 2, `toBeCloseTo ${e}`),
    toBeNull: () => check(actual === null, 'toBeNull'),
    not: {} as ContractMatchers['not'],
  };
}
const expectFn = (actual: unknown): ContractMatchers => {
  const m = matchers(actual, false);
  const n = matchers(actual, true);
  return { ...m, not: { toBe: n.toBe, toBeNull: n.toBeNull } };
};

async function runContract(): Promise<void> {
  const queue: Array<{ name: string; fn: () => void | Promise<void> }> = [];
  let prefix = '';
  runRendererAdapterContract(
    () => createSigmaAdapter(),
    {
      describe: (name, fn) => {
        const prev = prefix;
        prefix = prev === '' ? name : `${prev} > ${name}`;
        fn();
        prefix = prev;
      },
      it: (name, fn) => queue.push({ name: prefix === '' ? name : `${prefix} > ${name}`, fn }),
      expect: expectFn,
    },
  );
  const results: ContractResult[] = [];
  window.__contract = { done: false, results };
  for (const t of queue) {
    try {
      await t.fn();
      results.push({ name: t.name, ok: true });
    } catch (e) {
      results.push({ name: t.name, ok: false, error: e instanceof Error ? e.message : String(e) });
    }
  }
  window.__contract.done = true;
  window.__ready = true;
}

const noop = (): void => undefined;

interface Instrumented {
  adapter: RendererAdapter;
  counters: PerfSnapshot;
  visibleEdges: () => number;
  labelled: () => string[];
  selectLatencies: number[];
  /** sigma's own picking read at a viewport position (relative to the stage); null before mount. */
  hitAt: (p: { x: number; y: number }) => { kind: string; key: string } | null;
  /** Called by the page when the user selects; the next finished render closes the latency sample. */
  markSelect: () => void;
  sizes: Map<string, number>;
  hoverLog: Array<string | null>;
  selectLog: string[];
  pickTimes: number[];
  pickRebuilds: Array<[number, number]>;
}

/** A sigma adapter whose `apply` is timed and whose deltas are tallied, with sigma's own refresh / render calls counted. */
function instrumentedAdapter(hideEdgesOnMove: boolean): Instrumented {
  const picking = Number(new URLSearchParams(location.search).get('picking') ?? '');
  const counters: PerfSnapshot = { apply: 0, applyMs: 0, addNodes: 0, updateNodes: 0, addEdges: 0, refresh: 0, scheduleRender: 0, render: 0, hover: 0, select: 0, lodChanges: 0, canvasRenders: 0 };
  const sizes = new Map<string, number>();
  const pickTimes: number[] = [];
  const pickRebuilds: Array<[number, number]> = [];
  const selectLatencies: number[] = [];
  const hitFn: { current: ((p: { x: number; y: number }) => { kind: string; key: string } | null) | null } = { current: null };
  let selectAt: number | null = null;
  const adapter = createSigmaAdapter({
    hideEdgesOnMove,
    // `?picking=2` reproduces sigma's default for the AC-G44 red run; absent, the shipped value (1) applies.
    ...(picking > 0 ? { pickingDownSizingRatio: picking } : {}),
    probe: {
      hitTest: (hit) => void (hitFn.current = hit),
      pointerPick: (ms, rebuild) => {
        pickTimes.push(ms);
        if (rebuild !== null) pickRebuilds.push([rebuild.ms, rebuild.nodes]);
      },
      refresh: () => void counters.refresh++,
      scheduleRender: () => void counters.scheduleRender++,
      render: () => {
        counters.render++;
        if (selectAt !== null) {
          selectLatencies.push(performance.now() - selectAt);
          selectAt = null;
        }
      },
    },
  });
  const hiddenEdge = new Map<string, boolean>();
  const labelledNodes = new Set<string>();
  const real = adapter.apply.bind(adapter);
  adapter.apply = (d: GraphDelta) => {
    const t0 = performance.now();
    real(d);
    counters.applyMs += performance.now() - t0;
    counters.apply++;
    counters.addNodes += d.addNodes?.length ?? 0;
    counters.updateNodes += d.updateNodes?.length ?? 0;
    counters.addEdges += d.addEdges?.length ?? 0;
    for (const n of d.addNodes ?? []) sizes.set(n.id, n.size);
    for (const u of d.updateNodes ?? []) if (u.size !== undefined) sizes.set(u.id, u.size);
    for (const id of d.removeNodes ?? []) sizes.delete(id);
    for (const n of d.addNodes ?? []) (n.label === null ? labelledNodes.delete(n.id) : labelledNodes.add(n.id));
    for (const u of d.updateNodes ?? []) if ('label' in u) (u.label === null || u.label === undefined ? labelledNodes.delete(u.id) : labelledNodes.add(u.id));
    for (const id of d.removeNodes ?? []) labelledNodes.delete(id);
    for (const e of d.addEdges ?? []) hiddenEdge.set(e.id, e.hidden);
    for (const u of d.updateEdges ?? []) if ('hidden' in u && u.hidden !== undefined) hiddenEdge.set(u.id, u.hidden);
    for (const id of d.removeEdges ?? []) hiddenEdge.delete(id);
  };
  return {
    adapter,
    counters,
    visibleEdges: () => [...hiddenEdge.values()].filter((h) => !h).length,
    labelled: () => [...labelledNodes],
    selectLatencies,
    hitAt: (p) => hitFn.current?.(p) ?? null,
    markSelect: () => {
      selectAt = performance.now();
    },
    sizes,
    hoverLog: [],
    selectLog: [],
    pickTimes,
    pickRebuilds,
  };
}

function installGlobals(scenario: string, fx: PerfFixture, inst: Instrumented, hideEdgesOnMove: boolean, lodNow: () => number): void {
  window.__gx = {
    adapter: inst.adapter,
    scenario,
    counts: () => ({ nodes: fx.nodes.length, edges: fx.edges.length }),
    get lod() {
      return lodNow();
    },
    rendererCalls: () => inst.counters.apply,
    snapshot: () => ({ ...inst.counters }),
    visibleEdges: inst.visibleEdges,
    labelled: inst.labelled,
    selectLatencies: () => [...inst.selectLatencies],
    hitAt: inst.hitAt,
    hideEdgesOnMove,
    sizes: () => [...inst.sizes],
    events: (sinceHover, sinceSelect) => ({ hovers: inst.hoverLog.slice(sinceHover), selects: inst.selectLog.slice(sinceSelect), hoverLen: inst.hoverLog.length, selectLen: inst.selectLog.length }),
    pickTimes: () => [...inst.pickTimes],
    pickRebuilds: () => [...inst.pickRebuilds],
    pickBench: (n, seed) => {
      const adapter = inst.adapter as RendererAdapter & { pickNode?: (x: number, y: number) => string | null };
      if (typeof adapter.pickNode !== 'function') return null;
      const el = document.querySelector('.gx-canvas__stage');
      const r = el === null ? { width: 1400, height: 900 } : el.getBoundingClientRect();
      const rnd = mulberry32(seed);
      const pts = Array.from({ length: n }, () => [rnd() * r.width, rnd() * r.height] as const);
      let hits = 0;
      const t0 = performance.now();
      for (const [x, y] of pts) if (adapter.pickNode(x, y) !== null) hits++;
      return { n, totalMs: performance.now() - t0, hits };
    },
    timerResolutionMs: () => {
      let best = Infinity;
      for (let i = 0; i < 2000; i++) {
        const a = performance.now();
        let b = performance.now();
        while (b === a) b = performance.now();
        best = Math.min(best, b - a);
      }
      return best;
    },
  };
}

function waitForNodes(inst: Instrumented, count: number): void {
  const t0 = performance.now();
  const poll = (): void => {
    if (inst.adapter.nodePositions().size >= count) {
      window.__ready = true;
      return;
    }
    if (performance.now() - t0 > 30000) fail(`the canvas did not draw ${count} nodes in 30 s`);
    requestAnimationFrame(poll);
  };
  poll();
}

interface PerfCanvasProps {
  inst: Instrumented;
  fx: PerfFixture;
  lodRef: { current: LodLevel };
}

/** What the app's store + stage do around `GraphCanvas`: derive LOD from the throttled camera mirror, hold the selection. */
function PerfCanvas({ inst, fx, lodRef }: PerfCanvasProps): ReactElement {
  const graph = useMemo(() => visibleGraph(fx.nodes, fx.edges), [fx]);
  const styleBook = useMemo(() => createStyleBook(null), []);
  const searchMatchIds = useMemo(() => new Set<string>(), []);
  const camera = useRef<CameraState>({ x: 0.5, y: 0.5, ratio: 1, angle: 0 }).current;
  const [lod, setLod] = useState<LodLevel>(() => lodFor(1, fx.nodes.length));
  const [selectedId, setSelectedId] = useState<string | null>(null);
  lodRef.current = lod;
  const at = useCallback((id: string): XY => fx.positions.get(id) ?? { x: 0, y: 0 }, [fx]);
  // Positions are fixed up front so the measurement is rendering, not layout (layout quality has its own unit specs).
  const layoutEngine = useMemo<LayoutEngine>(
    () => ({
      place: async (req) => new Map(req.incoming.map((n) => [n.id, at(n.id)] as const)),
      layoutAll: async (req) => new Map(req.nodes.map((n) => [n.id, at(n.id)] as const)),
    }),
    [at],
  );
  const onCameraChange = useCallback(
    (c: CameraState) => {
      const next = lodFor(c.ratio, fx.nodes.length);
      setLod((prev) => {
        if (prev !== next) inst.counters.lodChanges++;
        return next;
      });
    },
    [fx, inst],
  );
  const onSelect = useCallback(
    (id: string | null) => {
      if (id !== null) {
        inst.counters.select++;
        inst.selectLog.push(id);
        inst.markSelect();
      }
      setSelectedId(id);
    },
    [inst],
  );
  const onHover = useCallback(
    (id: string | null) => {
      inst.hoverLog.push(id);
      if (id !== null) inst.counters.hover++;
    },
    [inst],
  );
  return (
    <GraphCanvas
      renderer={inst.adapter}
      graph={graph}
      styleBook={styleBook}
      theme="light"
      selection={{ selectedId, hoveredId: null, keyboardFocusId: null }}
      searchMatchIds={searchMatchIds}
      camera={camera}
      reducedMotion
      lod={lod}
      renderProbe={() => void inst.counters.canvasRenders++}
      layoutEngine={layoutEngine}
      onSelect={onSelect}
      onHover={onHover}
      onFocus={noop}
      announce={noop}
      onExpandRequest={noop}
      onCollapseRequest={noop}
      onStubActivate={noop}
      onCameraChange={onCameraChange}
      onDragEnd={noop}
      onRendererError={(e) => {
        console.error(`renderer error ${e.code} ${e.message}`);
      }}
    />
  );
}

function mountCanvasScenario(scenario: 'window5k' | 'lod1500', hideEdgesOnMove: boolean): void {
  const container = document.getElementById('root');
  if (container === null) fail('missing #root');
  const spec = scenario === 'window5k' ? PERF_FIXTURE : PERF_FIXTURE_LOD;
  const fx = buildPerfFixture(spec);
  const inst = instrumentedAdapter(hideEdgesOnMove);
  const lodRef = { current: lodFor(1, fx.nodes.length) as LodLevel };
  installGlobals(scenario, fx, inst, hideEdgesOnMove, () => lodRef.current);
  createRoot(container).render(<PerfCanvas inst={inst} fx={fx} lodRef={lodRef} />);
  waitForNodes(inst, spec.nodes);
}

/** sigma alone, every edge visible: no GraphCanvas, no render model, no LOD. */
function mountAdapterScenario(hideEdgesOnMove: boolean): void {
  const container = document.getElementById('root');
  if (container === null) fail('missing #root');
  const fx = buildPerfFixture(PERF_FIXTURE);
  const inst = instrumentedAdapter(hideEdgesOnMove);
  installGlobals('adapter5k', fx, inst, hideEdgesOnMove, () => 1);
  const stage = document.createElement('div');
  stage.style.cssText = 'position:relative;width:100%;height:100%';
  container.appendChild(stage);
  inst.adapter.mount(stage, { onNodeClick: noop, onNodeDoubleClick: noop, onNodeHover: noop, onNodeDragEnd: noop, onStageClick: noop, onCameraChange: noop, onContextLost: noop }, CONTRACT_THEME);
  const nodes: RenderNode[] = fx.nodes.map((n) => {
    const p = fx.positions.get(n.id) ?? { x: 0, y: 0 };
    return { id: n.id, x: p.x, y: p.y, size: 4, colorSlot: Number.parseInt(n.communityId?.slice(1) ?? '0', 10) % 12, shape: 'circle', label: null, meta: false, state: 'default', expired: false, pinned: false };
  });
  const edges: RenderEdge[] = fx.edges.map((e, i) => ({ id: e.id, source: e.source, target: e.target, colorSlot: i % 5, width: 1, dashed: false, arrow: false, hidden: false, dimmed: false }));
  inst.adapter.apply({ addNodes: nodes, addEdges: edges });
  waitForNodes(inst, PERF_FIXTURE.nodes);
}

const query = new URLSearchParams(location.search);
const edgesOnMove = query.get('edgesOnMove') === '1';
if (query.has('contract')) void runContract();
else if (query.get('scenario') === 'adapter5k') mountAdapterScenario(!edgesOnMove);
else if (query.get('scenario') === 'lod1500') mountCanvasScenario('lod1500', !edgesOnMove);
else mountCanvasScenario('window5k', !edgesOnMove);
