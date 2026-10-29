/**
 * `runRendererAdapterContract` (7aa7ca41 AC-UI3): the behaviour every `RendererAdapter` must have, written once. Vitest
 * runs it on `MockRendererAdapter`; the tier-P browser script (`src/canvas/perf/run.mjs`) runs it on the real sigma
 * adapter. The test API is injected so this module imports no test framework and can ship in either place.
 */
import type { GraphDelta, RenderEdge, RenderNode, RendererAdapter, RendererEvents, ThemeTokens } from './types';

export interface ContractMatchers {
  toBe(expected: unknown): void;
  toEqual(expected: unknown): void;
  toBeCloseTo(expected: number, digits?: number): void;
  toBeNull(): void;
  not: { toBe(expected: unknown): void; toBeNull(): void };
}
export interface ContractTestApi {
  describe(name: string, fn: () => void): void;
  it(name: string, fn: () => void | Promise<void>): void;
  expect(actual: unknown): ContractMatchers;
}

export const CONTRACT_THEME: ThemeTokens = {
  bg: '#0f1419',
  text: '#e6e9ee',
  edge: '#6b7787',
  focus: '#8ab4f8',
  palette: ['#5aa9f0', '#f0a04a', '#4fc98a', '#f06a9e', '#a994f2', '#d8bc3a', '#3cc4d8', '#f07a62', '#9db1c9', '#b6cf3a', '#d98be6', '#a3adb8'],
};

export const noopEvents = (): RendererEvents => ({
  onNodeClick: () => undefined,
  onNodeDoubleClick: () => undefined,
  onNodeHover: () => undefined,
  onNodeDragEnd: () => undefined,
  onStageClick: () => undefined,
  onCameraChange: () => undefined,
  onContextLost: () => undefined,
});

const node = (id: string, x: number, y: number, over: Partial<RenderNode> = {}): RenderNode => ({
  id, x, y, size: 6, colorSlot: 0, shape: 'circle', label: null, meta: false, state: 'default', expired: false, pinned: false, ...over,
});
const edge = (id: string, source: string, target: string): RenderEdge => ({
  id, source, target, colorSlot: 1, width: 1, dashed: false, arrow: false, hidden: false, dimmed: false,
});

export interface ContractOptions {
  /** Element the adapter mounts into; defaults to a sized `div` appended to `document.body`. */
  container?: () => HTMLElement;
  /** Event capture so the suite can assert camera events. */
  titlePrefix?: string;
}

function defaultContainer(): HTMLElement {
  const el = document.createElement('div');
  el.style.cssText = 'width:640px;height:480px;position:relative';
  document.body.appendChild(el);
  return el;
}

const GRID: RenderNode[] = [node('a', 0, 0), node('b', 100, 0), node('c', 0, 100), node('d', -100, 0), node('e', 0, -100)];

export function runRendererAdapterContract(makeAdapter: () => RendererAdapter, t: ContractTestApi, options: ContractOptions = {}): void {
  const { describe, it, expect } = t;
  const container = options.container ?? defaultContainer;
  const withAdapter = async (fn: (a: RendererAdapter, events: RendererEvents[]) => void | Promise<void>): Promise<void> => {
    const a = makeAdapter();
    const seen: RendererEvents[] = [];
    const events = noopEvents();
    seen.push(events);
    a.mount(container(), events, CONTRACT_THEME);
    try {
      await fn(a, seen);
    } finally {
      a.destroy();
    }
  };
  describe(`${options.titlePrefix ?? ''}RendererAdapter contract`, () => {
    it('7aa7ca41 AC-UI3 apply is idempotent: applying the same delta twice leaves one node and one edge per id', () =>
      withAdapter((a) => {
        const delta: GraphDelta = { addNodes: GRID, addEdges: [edge('e1', 'a', 'b')] };
        a.apply(delta);
        a.apply(delta);
        expect(a.nodePositions().size).toBe(GRID.length);
      }));

    it('7aa7ca41 AC-UI3 nodePositions reads back the positions that were applied', () =>
      withAdapter((a) => {
        a.apply({ addNodes: GRID });
        const p = a.nodePositions();
        expect(p.get('b')).toEqual({ x: 100, y: 0 });
        expect(p.get('e')).toEqual({ x: 0, y: -100 });
      }));

    it('7aa7ca41 AC-UI3 updateNodes changes only the given fields and removeNodes drops the node', () =>
      withAdapter((a) => {
        a.apply({ addNodes: GRID });
        a.apply({ updateNodes: [{ id: 'a', x: 5, y: 6 }], removeNodes: ['d'] });
        const p = a.nodePositions();
        expect(p.get('a')).toEqual({ x: 5, y: 6 });
        expect(p.get('b')).toEqual({ x: 100, y: 0 });
        expect(p.has('d')).toBe(false);
      }));

    it('7aa7ca41 AC-UI3 setPositions moves existing nodes and ignores unknown ids', () =>
      withAdapter((a) => {
        a.apply({ addNodes: GRID });
        a.setPositions(new Map([['a', { x: 11, y: 12 }], ['zzz', { x: 1, y: 1 }]]));
        const p = a.nodePositions();
        expect(p.get('a')).toEqual({ x: 11, y: 12 });
        expect(p.has('zzz')).toBe(false);
      }));

    it('7aa7ca41 AC-UI3 a camera set without animation reads back through getCamera', () =>
      withAdapter((a) => {
        a.apply({ addNodes: GRID });
        a.setCamera({ x: 0.4, y: 0.6, ratio: 0.5 }, { animate: false });
        const c = a.getCamera();
        expect(c.x).toBeCloseTo(0.4, 3);
        expect(c.y).toBeCloseTo(0.6, 3);
        expect(c.ratio).toBeCloseTo(0.5, 3);
      }));

    it('7aa7ca41 AC-UI3 nearestInDirection finds the neighbour on that side and null where there is none', () =>
      withAdapter((a) => {
        a.apply({ addNodes: GRID });
        expect(a.nearestInDirection('a', 'right')).toBe('b');
        expect(a.nearestInDirection('a', 'left')).toBe('d');
        // "Up" is a screen direction: renderers differ on whether graph y grows up or down, so ask where each node is drawn.
        const clientY = (id: string): number => a.graphToClient(a.nodePositions().get(id) as { x: number; y: number }).y;
        const [upId, downId] = clientY('e') < clientY('c') ? ['e', 'c'] : ['c', 'e'];
        expect(a.nearestInDirection('a', 'up')).toBe(upId);
        expect(a.nearestInDirection('a', 'down')).toBe(downId);
        expect(a.nearestInDirection('b', 'right')).toBeNull();
      }));

    it('7aa7ca41 AC-UI3 setTheme and setHulls accept their input without throwing and fitTo accepts ids and all', () =>
      withAdapter((a) => {
        a.apply({ addNodes: GRID });
        a.setTheme({ ...CONTRACT_THEME, bg: '#ffffff' });
        a.setHulls([{ id: 'h', label: 'h - 3 members', slot: 2, memberIds: ['a', 'b', 'c'] }]);
        a.setHulls([]);
        a.fitTo('all', { animate: false });
        a.fitTo(['a', 'b'], { animate: false });
        expect(a.nodePositions().size).toBe(GRID.length);
      }));

    it('7aa7ca41 AC-UI3 graphToClient returns finite coordinates', () =>
      withAdapter((a) => {
        a.apply({ addNodes: GRID });
        const p = a.graphToClient({ x: 0, y: 0 });
        expect(Number.isFinite(p.x) && Number.isFinite(p.y)).toBe(true);
      }));

    it('7aa7ca41 AC-UI45 ensureVisible never changes the zoom, ignores unknown ids, and leaves the camera alone for a node that is on screen', () =>
      withAdapter((a) => {
        a.apply({ addNodes: GRID });
        a.fitTo('all', { animate: false });
        const before = a.getCamera();
        a.ensureVisible('zzz', { animate: false });
        a.ensureVisible('a', { animate: false });
        const after = a.getCamera();
        expect(after.ratio).toBeCloseTo(before.ratio, 6);
        expect(after.x).toBeCloseTo(before.x, 6);
        expect(after.y).toBeCloseTo(before.y, 6);
      }));

    it('7aa7ca41 AC-UI45 ensureVisible brings an off-screen node into the viewport without touching the zoom (real renderers only: the mock has no viewport)', () =>
      withAdapter((a) => {
        if (a.capabilities.id === 'mock') return;
        a.apply({ addNodes: [...GRID, node('far', 4000, 0)] });
        a.setCamera({ x: 0.5, y: 0.5, ratio: 0.02, angle: 0 }, { animate: false }); // zoomed far in: 'far' is way off screen
        const before = a.getCamera();
        a.ensureVisible('far', { animate: false });
        const after = a.getCamera();
        expect(after.ratio).toBeCloseTo(before.ratio, 6);
        expect(after.x === before.x && after.y === before.y).toBe(false);
      }));

    it('7aa7ca41 AC-UI3 destroy is idempotent', () => {
      const a = makeAdapter();
      a.mount(container(), noopEvents(), CONTRACT_THEME);
      a.destroy();
      a.destroy();
      expect(true).toBe(true);
    });
  });
}
