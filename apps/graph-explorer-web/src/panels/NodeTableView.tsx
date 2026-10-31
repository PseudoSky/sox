/**
 * NodeTableView (1fdcd72f AC-UI23): the non-canvas equivalent of the graph. `role="grid"` listing every visible node
 * with kind, degree, importance and an Expand action; sortable headers (`aria-sort`); windowed rows with
 * `aria-rowcount` / `aria-rowindex`, so thousands of nodes stay cheap and screen readers still know the true size.
 *
 * Keyboard (roving focus on rows): Up / Down move, Home / End jump, PageUp / PageDown move by a page, Enter or Space
 * selects, `e` expands. Row keys apply to the row itself; a key pressed on the nested Expand button belongs to the button.
 * Selection is the shared store selection, so the canvas and the table always agree.
 */
import type { NodeId, WireNode } from '@adhd/sox-graph-source/wire';
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactElement } from 'react';
import { formatCount } from './format';
import { ShapeIcon } from './ShapeIcon';
import type { StyleBook } from './style-book';

export const ROW_HEIGHT_PX = 32;
export const TABLE_OVERSCAN = 6;
export const TABLE_PAGE_ROWS = 10;
/** Used when the grid has no measured height yet (first paint, jsdom). */
export const FALLBACK_VIEWPORT_PX = 480;

export type TableSortBy = 'label' | 'kind' | 'degree' | 'importance';

export interface NodeTableViewProps {
  /** All visible nodes. */
  rows: readonly WireNode[];
  selectedId: NodeId | null;
  styleBook: StyleBook;
  sortBy: TableSortBy;
  sortDir: 'asc' | 'desc';
  onSort(by: TableSortBy): void;
  onSelect(id: NodeId, via: 'pointer' | 'keyboard'): void;
  onExpand(id: NodeId): void;
  /** Ids that are in the current window; rows outside it (from browse) read "no". Absent: every row is in the window. */
  inWindow?: ReadonlySet<NodeId>;
  /** Browse beyond the window: `listNodes` keyset pages for one kind. */
  browse?: { kind: string; hasMore: boolean; loading: boolean; onLoadMore(): void };
  /** The footer line "Browse all <kind>" target, offered when the window is shorter than the kind's total. */
  browseKinds?: readonly string[];
  onBrowseKind?(kind: string | null): void;
  /** For the empty state. */
  emptyText?: string;
}

const COLUMNS: ReadonlyArray<{ key: TableSortBy; label: string }> = [
  { key: 'label', label: 'Label' },
  { key: 'kind', label: 'Kind' },
  { key: 'degree', label: 'Degree' },
  { key: 'importance', label: 'Importance' },
];

export function sortRows(rows: readonly WireNode[], by: TableSortBy, dir: 'asc' | 'desc'): WireNode[] {
  const sign = dir === 'asc' ? 1 : -1;
  const value = (n: WireNode): string | number => {
    switch (by) {
      case 'label':
        return n.label.toLowerCase();
      case 'kind':
        return n.kind;
      case 'degree':
        return n.degree ?? -1;
      case 'importance':
        return n.importance ?? -1;
    }
  };
  return [...rows].sort((a, b) => {
    const va = value(a);
    const vb = value(b);
    const c = va < vb ? -1 : va > vb ? 1 : 0;
    return c !== 0 ? sign * c : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
}

export function NodeTableView(props: NodeTableViewProps): ReactElement {
  const { rows, selectedId, styleBook, sortBy, sortDir, browse } = props;
  const sorted = useMemo(() => sortRows(rows, sortBy, sortDir), [rows, sortBy, sortDir]);
  const gridRef = useRef<HTMLDivElement>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [active, setActive] = useState(0);
  const [pendingFocus, setPendingFocus] = useState<number | null>(null);

  const [measured, setMeasured] = useState(0);
  const viewport = measured || FALLBACK_VIEWPORT_PX;
  const first = Math.max(0, Math.floor(scrollTop / ROW_HEIGHT_PX) - TABLE_OVERSCAN);
  const last = Math.min(sorted.length - 1, Math.ceil((scrollTop + viewport) / ROW_HEIGHT_PX) + TABLE_OVERSCAN);
  const activeIndex = Math.min(active, Math.max(0, sorted.length - 1));
  // After a mouse scroll the active row may be unmounted; the nearest mounted row then holds the tab stop so the
  // grid stays reachable with Tab.
  const tabStop = Math.max(first, Math.min(last, activeIndex));

  // The grid's real height drives the row window: measured once on mount and again whenever it resizes. Without a
  // ResizeObserver (old engines, jsdom) the one measurement stands.
  useLayoutEffect(() => {
    const grid = gridRef.current;
    if (grid === null) return;
    setMeasured(grid.clientHeight);
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => setMeasured(grid.clientHeight));
    observer.observe(grid);
    return () => observer.disconnect();
  }, []);

  // Follow the shared selection: the row of the selected node becomes the focus target. Only a CHANGE of selection
  // re-anchors; a background update of the rows (a new array, a re-sort) must not snap the keyboard anchor away.
  const sortedRef = useRef(sorted);
  sortedRef.current = sorted;
  useEffect(() => {
    if (selectedId === null) return;
    const i = sortedRef.current.findIndex((n) => n.id === selectedId);
    if (i >= 0) setActive(i);
  }, [selectedId]);

  // After a keyboard move the target row is scrolled into the window in the same update, so it is mounted when this
  // runs. A row that is not there (the scroll was clamped, the rows shrank) is abandoned rather than awaited: a pending
  // focus that outlives its move would steal focus whenever the user later scrolled that row into view.
  useEffect(() => {
    if (pendingFocus === null) return;
    gridRef.current?.querySelector<HTMLElement>(`[data-row-index="${pendingFocus}"]`)?.focus();
    setPendingFocus(null);
  }, [pendingFocus]);

  const moveTo = (index: number): void => {
    const i = Math.max(0, Math.min(sorted.length - 1, index));
    setActive(i);
    const grid = gridRef.current;
    if (grid !== null) {
      const top = i * ROW_HEIGHT_PX;
      const h = grid.clientHeight || FALLBACK_VIEWPORT_PX;
      let next = grid.scrollTop;
      if (top < next) next = top;
      else if (top + ROW_HEIGHT_PX > next + h - ROW_HEIGHT_PX) next = top + ROW_HEIGHT_PX - (h - ROW_HEIGHT_PX);
      grid.scrollTop = Math.max(0, next);
      setScrollTop(grid.scrollTop);
    }
    setPendingFocus(i);
  };

  const onRowKeyDown = (e: KeyboardEvent<HTMLDivElement>, index: number): void => {
    const n = sorted[index];
    if (n === undefined) return;
    // Enter / Space on the nested Expand button activate that button; the row must not preventDefault them.
    if (e.target !== e.currentTarget && (e.key === 'Enter' || e.key === ' ')) return;
    switch (e.key) {
      case 'ArrowDown':
        e.preventDefault();
        moveTo(index + 1);
        return;
      case 'ArrowUp':
        e.preventDefault();
        moveTo(index - 1);
        return;
      case 'Home':
        e.preventDefault();
        moveTo(0);
        return;
      case 'End':
        e.preventDefault();
        moveTo(sorted.length - 1);
        return;
      case 'PageDown':
        e.preventDefault();
        moveTo(index + TABLE_PAGE_ROWS);
        return;
      case 'PageUp':
        e.preventDefault();
        moveTo(index - TABLE_PAGE_ROWS);
        return;
      case 'Enter':
      case ' ':
        e.preventDefault();
        props.onSelect(n.id, 'keyboard');
        return;
      case 'e':
        if (e.ctrlKey || e.metaKey || e.altKey) return;
        e.preventDefault();
        props.onExpand(n.id);
        return;
      default:
    }
  };

  const total = sorted.length;
  const ariaSort = (key: TableSortBy): 'ascending' | 'descending' | 'none' =>
    sortBy === key ? (sortDir === 'asc' ? 'ascending' : 'descending') : 'none';

  return (
    <div className="gx-table" data-testid="node-table-view">
      <div
        ref={gridRef}
        role="grid"
        className="gx-table__grid"
        data-testid="node-table"
        aria-label="Visible nodes"
        aria-rowcount={total + 1}
        aria-colcount={5}
        onScroll={(e) => setScrollTop(e.currentTarget.scrollTop)}
      >
        <div role="rowgroup" className="gx-table__head">
          <div role="row" aria-rowindex={1} className="gx-table__row gx-table__row--head">
            {COLUMNS.map((c, i) => (
              <div key={c.key} role="columnheader" aria-colindex={i + 1} aria-sort={ariaSort(c.key)} className="gx-table__cell">
                <button type="button" className="gx-link" onClick={() => props.onSort(c.key)}>
                  {c.label}
                  <span aria-hidden="true">{sortBy === c.key ? (sortDir === 'asc' ? ' ▲' : ' ▼') : ''}</span>
                </button>
              </div>
            ))}
            <div role="columnheader" aria-colindex={5} className="gx-table__cell">
              In window
            </div>
          </div>
        </div>
        <div role="rowgroup" className="gx-table__body" style={{ height: total * ROW_HEIGHT_PX }}>
          {total === 0 ? (
            <div className="gx-muted gx-table__empty" role="row">
              <span role="gridcell">{props.emptyText ?? 'No nodes in view'}</span>
            </div>
          ) : null}
          {sorted.slice(first, last + 1).map((n, k) => {
            const index = first + k;
            const style = styleBook.node(n.kind);
            const selected = n.id === selectedId;
            const inWin = props.inWindow === undefined || props.inWindow.has(n.id);
            return (
              <div
                key={n.id}
                role="row"
                aria-rowindex={index + 2}
                aria-selected={selected}
                tabIndex={index === tabStop ? 0 : -1}
                data-row-index={index}
                data-testid={`table-row-${n.id}`}
                className={selected ? 'gx-table__row gx-table__row--selected' : 'gx-table__row'}
                style={{ top: index * ROW_HEIGHT_PX, height: ROW_HEIGHT_PX }}
                onClick={() => {
                  setActive(index);
                  props.onSelect(n.id, 'pointer');
                }}
                onFocus={(e) => {
                  if (e.target === e.currentTarget) setActive(index);
                }}
                onKeyDown={(e) => onRowKeyDown(e, index)}
              >
                <div role="gridcell" aria-colindex={1} className="gx-table__cell">
                  <span>{n.label}</span>
                </div>
                <div role="gridcell" aria-colindex={2} className="gx-table__cell">
                  <ShapeIcon colorSlot={style.colorSlot} shape={style.shape} />
                  <span>{n.kind}</span>
                </div>
                <div role="gridcell" aria-colindex={3} className="gx-table__cell">
                  {n.degree !== undefined ? formatCount(n.degree) : '-'}
                </div>
                <div role="gridcell" aria-colindex={4} className="gx-table__cell">
                  {n.importance !== undefined ? n.importance.toFixed(2) : '-'}
                </div>
                <div role="gridcell" aria-colindex={5} className="gx-table__cell">
                  <span>{inWin ? 'yes' : 'no'}</span>
                  <button
                    type="button"
                    className="gx-button gx-button--quiet"
                    tabIndex={index === tabStop ? 0 : -1}
                    aria-label={`Expand ${n.label}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      props.onExpand(n.id);
                    }}
                  >
                    Expand
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      </div>
      <p className="gx-table__footer" data-testid="table-footer">
        {`Showing ${formatCount(total)} loaded ${total === 1 ? 'node' : 'nodes'}.`}
        {props.browseKinds !== undefined && props.browseKinds.length > 0 && props.onBrowseKind !== undefined ? (
          <>
            {' '}
            <label htmlFor="gx-browse-kind">Browse all of kind</label>{' '}
            <select id="gx-browse-kind" className="gx-select" value={browse?.kind ?? ''} onChange={(e) => props.onBrowseKind?.(e.target.value === '' ? null : e.target.value)}>
              <option value="">none</option>
              {props.browseKinds.map((k) => (
                <option key={k} value={k}>
                  {k}
                </option>
              ))}
            </select>
          </>
        ) : null}
        {browse !== undefined && browse.hasMore ? (
          <>
            {' '}
            <button type="button" className="gx-button" disabled={browse.loading} aria-busy={browse.loading || undefined} onClick={browse.onLoadMore}>
              {browse.loading ? 'Loading' : `Load more ${browse.kind}`}
            </button>
          </>
        ) : null}
      </p>
    </div>
  );
}
