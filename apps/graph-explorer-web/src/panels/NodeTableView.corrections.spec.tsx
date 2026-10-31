/**
 * NodeTableView corrections for 1fdcd72f (bucket G-9c). Seeded faults (red before green, recorded 2026-10-29):
 *   m4  tabIndex 0 only on the active row, which may be unmounted after a mouse scroll  -> "keeps one tab stop" failed
 *   m5  pendingFocus never cleared when the target row is not mounted                     -> "does not steal focus later" failed
 *   M6a active re-anchored to the selection on every `sorted` change                      -> "keeps the keyboard anchor" failed
 *   M6b row handler preventDefault()ed Enter from the nested Expand button; Space inert   -> "Enter on the nested Expand button" / "Space selects" failed
 */
import type { WireNode } from '@adhd/sox-graph-source/wire';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SCHEMA, node } from '../test/builders';
import { NodeTableView, ROW_HEIGHT_PX, type NodeTableViewProps } from './NodeTableView';
import { createStyleBook } from './style-book';

const styleBook = createStyleBook(SCHEMA);
const MANY: WireNode[] = Array.from({ length: 200 }, (_, i) => node(`r${String(i).padStart(3, '0')}`, { label: `Row ${String(i).padStart(3, '0')}` }));

function props(over: Partial<NodeTableViewProps> = {}): NodeTableViewProps {
  return { rows: MANY, selectedId: null, styleBook, sortBy: 'label', sortDir: 'asc', onSort: vi.fn(), onSelect: vi.fn(), onExpand: vi.fn(), ...over };
}

const grid = (): HTMLElement => screen.getByRole('grid');
const tabStops = (): string[] =>
  screen
    .getAllByRole('row')
    .filter((r) => r.getAttribute('tabindex') === '0')
    .map((r) => r.getAttribute('data-testid') ?? '');

/** A writable scrollTop; `write: false` models a browser that clamped the scroll so the target never mounts. */
function scrollable(el: HTMLElement, write = true): { set(v: number): void } {
  let top = 0;
  Object.defineProperty(el, 'scrollTop', {
    configurable: true,
    get: () => top,
    set: (v: number) => {
      if (write) top = v;
    },
  });
  return { set: (v) => { top = v; } };
}

describe('NodeTableView roving focus', () => {
  it('1fdcd72f AC-UI23 keeps one tab stop when a mouse scroll unmounts the active row', () => {
    render(<NodeTableView {...props()} />);
    expect(tabStops()).toEqual(['table-row-r000']);
    const s = scrollable(grid());
    s.set(120 * ROW_HEIGHT_PX);
    fireEvent.scroll(grid());
    expect(screen.queryByTestId('table-row-r000')).toBeNull();
    expect(tabStops()).toHaveLength(1);
  });

  it('1fdcd72f AC-UI23 a focused row becomes the active row, so Tab returns to it after a scroll', () => {
    render(<NodeTableView {...props()} />);
    const s = scrollable(grid());
    s.set(60 * ROW_HEIGHT_PX);
    fireEvent.scroll(grid());
    const row = screen.getAllByRole('row')[8] as HTMLElement;
    act(() => row.focus());
    const id = row.getAttribute('data-testid');
    expect(tabStops()).toEqual([id]);
  });

  it('1fdcd72f AC-UI23 does not steal focus later when the keyboard target row never mounted', () => {
    render(
      <>
        <input aria-label="elsewhere" />
        <NodeTableView {...props()} />
      </>,
    );
    const s = scrollable(grid(), false);
    const first = screen.getByTestId('table-row-r000');
    first.focus();
    fireEvent.keyDown(first, { key: 'End' }); // target r199 cannot mount: the browser kept scrollTop at 0
    const elsewhere = screen.getByLabelText('elsewhere');
    elsewhere.focus();
    s.set(199 * ROW_HEIGHT_PX);
    fireEvent.scroll(grid());
    expect(screen.getByTestId('table-row-r199')).toBeInTheDocument();
    expect(document.activeElement).toBe(elsewhere);
  });

  it('1fdcd72f AC-UI23 a re-sort does not leave a stale pending focus behind', () => {
    const { rerender } = render(
      <>
        <input aria-label="elsewhere" />
        <NodeTableView {...props()} />
      </>,
    );
    const s = scrollable(grid(), false);
    const first = screen.getByTestId('table-row-r000');
    first.focus();
    fireEvent.keyDown(first, { key: 'End' });
    const elsewhere = screen.getByLabelText('elsewhere');
    elsewhere.focus();
    rerender(
      <>
        <input aria-label="elsewhere" />
        <NodeTableView {...props({ sortDir: 'desc' })} />
      </>,
    );
    s.set(199 * ROW_HEIGHT_PX);
    fireEvent.scroll(grid());
    expect(document.activeElement).toBe(elsewhere);
  });

  it('1fdcd72f AC-UI23 keeps the keyboard anchor when rows update in the background', () => {
    const { rerender } = render(<NodeTableView {...props({ selectedId: 'r001' })} />);
    expect(tabStops()).toEqual(['table-row-r001']);
    const one = screen.getByTestId('table-row-r001');
    one.focus();
    for (let i = 0; i < 4; i++) fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(screen.getByTestId('table-row-r005'));
    // A background update hands the table a new array of the same nodes; the selection did not change.
    rerender(<NodeTableView {...props({ selectedId: 'r001', rows: [...MANY] })} />);
    expect(tabStops()).toEqual(['table-row-r005']);
  });

  it('1fdcd72f AC-UI23 follows a changed selection', () => {
    const { rerender } = render(<NodeTableView {...props({ selectedId: 'r001' })} />);
    rerender(<NodeTableView {...props({ selectedId: 'r007' })} />);
    expect(tabStops()).toEqual(['table-row-r007']);
  });
});

describe('NodeTableView row keys and the nested Expand button', () => {
  it('1fdcd72f AC-UI23 Enter on the nested Expand button is not swallowed by the row (default action stays, row not selected)', () => {
    const p = props();
    render(<NodeTableView {...p} />);
    const button = screen.getByRole('button', { name: 'Expand Row 000' });
    const notPrevented = fireEvent.keyDown(button, { key: 'Enter' });
    expect(notPrevented).toBe(true);
    expect(p.onSelect).not.toHaveBeenCalled();
    fireEvent.click(button);
    expect(p.onExpand).toHaveBeenCalledWith('r000');
    expect(p.onSelect).not.toHaveBeenCalled();
  });

  it('1fdcd72f AC-UI23 the active row\'s Expand button is a tab stop; the others are not', () => {
    render(<NodeTableView {...props()} />);
    expect(screen.getByRole('button', { name: 'Expand Row 000' })).toHaveAttribute('tabindex', '0');
    expect(screen.getByRole('button', { name: 'Expand Row 001' })).toHaveAttribute('tabindex', '-1');
  });

  it('1fdcd72f AC-UI23 Space selects the focused row like Enter, and is not swallowed on the nested button', () => {
    const p = props();
    render(<NodeTableView {...p} />);
    const row = screen.getByTestId('table-row-r002');
    row.focus();
    expect(fireEvent.keyDown(row, { key: ' ' })).toBe(false);
    expect(p.onSelect).toHaveBeenCalledWith('r002', 'keyboard');
    vi.mocked(p.onSelect).mockClear();
    expect(fireEvent.keyDown(screen.getByRole('button', { name: 'Expand Row 002' }), { key: ' ' })).toBe(true);
    expect(p.onSelect).not.toHaveBeenCalled();
  });
});

describe('NodeTableView viewport measurement', () => {
  const realRO = globalThis.ResizeObserver;
  afterEach(() => {
    globalThis.ResizeObserver = realRO;
    vi.restoreAllMocks();
  });

  it('graph-ui-5 blind-review PAN-AC2 a taller measured grid grows the row window; the observer disconnects on unmount', () => {
    let callback: ResizeObserverCallback = () => undefined;
    const disconnect = vi.fn();
    class FakeRO {
      constructor(cb: ResizeObserverCallback) {
        callback = cb;
      }
      observe = vi.fn();
      unobserve = vi.fn();
      disconnect = disconnect;
    }
    globalThis.ResizeObserver = FakeRO as unknown as typeof ResizeObserver;
    let height = 0;
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(() => height);

    const { unmount } = render(<NodeTableView {...props()} />);
    const mounted = (): number => screen.getAllByRole('row').filter((r) => r.hasAttribute('data-row-index')).length;
    const before = mounted();
    height = 3200; // 100 rows tall
    act(() => callback([], {} as ResizeObserver));
    expect(mounted()).toBeGreaterThan(before + 50);
    unmount();
    expect(disconnect).toHaveBeenCalledTimes(1);
  });

  it('graph-ui-5 blind-review PAN-AC2 renders without a ResizeObserver using the one-off measurement', () => {
    // @ts-expect-error simulate an environment without ResizeObserver
    delete globalThis.ResizeObserver;
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(() => 3200);
    render(<NodeTableView {...props()} />);
    expect(screen.getAllByRole('row').filter((r) => r.hasAttribute('data-row-index')).length).toBeGreaterThan(50);
  });
});
