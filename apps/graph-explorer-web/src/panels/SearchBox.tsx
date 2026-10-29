/**
 * SearchBox (UI-SPEC section 6, components spec section 2): a WAI-ARIA combobox over `searchNodes`.
 *
 *  - the request is issued 250 ms after the last keystroke and only for >= 2 characters (1fdcd72f AC-G45, AC-UI13,
 *    AC-UI16); intermediate keystrokes issue nothing;
 *  - Arrow / Home / End / Enter / Esc work and `aria-activedescendant` tracks the option (AC-UI14);
 *  - picking a hit calls `onPick` (the connected component selects it, centres it and loads its neighbourhood, AC-UI15);
 *  - `/` focuses the input and selects its text (not while typing in another field); Esc clears, a second Esc returns
 *    focus to the stage.
 */
import type { KindInfo, SearchHit, SourceId } from '@adhd/sox-graph-source/wire';
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type ReactElement } from 'react';
import { toUiError } from '../api/errors';
import { useSearch } from '../api/hooks';
import { SEARCH_DEBOUNCE_MS, SEARCH_MIN_CHARS } from '../state/limits';
import { formatCount } from './format';
import { ShapeIcon } from './ShapeIcon';
import type { StyleBook } from './style-book';

export interface SearchBoxProps {
  sourceId: SourceId | null;
  /** `capabilities.search` of the active source. */
  supported: boolean;
  /**
   * Restrict the search to these kinds. Absent: no filter, every kind is searched. Empty: every kind is hidden, so
   * there is nothing to search and the box says so instead of searching everything.
   */
  kinds?: readonly KindInfo[];
  value: string;
  onValueChange(q: string): void;
  /** Select the node, centre it and load its neighbourhood. */
  onPick(hit: SearchHit): void;
  /** Key that focuses the input from anywhere (default `/`). */
  autoFocusShortcut?: string;
  styleBook?: StyleBook;
  /** Second Esc in an empty input: hand focus back to the canvas / table. */
  onReturnFocus?(): void;
}

/** The value, delayed by `ms`: each change restarts the timer, so only the last value of a burst comes through. */
export function useDebouncedValue<T>(value: T, ms: number): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setDebounced(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return debounced;
}

function isEditable(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName);
}

export function SearchBox(props: SearchBoxProps): ReactElement {
  const { sourceId, supported, kinds, value, onValueChange, onPick, styleBook, onReturnFocus } = props;
  const shortcut = props.autoFocusShortcut ?? '/';
  const inputRef = useRef<HTMLInputElement>(null);
  const baseId = useId();
  const listId = `${baseId}-list`;
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);

  const text = value.trim();
  const debounced = useDebouncedValue(value, SEARCH_DEBOUNCE_MS);
  const kindNames = useMemo(() => (kinds !== undefined && kinds.length > 0 ? kinds.map((k) => k.kind) : undefined), [kinds]);
  const noKindsVisible = kinds !== undefined && kinds.length === 0;
  const canSearch = supported && sourceId !== null && !noKindsVisible;
  const search = useSearch(sourceId, debounced, { supported: canSearch, ...(kindNames !== undefined && { kinds: kindNames }) });

  const searchable = canSearch && text.length >= SEARCH_MIN_CHARS;
  // Results are shown only when they answer exactly what is typed: the debounce has caught up with the text and the
  // data is this query's own (the query cache keeps the previous query's page as a placeholder while a new one loads,
  // and across a source switch; neither may be listed or picked).
  const current = searchable && debounced.trim() === text && search.data !== undefined && !search.isPlaceholderData;
  const hits = current ? (search.data?.hits ?? []) : [];
  const waiting = searchable && (debounced.trim() !== text || search.isFetching);
  const failure = searchable && search.isError ? toUiError(search.error) : null;
  const showList = open && hits.length > 0;
  const noMatches = current && !waiting && failure === null && hits.length === 0;
  const optionId = (i: number): string => `${baseId}-opt-${i}`;

  // A highlight belongs to one result list: reset it whenever the text, the source or the list itself changes.
  const data = current ? search.data : undefined;
  useEffect(() => {
    setActiveIndex(-1);
  }, [debounced, sourceId, data]);

  useEffect(() => {
    if (!showList || activeIndex < 0) return;
    const option = document.getElementById(`${baseId}-opt-${activeIndex}`);
    if (option !== null && typeof option.scrollIntoView === 'function') option.scrollIntoView({ block: 'nearest' });
  }, [activeIndex, showList, baseId]);

  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent): void => {
      if (e.key !== shortcut || e.ctrlKey || e.metaKey || e.altKey || isEditable(e.target)) return;
      const input = inputRef.current;
      if (input === null || input.disabled) return;
      e.preventDefault();
      input.focus();
      input.select();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [shortcut]);

  const pick = (i: number): void => {
    const hit = hits[i];
    if (hit === undefined) return;
    setOpen(false);
    setActiveIndex(-1);
    onPick(hit);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>): void => {
    switch (e.key) {
      case 'ArrowDown':
        if (hits.length === 0) return;
        e.preventDefault();
        setOpen(true);
        setActiveIndex((i) => (i + 1) % hits.length);
        return;
      case 'ArrowUp':
        if (hits.length === 0) return;
        e.preventDefault();
        setOpen(true);
        setActiveIndex((i) => (i <= 0 ? hits.length - 1 : i - 1));
        return;
      case 'Home':
        if (!showList) return;
        e.preventDefault();
        setActiveIndex(0);
        return;
      case 'End':
        if (!showList) return;
        e.preventDefault();
        setActiveIndex(hits.length - 1);
        return;
      case 'Enter':
        // Enter that confirms an IME composition is not a request to pick.
        if (e.nativeEvent.isComposing) return;
        if (showList && activeIndex >= 0) {
          e.preventDefault();
          pick(activeIndex);
        }
        return;
      case 'Escape':
        e.preventDefault();
        if (showList) {
          setOpen(false);
          setActiveIndex(-1);
        } else if (value !== '') {
          onValueChange('');
        } else {
          onReturnFocus?.();
          inputRef.current?.blur();
        }
        return;
      default:
    }
  };

  const status = !supported
    ? 'Search is not supported by this source'
    : noKindsVisible
      ? 'Every kind is hidden - show a kind in Filters to search'
      : waiting
        ? 'Searching'
        : failure !== null
          ? `Search failed: ${failure.code}`
          : noMatches
            ? `No matches for '${text}'`
            : hits.length > 0
              ? `${formatCount(hits.length)} ${hits.length === 1 ? 'result' : 'results'}${search.data?.next !== undefined ? ', more available' : ''}`
              : '';

  return (
    <div className="gx-search" data-testid="search-box">
      <label className="gx-visually-hidden" htmlFor={`${baseId}-input`}>
        Search nodes
      </label>
      <input
        ref={inputRef}
        id={`${baseId}-input`}
        data-testid="search-input"
        className="gx-input"
        type="text"
        role="combobox"
        autoComplete="off"
        spellCheck={false}
        aria-expanded={showList}
        aria-controls={listId}
        aria-autocomplete="list"
        aria-activedescendant={showList && activeIndex >= 0 ? optionId(activeIndex) : undefined}
        aria-busy={waiting || undefined}
        placeholder={supported ? `Search nodes (${shortcut})` : 'Search not supported'}
        disabled={!supported || sourceId === null}
        value={value}
        onChange={(e) => {
          onValueChange(e.target.value);
          setOpen(true);
        }}
        onFocus={() => setOpen(true)}
        onBlur={(e) => {
          // Clicking an option must not close the list before the click lands.
          if (!e.currentTarget.parentElement?.contains(e.relatedTarget)) setOpen(false);
        }}
        onKeyDown={onKeyDown}
      />
      {waiting ? <span className="gx-spinner gx-search__spinner" aria-hidden="true" /> : null}
      <ul id={listId} role="listbox" aria-label="Search results" className="gx-search__list" hidden={!showList}>
        {hits.map((hit, i) => {
          const style = styleBook?.node(hit.node.kind);
          return (
            <li
              key={hit.node.id}
              id={optionId(i)}
              role="option"
              aria-selected={i === activeIndex}
              className={i === activeIndex ? 'gx-search__option gx-search__option--active' : 'gx-search__option'}
              data-testid={`search-hit-${hit.node.id}`}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => pick(i)}
            >
              {style !== undefined ? <ShapeIcon colorSlot={style.colorSlot} shape={style.shape} /> : null}
              <span className="gx-search__label">{hit.node.label}</span>
              <span className="gx-search__kind">{hit.node.kind}</span>
              {hit.snippet !== undefined ? <span className="gx-search__snippet">{hit.snippet}</span> : null}
            </li>
          );
        })}
      </ul>
      <div className="gx-search__status" role="status" data-testid="search-status">
        {status}
      </div>
      {search.data?.next !== undefined && hits.length > 0 && showList ? (
        <p className="gx-search__note">Showing first {formatCount(hits.length)} - refine your search</p>
      ) : null}
      {failure !== null ? (
        <p className="gx-search__error" data-testid="search-error" role="alert">
          <code>{failure.code}</code> {failure.message}{' '}
          <button type="button" className="gx-button" onClick={() => void search.refetch()}>
            Retry
          </button>
        </p>
      ) : null}
    </div>
  );
}
