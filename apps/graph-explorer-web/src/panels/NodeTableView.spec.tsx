/**
 * NodeTableView (1fdcd72f; AC-UI23, AC-G46 axe). Seeded faults (red before green, recorded 2026-10-29):
 *   F21 grid keys: ArrowDown moves by 2                        -> "arrow keys move the focused row" failed
 *   F22 rows not windowed (slice ignores first/last)           -> "windows its rows" failed
 *   F23 NodeTableStage lists graph.nodes without the filters   -> "lists only visible nodes" (kind filter) failed
 *   F24 Enter selects via 'pointer'                            -> "Enter selects ... and moves focus to the inspector heading" failed
 */
import type { WireNode } from '@adhd/sox-graph-source/wire';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { SCHEMA, SOURCE, node, win } from '../test/builders';
import { seriousViolations } from './a11y.testing';
import { NodeInspectorConnected, NodeTableStage } from './connected';
import { FALLBACK_VIEWPORT_PX, NodeTableView, ROW_HEIGHT_PX, TABLE_OVERSCAN, sortRows, type NodeTableViewProps } from './NodeTableView';
import { renderPanel, settle } from './render.testing';
import { createStyleBook } from './style-book';

const styleBook = createStyleBook(SCHEMA);

const ROWS: WireNode[] = [
  node('a', { label: 'Alpha', kind: 'entity', degree: 3, importance: 0.5 }),
  node('b', { label: 'bravo', kind: 'claim', degree: 12, importance: 0.9 }),
  node('c', { label: 'Charlie', kind: 'entity', degree: 7 }),
  node('d', { label: 'delta', kind: 'community', degree: 1, importance: 0.1 }),
];

function view(over: Partial<NodeTableViewProps> = {}) {
  const p: NodeTableViewProps = {
    rows: ROWS,
    selectedId: null,
    styleBook,
    sortBy: 'label',
    sortDir: 'asc',
    onSort: vi.fn(),
    onSelect: vi.fn(),
    onExpand: vi.fn(),
    ...over,
  };
  return { p, ...render(<NodeTableView {...p} />) };
}

const rowIds = (): string[] => screen.getAllByRole('row').slice(1).map((r) => r.getAttribute('data-testid')?.replace('table-row-', '') ?? '');
const grid = (): HTMLElement => screen.getByRole('grid');

/** jsdom lays nothing out and ignores scrollTop writes; give the grid a real, writable scrollTop. */
function scrollable(el: HTMLElement): void {
  let top = 0;
  Object.defineProperty(el, 'scrollTop', { configurable: true, get: () => top, set: (v: number) => { top = v; } });
}

describe('NodeTableView listing', () => {
  it('1fdcd72f AC-UI23 lists every visible node with kind, degree and importance in a grid', () => {
    view();
    expect(grid()).toHaveAccessibleName('Visible nodes');
    expect(grid()).toHaveAttribute('aria-rowcount', '5');
    expect(rowIds()).toEqual(['a', 'b', 'c', 'd']);
    const bravo = screen.getByTestId('table-row-b');
    expect(bravo).toHaveTextContent('bravo');
    expect(bravo).toHaveTextContent('claim');
    expect(bravo).toHaveTextContent('12');
    expect(bravo).toHaveTextContent('0.90');
    expect(screen.getByTestId('table-row-c')).toHaveTextContent('-');
    expect(screen.getAllByRole('row').map((r) => r.getAttribute('aria-rowindex'))).toEqual(['1', '2', '3', '4', '5']);
  });

  it('1fdcd72f AC-UI23 each row carries its kind as text and a shape icon, never colour alone', () => {
    view();
    const row = screen.getByTestId('table-row-a');
    expect(row).toHaveTextContent('entity');
    expect(row.querySelector('svg[data-shape]')).not.toBeNull();
  });

  it('1fdcd72f AC-UI23 shows an empty state', () => {
    view({ rows: [], emptyText: 'No nodes in view' });
    expect(screen.getByText('No nodes in view')).toBeInTheDocument();
    expect(grid()).toHaveAttribute('aria-rowcount', '1');
  });

  it('1fdcd72f AC-UI23 says how many nodes are loaded in the footer', () => {
    view();
    expect(screen.getByTestId('table-footer')).toHaveTextContent('Showing 4 loaded nodes.');
  });

  it('1fdcd72f AC-UI23 rows outside the window read "no" in the In window column', () => {
    view({ inWindow: new Set(['a']) });
    expect(within(screen.getByTestId('table-row-a')).getByText('yes')).toBeInTheDocument();
    expect(within(screen.getByTestId('table-row-b')).getByText('no')).toBeInTheDocument();
  });
});

describe('NodeTableView sorting', () => {
  it('1fdcd72f AC-UI23 sortRows orders by each column, descending reverses, ties break by id', () => {
    expect(sortRows(ROWS, 'label', 'asc').map((n) => n.id)).toEqual(['a', 'b', 'c', 'd']);
    expect(sortRows(ROWS, 'degree', 'desc').map((n) => n.id)).toEqual(['b', 'c', 'a', 'd']);
    expect(sortRows(ROWS, 'importance', 'asc').map((n) => n.id)).toEqual(['c', 'd', 'a', 'b']);
    expect(sortRows(ROWS, 'kind', 'asc').map((n) => n.id)).toEqual(['b', 'd', 'a', 'c']);
  });

  it('1fdcd72f AC-UI23 headers expose aria-sort and call onSort', () => {
    const { p } = view({ sortBy: 'degree', sortDir: 'desc' });
    expect(screen.getByRole('columnheader', { name: /Degree/ })).toHaveAttribute('aria-sort', 'descending');
    expect(screen.getByRole('columnheader', { name: /Label/ })).toHaveAttribute('aria-sort', 'none');
    fireEvent.click(within(screen.getByRole('columnheader', { name: /Kind/ })).getByRole('button'));
    expect(p.onSort).toHaveBeenCalledWith('kind');
    expect(rowIds()).toEqual(['b', 'c', 'a', 'd']);
  });
});

describe('NodeTableView keyboard', () => {
  it('1fdcd72f AC-UI23 exactly one row is in the tab order (roving tabindex)', () => {
    view();
    const rows = screen.getAllByRole('row').slice(1);
    expect(rows.filter((r) => r.getAttribute('tabindex') === '0')).toHaveLength(1);
    expect(rows[0]).toHaveAttribute('tabindex', '0');
  });

  it('1fdcd72f AC-UI23 arrow keys move the focused row; Home and End jump', () => {
    view();
    const first = screen.getByTestId('table-row-a');
    first.focus();
    fireEvent.keyDown(first, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(screen.getByTestId('table-row-b'));
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(screen.getByTestId('table-row-c'));
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'ArrowUp' });
    expect(document.activeElement).toBe(screen.getByTestId('table-row-b'));
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'End' });
    expect(document.activeElement).toBe(screen.getByTestId('table-row-d'));
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(screen.getByTestId('table-row-d'));
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'Home' });
    expect(document.activeElement).toBe(screen.getByTestId('table-row-a'));
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'ArrowUp' });
    expect(document.activeElement).toBe(screen.getByTestId('table-row-a'));
    expect(screen.getByTestId('table-row-a')).toHaveAttribute('tabindex', '0');
  });

  it('1fdcd72f AC-UI23 Enter selects the focused row (keyboard) and "e" expands it', () => {
    const { p } = view();
    const row = screen.getByTestId('table-row-b');
    row.focus();
    fireEvent.keyDown(row, { key: 'Enter' });
    expect(p.onSelect).toHaveBeenCalledWith('b', 'keyboard');
    fireEvent.keyDown(row, { key: 'e' });
    expect(p.onExpand).toHaveBeenCalledWith('b');
    fireEvent.keyDown(row, { key: 'e', ctrlKey: true });
    expect(p.onExpand).toHaveBeenCalledTimes(1);
  });

  it('1fdcd72f AC-UI23 clicking a row selects it (pointer) and the Expand button expands without selecting', () => {
    const { p } = view();
    fireEvent.click(screen.getByTestId('table-row-c'));
    expect(p.onSelect).toHaveBeenCalledWith('c', 'pointer');
    fireEvent.click(screen.getByRole('button', { name: 'Expand Alpha' }));
    expect(p.onExpand).toHaveBeenCalledWith('a');
    expect(p.onSelect).toHaveBeenCalledTimes(1);
  });

  it('1fdcd72f AC-UI23 the selected row is marked aria-selected', () => {
    view({ selectedId: 'c' });
    expect(screen.getByTestId('table-row-c')).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByTestId('table-row-a')).toHaveAttribute('aria-selected', 'false');
    expect(screen.getByTestId('table-row-c')).toHaveAttribute('tabindex', '0');
  });
});

describe('NodeTableView windowing', () => {
  const many = Array.from({ length: 300 }, (_, i) => node(`n${String(i).padStart(3, '0')}`, { label: `Node ${String(i).padStart(3, '0')}` }));

  it('1fdcd72f AC-UI23 windows its rows but keeps the true size in aria-rowcount and aria-rowindex', () => {
    view({ rows: many });
    expect(grid()).toHaveAttribute('aria-rowcount', '301');
    const rendered = screen.getAllByRole('row').length - 1;
    expect(rendered).toBe(Math.ceil(FALLBACK_VIEWPORT_PX / ROW_HEIGHT_PX) + TABLE_OVERSCAN + 1);
    expect(rendered).toBeLessThan(300);
    expect(screen.getByTestId('table-row-n000')).toHaveAttribute('aria-rowindex', '2');
    expect(screen.queryByTestId('table-row-n200')).toBeNull();
  });

  it('1fdcd72f AC-UI23 scrolling mounts the rows now in view with the right aria-rowindex', () => {
    view({ rows: many });
    scrollable(grid());
    grid().scrollTop = 200 * ROW_HEIGHT_PX;
    fireEvent.scroll(grid());
    expect(screen.getByTestId('table-row-n200')).toHaveAttribute('aria-rowindex', '202');
    expect(screen.queryByTestId('table-row-n000')).toBeNull();
  });

  it('1fdcd72f AC-UI23 End scrolls to and focuses the last row even though it was not mounted', () => {
    view({ rows: many });
    scrollable(grid());
    const first = screen.getByTestId('table-row-n000');
    first.focus();
    fireEvent.keyDown(first, { key: 'End' });
    expect(document.activeElement).toBe(screen.getByTestId('table-row-n299'));
    expect(screen.getByTestId('table-row-n299')).toHaveAttribute('aria-rowindex', '301');
  });

  it('1fdcd72f AC-UI23 PageDown moves ten rows', () => {
    view({ rows: many });
    scrollable(grid());
    const first = screen.getByTestId('table-row-n000');
    first.focus();
    fireEvent.keyDown(first, { key: 'PageDown' });
    expect(document.activeElement).toBe(screen.getByTestId('table-row-n010'));
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'PageUp' });
    expect(document.activeElement).toBe(screen.getByTestId('table-row-n000'));
  });
});

describe('NodeTableView browse', () => {
  it('1fdcd72f AC-UI23 offers browsing a kind and loading more pages beyond the window', () => {
    const onBrowseKind = vi.fn();
    const onLoadMore = vi.fn();
    const { rerender, p } = view({ browseKinds: ['entity', 'claim'], onBrowseKind });
    fireEvent.change(screen.getByLabelText('Browse all of kind'), { target: { value: 'claim' } });
    expect(onBrowseKind).toHaveBeenCalledWith('claim');
    rerender(<NodeTableView {...p} browseKinds={['entity', 'claim']} onBrowseKind={onBrowseKind} browse={{ kind: 'claim', hasMore: true, loading: false, onLoadMore }} />);
    fireEvent.click(screen.getByRole('button', { name: 'Load more claim' }));
    expect(onLoadMore).toHaveBeenCalledTimes(1);
    rerender(<NodeTableView {...p} browseKinds={['entity', 'claim']} onBrowseKind={onBrowseKind} browse={{ kind: 'claim', hasMore: true, loading: true, onLoadMore }} />);
    expect(screen.getByRole('button', { name: 'Loading' })).toBeDisabled();
  });
});

describe('NodeTableStage connected to the store', () => {
  async function stage(clock: { t: number } = { t: 1_000 }) {
    const h = renderPanel(
      <>
        <NodeTableStage />
        <NodeInspectorConnected />
      </>,
      {
        api: {
          getOverview: async () => win([node('a', { label: 'Alpha', kind: 'entity' }), node('b', { label: 'Bravo', kind: 'claim' }), node('c', { label: 'Charlie', kind: 'entity' })]),
          listNodes: vi.fn(async () => ({ nodes: [node('z', { label: 'Zulu', kind: 'claim' })], next: 'p2' })),
        },
        store: { now: () => clock.t },
      },
    );
    await act(async () => {
      await h.store.getState().setSource('s', SOURCE);
    });
    return h;
  }

  it('1fdcd72f AC-UI23 lists only visible nodes: the kind filter hides rows and showing them again restores them', async () => {
    const h = await stage();
    expect(rowIds()).toEqual(['a', 'b', 'c']);
    act(() => h.store.getState().toggleKind('claim'));
    expect(rowIds()).toEqual(['a', 'c']);
    act(() => h.store.getState().toggleKind('claim'));
    expect(rowIds()).toEqual(['a', 'b', 'c']);
  });

  it('1fdcd72f AC-UI23 shares selection with the canvas in both directions', async () => {
    const h = await stage();
    act(() => h.store.getState().select('c'));
    expect(screen.getByTestId('table-row-c')).toHaveAttribute('aria-selected', 'true');
    fireEvent.click(screen.getByTestId('table-row-a'));
    expect(h.store.getState().selectedId).toBe('a');
    expect(screen.getByTestId('table-row-a')).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByTestId('table-row-c')).toHaveAttribute('aria-selected', 'false');
  });

  it('1fdcd72f AC-UI23 AC-UI33 selecting a row announces it, and Enter moves focus to the inspector heading', async () => {
    vi.useFakeTimers({ toFake: ['requestAnimationFrame'] });
    try {
      const clock = { t: 1_000 };
      const h = await stage(clock);
      clock.t += 5_000; // past the store's 5 s announcement throttle, measured on the injected clock
      const row = screen.getByTestId('table-row-b');
      row.focus();
      fireEvent.keyDown(row, { key: 'Enter' });
      expect(h.store.getState().selectedId).toBe('b');
      expect(h.store.getState().announcements.at(-1)?.text).toBe('Selected Bravo, claim');
      await act(async () => {
        await vi.advanceTimersByTimeAsync(20);
      });
      expect(document.activeElement).toBe(within(screen.getByTestId('node-inspector')).getByRole('heading', { level: 2 }));
    } finally {
      vi.useRealTimers();
    }
  });

  it('1fdcd72f AC-UI23 "e" expands the focused node and a community expands as a community', async () => {
    const h = renderPanel(<NodeTableStage />, {
      api: { getOverview: async () => win([node('a'), { ...node('c1', { kind: 'community' }), meta: { memberCount: 5, memberKinds: {} } }]) },
    });
    await act(async () => {
      await h.store.getState().setSource('s', SOURCE);
    });
    const a = screen.getByTestId('table-row-a');
    a.focus();
    fireEvent.keyDown(a, { key: 'e' });
    await settle();
    expect(h.fake.mocks.getNeighbourhood).toHaveBeenCalledTimes(1);
    const c = screen.getByTestId('table-row-c1');
    c.focus();
    fireEvent.keyDown(c, { key: 'e' });
    await settle();
    expect(h.fake.mocks.getCommunityMembers).toHaveBeenCalledTimes(1);
  });

  it('1fdcd72f AC-UI23 browsing a kind lists it through listNodes and pages with the cursor', async () => {
    const h = await stage();
    fireEvent.change(screen.getByLabelText('Browse all of kind'), { target: { value: 'claim' } });
    await screen.findByTestId('table-row-z');
    expect(h.fake.mocks.listNodes.mock.calls[0]?.[1]).toMatchObject({ kind: 'claim' });
    expect(within(screen.getByTestId('table-row-z')).getByText('no')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Load more claim' }));
    await settle();
    expect(h.fake.mocks.listNodes.mock.calls[1]?.[1]).toMatchObject({ kind: 'claim', cursor: 'p2' });
  });

  it('1fdcd72f AC-UI23 sorting from the header re-orders the rows', async () => {
    await stage();
    fireEvent.click(within(screen.getByRole('columnheader', { name: /Label/ })).getByRole('button'));
    expect(rowIds()).toEqual(['c', 'b', 'a']);
    fireEvent.click(within(screen.getByRole('columnheader', { name: /Kind/ })).getByRole('button'));
    expect(rowIds()).toEqual(['b', 'a', 'c']);
  });
});

describe('NodeTableView accessibility', () => {
  it('1fdcd72f AC-G46 AC-UI18 axe reports 0 serious or critical violations: filled, empty, selected, browse, windowed', async () => {
    const many = Array.from({ length: 300 }, (_, i) => node(`n${i}`, { label: `Node ${i}` }));
    const states: Array<Partial<NodeTableViewProps>> = [
      {},
      { rows: [] },
      { selectedId: 'b', sortBy: 'degree', sortDir: 'desc' },
      { browseKinds: ['entity'], onBrowseKind: vi.fn(), browse: { kind: 'entity', hasMore: true, loading: false, onLoadMore: vi.fn() }, inWindow: new Set(['a']) },
      { rows: many },
    ];
    for (const s of states) {
      const v = render(
        <main>
          <NodeTableView rows={ROWS} selectedId={null} styleBook={styleBook} sortBy="label" sortDir="asc" onSort={vi.fn()} onSelect={vi.fn()} onExpand={vi.fn()} {...s} />
        </main>,
      );
      expect(await seriousViolations(v.container)).toEqual([]);
      v.unmount();
    }
  });
});
