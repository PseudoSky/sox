/**
 * Tier-P harness page (NOT part of the unit target, never imported by the app). `run.mjs` builds this entry into a
 * scratch directory, opens it in Chrome and measures the real GraphCanvas + sigma adapter. `?contract=1` instead runs
 * the shared `runRendererAdapterContract` against the real sigma adapter in a real WebGL2 context.
 */
import { createRoot } from 'react-dom/client';
import '../../app/app.css';
import { createSigmaAdapter } from '../adapter/sigma';
import { runRendererAdapterContract, type ContractMatchers } from '../adapter/contract';
import type { RendererAdapter } from '../adapter/types';
import { GraphCanvas } from '../GraphCanvas';
import type { LayoutEngine, XY } from '../../state/layout-engine';
import { lodFor } from '../lod';
import { createStyleBook } from '../palette';
import { visibleGraph } from '../testing';
import { buildPerfFixture, PERF_FIXTURE } from './fixture';

export interface PerfGlobals {
  adapter: RendererAdapter;
  counts: () => { nodes: number; edges: number };
  lod: number;
  rendererCalls: () => number;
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

function mountPerf(): void {
  const container = document.getElementById('root');
  if (container === null) fail('missing #root');
  const fx = buildPerfFixture();
  const adapter = createSigmaAdapter();
  let applyCalls = 0;
  const realApply = adapter.apply.bind(adapter);
  adapter.apply = (d) => {
    applyCalls++;
    realApply(d);
  };
  const graph = visibleGraph(fx.nodes, fx.edges);
  const lod = lodFor(1, fx.nodes.length);
  const noop = (): void => undefined;
  // Positions are fixed up front so the measurement is rendering, not layout (layout quality has its own unit specs).
  const at = (id: string): XY => fx.positions.get(id) ?? { x: 0, y: 0 };
  const layoutEngine: LayoutEngine = {
    place: async (req) => new Map(req.incoming.map((n) => [n.id, at(n.id)] as const)),
    layoutAll: async (req) => new Map(req.nodes.map((n) => [n.id, at(n.id)] as const)),
  };
  window.__gx = { adapter, counts: () => ({ nodes: fx.nodes.length, edges: fx.edges.length }), lod, rendererCalls: () => applyCalls };
  createRoot(container).render(
    <GraphCanvas
      renderer={adapter}
      graph={graph}
      styleBook={createStyleBook(null)}
      theme="light"
      selection={{ selectedId: null, hoveredId: null, keyboardFocusId: null }}
      searchMatchIds={new Set()}
      camera={{ x: 0.5, y: 0.5, ratio: 1, angle: 0 }}
      reducedMotion
      lod={lod}
      layoutEngine={layoutEngine}
      onSelect={noop}
      onHover={noop}
      onFocus={noop}
      announce={noop}
      onExpandRequest={noop}
      onCollapseRequest={noop}
      onStubActivate={noop}
      onCameraChange={noop}
      onDragEnd={noop}
      onRendererError={(e) => {
        console.error(`renderer error ${e.code} ${e.message}`);
      }}
    />,
  );
  // First paint: wait for the adapter to hold every node.
  const t0 = performance.now();
  const poll = (): void => {
    if (adapter.nodePositions().size >= PERF_FIXTURE.nodes) {
      window.__ready = true;
      return;
    }
    if (performance.now() - t0 > 20000) fail('canvas did not draw the fixture in 20 s');
    requestAnimationFrame(poll);
  };
  poll();
}

if (new URLSearchParams(location.search).has('contract')) void runContract();
else mountPerf();
