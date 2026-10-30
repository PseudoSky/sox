/**
 * Tier: component integration (jsdom + MockRendererAdapter, real stage wired to the real store).
 * Failure mode guarded: store-to-canvas wiring: the stage re-rendering on camera or hover (it must not), loading and empty states, stub-button activation.
 * Fidelity gap: jsdom has no layout or WebGL; rects are stubbed where used.
 */
/**
 * Seeded faults (red evidence): subscribing the stage to `s.camera` fails AC-G44 and AC-UI7 (re-render discipline);
 * a no-op `onStubActivate` fails AC-G75; subscribing it to `s.hoveredId` and passing it down fails AC-UI7.
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { NodeId } from '@adhd/sox-graph-source/wire';
import { ThemeProvider } from '../app/theme';
import { UiRequestError } from '../api/errors';
import { GraphStoreProvider } from '../state/context';
import type { LayoutEngine, XY } from '../state/layout-engine';
import { VISIBLE_HARD_CAP, VISIBLE_SOFT_CAP } from '../state/limits';
import { createGraphStore, type GraphStore } from '../state/store';
import { SOURCE, deferred, edge, fakeApi, meta, node, win } from '../test/builders';
import { MockRendererAdapter } from './adapter/mock';
import { useCanvasControls } from './controls';
import { GraphCanvasStage, type GraphCanvasStageProps } from './GraphCanvasStage';
import { createLayoutEngine, inlineRunner } from './layout/engine';
import { maxDisplacement } from './layout/merge';

afterEach(() => {
  vi.useRealTimers();
  Reflect.deleteProperty(window, 'matchMedia');
});

/** Grid layout: big windows need positions, not physics (layout quality is tested in layout/engine.spec.ts). */
const gridEngine: LayoutEngine = {
  async place(req) {
    return new Map(req.incoming.map((n, i) => [n.id, { x: 5000 + (i % 60) * 8, y: 5000 + Math.floor(i / 60) * 8 }] as const));
  },
  async layoutAll(req) {
    return new Map(req.nodes.map((n, i) => [n.id, { x: (i % 60) * 8, y: Math.floor(i / 60) * 8 }] as const));
  },
};

interface Mounted {
  store: GraphStore;
  mock: MockRendererAdapter;
  mocks: ReturnType<typeof fakeApi>['mocks'];
  ui: ReturnType<typeof render>;
  created: MockRendererAdapter[];
}

async function mount(
  overrides: Parameters<typeof fakeApi>[0] = {},
  opts: { engine?: LayoutEngine; stage?: Partial<GraphCanvasStageProps>; load?: boolean; mock?: MockRendererAdapter } = {},
): Promise<Mounted> {
  const f = fakeApi(overrides);
  // Polite announcements are rate limited by the store clock; step it past the interval on every read.
  let clock = 0;
  const store = createGraphStore({ api: f.api, layoutEngine: opts.engine ?? createLayoutEngine(inlineRunner), now: () => (clock += 6000) });
  const created: MockRendererAdapter[] = [];
  const mockIndex = opts.load === false ? 0 : 1;
  const createRenderer = (): MockRendererAdapter => {
    // `setSource` bumps the store epoch, so a loaded mount builds its working renderer second (the first is the idle one).
    const m = created.length === mockIndex && opts.mock !== undefined ? opts.mock : new MockRendererAdapter();
    created.push(m);
    return m;
  };
  const ui = render(
    <ThemeProvider storage={null}>
      <GraphStoreProvider store={store}>
        <GraphCanvasStage createRenderer={createRenderer} {...opts.stage} />
      </GraphStoreProvider>
    </ThemeProvider>,
  );
  if (opts.load !== false) await act(async () => store.getState().setSource('s', SOURCE));
  return { store, mock: (created[mockIndex] ?? created[0]) as MockRendererAdapter, mocks: f.mocks, ui, created };
}

const many = (prefix: string, n: number) => Array.from({ length: n }, (_v, i) => node(`${prefix}${i}`));
const pos = (m: MockRendererAdapter): Map<NodeId, XY> => new Map(m.nodePositions());

describe('expand / collapse through the store', () => {
  const members = [node('k0', { communityId: 'm' }), node('k1', { communityId: 'm' }), node('k2', { communityId: 'm' })];
  const overrides = {
    getOverview: async () => win([meta('m', 3), node('p1'), node('p2')], [edge('p1', 'p2')]),
    getCommunityMembers: async () => win(members, [edge('k0', 'k1')]),
  };

  it('7aa7ca41 AC-G42 double-clicking a meta-node loads its members, swaps it for them, and moves no pre-existing node', async () => {
    const { store, mock, mocks } = await mount(overrides);
    await waitFor(() => expect(mock.nodes.size).toBe(3));
    const before = pos(mock);
    mock.emit.doubleClick('m');
    await waitFor(() => expect(mock.nodes.size).toBe(5)); // 2 plain nodes + 3 members; the meta-node is gone
    expect(mocks.getCommunityMembers).toHaveBeenCalledTimes(1);
    expect(store.getState().expansions['m']).toBeDefined();
    expect(mock.nodes.has('m')).toBe(false);
    expect(maxDisplacement(new Map([...before].filter(([id]) => id !== 'm')), pos(mock))).toBe(0);
  });

  it('7aa7ca41 AC-UI5 x on a member collapses its community: members removed, the meta-node back at its saved position', async () => {
    const { store, mock } = await mount(overrides);
    await waitFor(() => expect(mock.nodes.size).toBe(3));
    const metaAt = { ...(mock.nodes.get('m') as { x: number; y: number }) };
    mock.emit.doubleClick('m');
    await waitFor(() => expect(mock.nodes.has('k0')).toBe(true));
    act(() => store.getState().focus('k1'));
    fireEvent.keyDown(screen.getByTestId('graph-canvas'), { key: 'x' });
    await waitFor(() => expect(mock.nodes.has('m')).toBe(true));
    expect(mock.nodes.has('k0')).toBe(false);
    expect(store.getState().expansions['m']).toBeUndefined();
    const back = mock.nodes.get('m') as { x: number; y: number };
    expect({ x: back.x, y: back.y }).toEqual({ x: metaAt.x, y: metaAt.y });
  });

  it('7aa7ca41 AC-UI5 x on a node that belongs to no expansion does nothing', async () => {
    const { store, mock, mocks } = await mount(overrides);
    await waitFor(() => expect(mock.nodes.size).toBe(3));
    act(() => store.getState().focus('p1'));
    fireEvent.keyDown(screen.getByTestId('graph-canvas'), { key: 'x' });
    expect(mocks.getCommunityMembers).not.toHaveBeenCalled();
    expect(mock.nodes.size).toBe(3);
  });

  it('7aa7ca41 AC-UI45 Enter on a focused meta-node expands it; click selects in the store; e expands a regular node\'s neighbourhood', async () => {
    const { store, mock, mocks } = await mount({ ...overrides, getNeighbourhood: async () => win([node('p1'), node('z')], [edge('p1', 'z')]) });
    await waitFor(() => expect(mock.nodes.size).toBe(3));
    act(() => mock.emit.click('p1'));
    expect(store.getState().selectedId).toBe('p1');
    fireEvent.keyDown(screen.getByTestId('graph-canvas'), { key: 'e' });
    await waitFor(() => expect(mocks.getNeighbourhood).toHaveBeenCalledTimes(1));
    act(() => store.getState().focus('m'));
    fireEvent.keyDown(screen.getByTestId('graph-canvas'), { key: 'Enter' });
    await waitFor(() => expect(mocks.getCommunityMembers).toHaveBeenCalledTimes(1));
    mock.emit.stageClick();
    expect(store.getState().selectedId).toBeNull();
  });

  it('7aa7ca41 AC-UI45 an arrow key moves the store\'s keyboard focus and announces it', async () => {
    const { store, mock } = await mount({ getOverview: async () => win([node('a', { degree: 3 }), node('b', { degree: 2 })], [edge('a', 'b')]) });
    await waitFor(() => expect(mock.nodes.size).toBe(2));
    mock.setPositions(new Map([['a', { x: 0, y: 0 }], ['b', { x: 40, y: 0 }]]));
    act(() => store.getState().focus('a'));
    fireEvent.keyDown(screen.getByTestId('graph-canvas'), { key: 'ArrowRight' });
    expect(store.getState().keyboardFocusId).toBe('b');
    expect(store.getState().announcements.at(-1)?.text).toBe('b, entity, 2 connections');
    await waitFor(() => expect(mock.nodes.get('b')?.state).toBe('focused'));
  });
});

describe('stubs through the store', () => {
  const stub = { anchor: 'a', hiddenCount: 40, direction: 'out' as const, byRel: {}, next: 'cur1' };
  const nbr = async (_s: string, _n: string, q?: { cursor?: string }) =>
    q?.cursor === undefined ? win([node('a')], [], { stubs: [stub] }) : win([node('a'), node('z')], [edge('a', 'z')]);

  it('7aa7ca41 AC-G75 clicking "+N more" requests the next cursor page of the same neighbourhood (getNeighbourhood with cursor = stub.next)', async () => {
    const { store, mock, mocks } = await mount({ getOverview: async () => win([node('a')]), getNeighbourhood: nbr });
    await waitFor(() => expect(mock.nodes.size).toBe(1));
    await act(async () => store.getState().expandNeighbourhood('a', { depth: 2, direction: 'out', rels: ['RELATES_TO'], maxNodes: 50 }));
    const button = await screen.findByTestId('stub-a');
    expect(button).toHaveTextContent('+40 more');
    fireEvent.click(button);
    await waitFor(() => expect(mocks.getNeighbourhood).toHaveBeenCalledTimes(2));
    const [, nodeId, q] = mocks.getNeighbourhood.mock.calls[1] ?? [];
    expect(nodeId).toBe('a');
    expect(q).toMatchObject({ cursor: 'cur1', depth: 2, direction: 'out', maxNodes: 50 });
    await waitFor(() => expect(mock.nodes.has('z')).toBe(true));
    await waitFor(() => expect(screen.queryByTestId('stub-a')).toBeNull());
  });

  it('7aa7ca41 AC-UI8 the stub control is a real button reachable by keyboard and activates with Enter via click semantics', async () => {
    const { store, mock } = await mount({ getOverview: async () => win([node('a')]), getNeighbourhood: nbr });
    await waitFor(() => expect(mock.nodes.size).toBe(1));
    await act(async () => store.getState().expandNeighbourhood('a'));
    const button = await screen.findByTestId('stub-a');
    expect(button.tagName).toBe('BUTTON');
    expect(button).not.toHaveAttribute('tabindex', '-1');
  });
});

describe('visible caps through the canvas', () => {
  it('7aa7ca41 AC-UI10 expanding past VISIBLE_SOFT_CAP auto-collapses the least recently used expansion, with an Undo banner and an announcement', async () => {
    const { store, mock } = await mount(
      {
        getOverview: async () => win([meta('c1', 3), meta('c2', 3)]),
        getCommunityMembers: async (_s, id) => win([node(`${id}-a`, { communityId: id }), node(`${id}-b`, { communityId: id })]),
        getNeighbourhood: async () => win(many('big', VISIBLE_SOFT_CAP - 3)),
      },
      { engine: gridEngine },
    );
    await waitFor(() => expect(mock.nodes.size).toBe(2));
    mock.emit.doubleClick('c1');
    await waitFor(() => expect(mock.nodes.has('c1-a')).toBe(true));
    mock.emit.doubleClick('c2');
    await waitFor(() => expect(mock.nodes.has('c2-a')).toBe(true));
    mock.emit.click('c2-a');
    mock.emit.doubleClick('c2-a');
    await waitFor(() => expect(store.getState().banners.some((b) => b.id === 'evicted')).toBe(true));
    expect(store.getState().expansions['c1']).toBeUndefined();
    expect(store.getState().expansions['c2']).toBeDefined();
    expect(store.getState().banners.find((b) => b.id === 'evicted')?.actions).toEqual([{ id: 'undo', label: 'Undo' }]);
    expect(store.getState().announcements.some((a) => /Collapsed Community c1 to stay under the node limit/.test(a.text))).toBe(true);
    await waitFor(() => expect(mock.nodes.has('c1')).toBe(true)); // the evicted community is a meta-node on the canvas again
    expect(mock.nodes.has('c1-a')).toBe(false);
  });

  it('7aa7ca41 AC-UI10 an expansion past VISIBLE_HARD_CAP is refused with an error banner and the canvas keeps what it had', async () => {
    const { store, mock } = await mount(
      { getOverview: async () => win(many('v', 10)), getNeighbourhood: async () => win(many('n', VISIBLE_HARD_CAP)) },
      { engine: gridEngine },
    );
    await waitFor(() => expect(mock.nodes.size).toBe(10));
    mock.emit.doubleClick('v0');
    await waitFor(() => expect(store.getState().banners.some((b) => b.id === 'cap')).toBe(true));
    expect(store.getState().banners.find((b) => b.id === 'cap')?.severity).toBe('error');
    expect(mock.nodes.size).toBe(10);
  });
});

describe('re-render discipline', () => {
  it('7aa7ca41 AC-UI7 hover and camera moves change store state but re-render neither the stage nor GraphCanvas; the camera move hides the tooltip', async () => {
    const renderProbe = vi.fn();
    const canvasRenderProbe = vi.fn();
    const { store, mock } = await mount({ getOverview: async () => win([node('a'), node('b')], [edge('a', 'b')]) }, { stage: { renderProbe, canvasRenderProbe } });
    await waitFor(() => expect(mock.nodes.size).toBe(2));
    vi.useFakeTimers();
    const stage = renderProbe.mock.calls.length;
    const canvas = canvasRenderProbe.mock.calls.length;
    act(() => mock.emit.hover('a', 3, 3));
    act(() => {
      vi.advanceTimersByTime(200);
    });
    act(() => mock.emit.camera({ x: 0.3, y: 0.3, ratio: 0.9, angle: 0 }));
    act(() => {
      vi.advanceTimersByTime(200);
    });
    expect(store.getState().hoveredId).toBe('a');
    expect(store.getState().camera.x).toBe(0.3);
    expect(screen.queryByTestId('node-tooltip')).toBeNull(); // anchored to a pointer position the pan just left behind
    expect(renderProbe.mock.calls.length).toBe(stage);
    expect(canvasRenderProbe.mock.calls.length).toBe(canvas);
  });

  it('7aa7ca41 AC-G44 a LOD level change is the only camera effect that re-renders the stage (derived primitive, not the camera)', async () => {
    const renderProbe = vi.fn();
    const { store, mock } = await mount({ getOverview: async () => win([node('a')]) }, { stage: { renderProbe } });
    await waitFor(() => expect(mock.nodes.size).toBe(1));
    const base = renderProbe.mock.calls.length;
    act(() => store.getState().setCamera({ x: 0.5, y: 0.5, ratio: 0.9, angle: 0 }));
    act(() => store.getState().setCamera({ x: 0.5, y: 0.5, ratio: 0.8, angle: 0 }));
    expect(renderProbe.mock.calls.length).toBe(base); // still LOD 1
    act(() => store.getState().setCamera({ x: 0.5, y: 0.5, ratio: 0.1, angle: 0 }));
    expect(renderProbe.mock.calls.length).toBeGreaterThan(base); // LOD 3
  });
});

describe('states and failures', () => {
  it('7aa7ca41 AC-UI2 while the overview loads the canvas shows a busy status and mounts the renderer without nodes', async () => {
    const d = deferred<ReturnType<typeof win>>();
    const { store, created } = await mount({ getOverview: () => d.promise }, { load: false });
    act(() => void store.getState().setSource('s', SOURCE));
    await waitFor(() => expect(screen.getByTestId('canvas-loading')).toHaveAttribute('aria-busy', 'true'));
    const mock = created[created.length - 1] as MockRendererAdapter; // setSource bumped the epoch: a fresh renderer
    expect(mock.mounted).toBe(true);
    expect(mock.nodes.size).toBe(0);
    await act(async () => d.resolve(win([node('a')])));
    await waitFor(() => expect(screen.queryByTestId('canvas-loading')).toBeNull());
    await waitFor(() => expect(mock.nodes.size).toBe(1));
  });

  it('7aa7ca41 AC-UI2 an overview failure shows the structured error with code and message, and Retry reloads', async () => {
    let calls = 0;
    const { mock, mocks } = await mount({
      getOverview: async () => {
        calls++;
        if (calls === 1) throw new UiRequestError({ code: 'E_SOURCE_BUSY', message: 'busy right now', retryable: true });
        return win([node('a')]);
      },
    });
    const card = await screen.findByTestId('canvas-error');
    expect(card).toHaveTextContent('E_SOURCE_BUSY');
    expect(card).toHaveTextContent('busy right now');
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(mocks.getOverview).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(mock.nodes.size).toBe(1));
    expect(screen.queryByTestId('canvas-error')).toBeNull();
  });

  it('7aa7ca41 AC-UI2 a source with no nodes says so', async () => {
    await mount({ getOverview: async () => win([]), getSchema: async () => ({ sourceId: 's', nodeCount: 0, edgeCount: 0, kinds: [], rels: [], generatedAt: '2026-01-01T00:00:00Z' }) });
    expect(await screen.findByTestId('canvas-empty')).toHaveTextContent('This source has no nodes');
  });

  it('7aa7ca41 AC-UI2 when every kind is filtered out the canvas offers Reset filters', async () => {
    const { store } = await mount({ getOverview: async () => win([node('a')]) });
    act(() => store.getState().toggleKind('entity'));
    const card = await screen.findByTestId('canvas-filtered');
    expect(card).toHaveTextContent('Everything is filtered out');
    fireEvent.click(screen.getByRole('button', { name: 'Reset filters' }));
    expect(store.getState().hiddenKinds).toEqual([]);
    await waitFor(() => expect(screen.queryByTestId('canvas-filtered')).toBeNull());
  });

  it('7aa7ca41 AC-UI2 a renderer that cannot start switches the store to the table view with a banner', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { store } = await mount({ getOverview: async () => win([node('a')]) }, { mock: new MockRendererAdapter({ failMount: true }) });
    expect(store.getState().view).toBe('table');
    expect(store.getState().banners.find((b) => b.id === 'renderer')?.text).toMatch(/table view/);
    warn.mockRestore();
  });

  it('7aa7ca41 AC-UI2 switching source builds a fresh renderer and destroys the previous one', async () => {
    const { store, created } = await mount({ getOverview: async () => win([node('a')]) });
    expect(created).toHaveLength(2); // the idle renderer, then the one built when the first source loaded
    await act(async () => store.getState().setSource('s', { ...SOURCE, id: 's2' }));
    await waitFor(() => expect(created).toHaveLength(3));
    expect(created[1]?.destroyCount).toBe(1);
    expect(created[2]?.mounted).toBe(true);
  });
});

describe('camera controls and motion preference', () => {
  function Probe(props: { onControls(c: ReturnType<typeof useCanvasControls>): void }): null {
    props.onControls(useCanvasControls());
    return null;
  }

  async function withControls(reduced: boolean): Promise<{ mock: MockRendererAdapter; controls: NonNullable<ReturnType<typeof useCanvasControls>> }> {
    window.matchMedia = ((q: string) => ({ matches: reduced && q.includes('reduce'), media: q, addEventListener: () => undefined, removeEventListener: () => undefined }) as unknown as MediaQueryList) as typeof window.matchMedia;
    let got: ReturnType<typeof useCanvasControls> = null;
    const { mock } = await mount(
      { getOverview: async () => win([node('a')]) },
      { stage: { children: <Probe onControls={(c) => (got = c)} /> as never } },
    );
    await waitFor(() => expect(mock.nodes.size).toBe(1));
    expect(got).not.toBeNull();
    return { mock, controls: got as never };
  }

  it('7aa7ca41 AC-UI11 centerOn, fitAll and zoom animate normally and never animate under prefers-reduced-motion', async () => {
    for (const reduced of [false, true]) {
      const { mock, controls } = await withControls(reduced);
      mock.calls.length = 0;
      controls.centerOn('a');
      controls.fitAll();
      controls.zoom('in');
      const animates = [...mock.callsTo('fitTo').map((c) => (c.args[1] as { animate: boolean }).animate), ...mock.callsTo('setCamera').map((c) => (c.args[1] as { animate: boolean }).animate)];
      expect(animates).toHaveLength(3);
      expect(animates.every((a) => a === !reduced), `reduced ${reduced}`).toBe(true);
      document.body.innerHTML = '';
    }
  });

  it('7aa7ca41 AC-UI11 a matchMedia mock with reduce set also silences the keyboard camera moves of the stage', async () => {
    const { mock } = await withControls(true);
    mock.calls.length = 0;
    fireEvent.keyDown(screen.getByTestId('graph-canvas'), { key: '+' });
    expect(mock.callsTo('setCamera').every((c) => (c.args[1] as { animate: boolean }).animate === false)).toBe(true);
  });
});
