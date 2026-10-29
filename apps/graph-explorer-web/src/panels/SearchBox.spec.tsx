/**
 * SearchBox (1fdcd72f; AC-G45, AC-UI13..UI16, plus AC-G46 axe). Fake timers drive the debounce; the network is a fake
 * `GraphApi`. Seeded faults (red before green, recorded 2026-10-29):
 *   F7 SEARCH_DEBOUNCE_MS use replaced by 0 in SearchBox  -> "issues exactly one searchNodes request 250 ms after" failed
 *   F8 input never disabled for an unsupported source      -> "an unsupported source disables the input" failed
 *   F9 aria-activedescendant removed                       -> "aria-activedescendant tracks the option" failed
 *   F10 connected pick skips expandNeighbourhood           -> "picking a hit ... loads its neighbourhood" failed
 */
import type { SearchHit, SearchPage } from '@adhd/sox-graph-source/wire';
import { act, fireEvent, screen } from '@testing-library/react';
import { useState, type ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UiRequestError } from '../api/errors';
import { SEARCH_DEBOUNCE_MS, SEARCH_MIN_CHARS } from '../state/limits';
import { SOURCE, meta, node, win } from '../test/builders';
import { SearchBoxConnected } from './connected';
import { seriousViolations } from './a11y.testing';
import { renderPanel } from './render.testing';
import { SearchBox } from './SearchBox';

const hit = (id: string, over: Partial<SearchHit> = {}): SearchHit => ({ node: node(id, { label: `Label ${id}` }), score: 1, ...over });
const PAGE: SearchPage = { hits: [hit('n1'), hit('n2'), hit('n3')] };

function Host(props: { onPick?: (h: SearchHit) => void; supported?: boolean; onReturnFocus?: () => void }): ReactElement {
  const [value, setValue] = useState('');
  return (
    <SearchBox
      sourceId="s"
      supported={props.supported ?? true}
     
      value={value}
      onValueChange={setValue}
      onPick={props.onPick ?? (() => undefined)}
      {...(props.onReturnFocus !== undefined && { onReturnFocus: props.onReturnFocus })}
    />
  );
}

const input = (): HTMLInputElement => screen.getByTestId('search-input') as HTMLInputElement;
const type = (text: string): void => {
  fireEvent.change(input(), { target: { value: text } });
};
const advance = (ms: number): Promise<void> => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('SearchBox debounce and minimum length', () => {
  it('1fdcd72f AC-UI13 AC-G45 issues exactly one searchNodes request 250 ms after the last keystroke', async () => {
    const h = renderPanel(<Host />, { api: { searchNodes: vi.fn(async () => PAGE) } });
    type('v');
    await advance(100);
    type('va');
    await advance(100);
    type('val');
    await advance(SEARCH_DEBOUNCE_MS - 1);
    expect(h.fake.mocks.searchNodes).not.toHaveBeenCalled();
    await advance(1);
    expect(h.fake.mocks.searchNodes).toHaveBeenCalledTimes(1);
    expect(h.fake.mocks.searchNodes.mock.calls[0]?.[1]).toBe('val');
    await advance(1_000);
    expect(h.fake.mocks.searchNodes).toHaveBeenCalledTimes(1);
  });

  it('1fdcd72f AC-UI13 SEARCH_DEBOUNCE_MS is the 250 ms of the specification', () => {
    expect(SEARCH_DEBOUNCE_MS).toBe(250);
  });

  it('1fdcd72f AC-UI16 fewer than 2 characters issue no request, however long we wait', async () => {
    const h = renderPanel(<Host />);
    expect(SEARCH_MIN_CHARS).toBe(2);
    type('a');
    await advance(2_000);
    type('  ');
    await advance(2_000);
    expect(h.fake.mocks.searchNodes).not.toHaveBeenCalled();
    type('ab');
    await advance(SEARCH_DEBOUNCE_MS);
    expect(h.fake.mocks.searchNodes).toHaveBeenCalledTimes(1);
  });

  it('1fdcd72f AC-UI16 an unsupported source disables the input and never searches', async () => {
    const h = renderPanel(<Host supported={false} />);
    expect(input()).toBeDisabled();
    await advance(2_000);
    expect(h.fake.mocks.searchNodes).not.toHaveBeenCalled();
    expect(screen.getByTestId('search-status')).toHaveTextContent('Search is not supported by this source');
  });
});

describe('SearchBox combobox pattern', () => {
  async function open(onPick?: (h: SearchHit) => void, extra: { onReturnFocus?: () => void } = {}) {
    const h = renderPanel(<Host {...(onPick !== undefined && { onPick })} {...extra} />, { api: { searchNodes: vi.fn(async () => PAGE) } });
    input().focus();
    type('va');
    await advance(SEARCH_DEBOUNCE_MS);
    await advance(0);
    return h;
  }
  const activeId = (): string | null => input().getAttribute('aria-activedescendant');

  it('1fdcd72f AC-UI14 exposes combobox semantics: role, aria-expanded, aria-controls to a listbox with options', async () => {
    await open();
    expect(input()).toHaveAttribute('role', 'combobox');
    expect(input()).toHaveAttribute('aria-autocomplete', 'list');
    expect(input()).toHaveAttribute('aria-expanded', 'true');
    const list = screen.getByRole('listbox');
    expect(input().getAttribute('aria-controls')).toBe(list.id);
    expect(screen.getAllByRole('option')).toHaveLength(3);
  });

  it('1fdcd72f AC-UI14 aria-activedescendant tracks the option through Arrow, Home and End', async () => {
    await open();
    const opts = screen.getAllByRole('option');
    expect(activeId()).toBeNull();
    fireEvent.keyDown(input(), { key: 'ArrowDown' });
    expect(activeId()).toBe(opts[0]?.id);
    expect(opts[0]).toHaveAttribute('aria-selected', 'true');
    fireEvent.keyDown(input(), { key: 'ArrowDown' });
    expect(activeId()).toBe(opts[1]?.id);
    fireEvent.keyDown(input(), { key: 'End' });
    expect(activeId()).toBe(opts[2]?.id);
    fireEvent.keyDown(input(), { key: 'ArrowDown' });
    expect(activeId()).toBe(opts[0]?.id);
    fireEvent.keyDown(input(), { key: 'ArrowUp' });
    expect(activeId()).toBe(opts[2]?.id);
    fireEvent.keyDown(input(), { key: 'Home' });
    expect(activeId()).toBe(opts[0]?.id);
    expect(opts.filter((o) => o.getAttribute('aria-selected') === 'true')).toHaveLength(1);
  });

  it('1fdcd72f AC-UI14 AC-G45 Enter picks the active option and closes the list', async () => {
    const onPick = vi.fn();
    await open(onPick);
    fireEvent.keyDown(input(), { key: 'ArrowDown' });
    fireEvent.keyDown(input(), { key: 'ArrowDown' });
    fireEvent.keyDown(input(), { key: 'Enter' });
    expect(onPick).toHaveBeenCalledTimes(1);
    expect(onPick.mock.calls[0]?.[0].node.id).toBe('n2');
    expect(input()).toHaveAttribute('aria-expanded', 'false');
  });

  it('1fdcd72f AC-UI14 Enter with no active option picks nothing', async () => {
    const onPick = vi.fn();
    await open(onPick);
    fireEvent.keyDown(input(), { key: 'Enter' });
    expect(onPick).not.toHaveBeenCalled();
  });

  it('1fdcd72f AC-UI14 clicking an option picks it', async () => {
    const onPick = vi.fn();
    await open(onPick);
    fireEvent.click(screen.getByTestId('search-hit-n3'));
    expect(onPick.mock.calls[0]?.[0].node.id).toBe('n3');
  });

  it('1fdcd72f AC-UI14 AC-G45 Esc closes the list, then clears the text, then returns focus', async () => {
    const onReturnFocus = vi.fn();
    await open(undefined, { onReturnFocus });
    fireEvent.keyDown(input(), { key: 'Escape' });
    expect(input()).toHaveAttribute('aria-expanded', 'false');
    expect(input().value).toBe('va');
    fireEvent.keyDown(input(), { key: 'Escape' });
    expect(input().value).toBe('');
    expect(onReturnFocus).not.toHaveBeenCalled();
    fireEvent.keyDown(input(), { key: 'Escape' });
    expect(onReturnFocus).toHaveBeenCalledTimes(1);
  });

  it('1fdcd72f AC-UI14 the result count is announced in a status region', async () => {
    await open();
    expect(screen.getByTestId('search-status')).toHaveTextContent('3 results');
  });

  it('1fdcd72f AC-UI14 "/" focuses the input and selects its text, but not while typing in another field', async () => {
    renderPanel(
      <>
        <Host />
        <textarea aria-label="notes" />
      </>,
    );
    type('hello');
    document.body.focus();
    fireEvent.keyDown(document.body, { key: '/' });
    expect(document.activeElement).toBe(input());
    expect(input().selectionStart).toBe(0);
    expect(input().selectionEnd).toBe(5);
    const notes = screen.getByLabelText('notes');
    notes.focus();
    fireEvent.keyDown(notes, { key: '/' });
    expect(document.activeElement).toBe(notes);
  });
});

describe('SearchBox states', () => {
  it('1fdcd72f AC-UI14 reports "No matches" in a live region when the server finds nothing', async () => {
    renderPanel(<Host />, { api: { searchNodes: vi.fn(async () => ({ hits: [] })) } });
    type('zzz');
    await advance(SEARCH_DEBOUNCE_MS);
    await advance(0);
    expect(screen.getByTestId('search-status')).toHaveTextContent("No matches for 'zzz'");
  });

  it('1fdcd72f AC-UI14 shows a failed search with its code and a Retry that searches again', async () => {
    let calls = 0;
    const h = renderPanel(<Host />, {
      api: {
        searchNodes: vi.fn(async () => {
          calls += 1;
          if (calls === 1) throw new UiRequestError({ code: 'E_SOURCE_BUSY', message: 'busy now', retryable: true });
          return PAGE;
        }),
      },
    });
    type('abc');
    await advance(SEARCH_DEBOUNCE_MS);
    await advance(0);
    expect(screen.getByTestId('search-error')).toHaveTextContent('E_SOURCE_BUSY');
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await advance(0);
    expect(h.fake.mocks.searchNodes).toHaveBeenCalledTimes(2);
    expect(screen.getAllByRole('option')).toHaveLength(3);
  });

  it('1fdcd72f AC-UI14 says so when more results exist than the first page', async () => {
    renderPanel(<Host />, { api: { searchNodes: vi.fn(async () => ({ ...PAGE, next: 'c2' })) } });
    input().focus();
    type('abc');
    await advance(SEARCH_DEBOUNCE_MS);
    await advance(0);
    expect(screen.getByText('Showing first 3 - refine your search')).toBeInTheDocument();
  });

  it('1fdcd72f AC-UI14 restricts the request to the given kinds', async () => {
    const h = renderPanel(
      <SearchBox sourceId="s" supported kinds={[{ kind: 'entity', count: 1, propertyKeys: [], style: { colorKey: 0 } }]} value="abc" onValueChange={() => undefined} onPick={() => undefined} />,
    );
    await advance(SEARCH_DEBOUNCE_MS);
    expect(h.fake.mocks.searchNodes.mock.calls[0]?.[2]).toMatchObject({ kinds: ['entity'] });
  });
});

describe('SearchBox connected to the store', () => {
  async function connected(onCenterNode: (id: string) => void) {
    const h = renderPanel(<SearchBoxConnected onCenterNode={onCenterNode} />, {
      api: {
        searchNodes: vi.fn(async () => ({ hits: [hit('n1'), { node: meta('c1', 9), score: 0.5 }] })),
        getOverview: async () => ({ sourceId: 's', nodes: [], edges: [], stubs: [], truncated: false, watermark: 'w1' }),
        getNeighbourhood: vi.fn(async () => win([node('n1', { label: 'Label n1' })])),
      },
    });
    await act(async () => {
      await h.store.getState().setSource('s', SOURCE);
    });
    input().focus();
    type('val');
    await advance(SEARCH_DEBOUNCE_MS);
    await advance(0);
    return h;
  }

  it('1fdcd72f AC-UI15 AC-G45 picking a hit selects it, centres it and loads its neighbourhood (depth 1, both)', async () => {
    const onCenterNode = vi.fn();
    const h = await connected(onCenterNode);
    fireEvent.click(screen.getByTestId('search-hit-n1'));
    await advance(0);
    expect(h.store.getState().selectedId).toBe('n1');
    expect(onCenterNode).toHaveBeenCalledWith('n1');
    expect(h.fake.mocks.getNeighbourhood).toHaveBeenCalledTimes(1);
    const call = h.fake.mocks.getNeighbourhood.mock.calls[0];
    expect(call?.[0]).toBe('s');
    expect(call?.[1]).toBe('n1');
    expect(call?.[2]).toMatchObject({ depth: 1, direction: 'both' });
    expect(h.fake.mocks.getCommunityMembers).not.toHaveBeenCalled();
  });

  it('1fdcd72f AC-UI15 picking a meta-node loads its members instead of a neighbourhood', async () => {
    const h = await connected(vi.fn());
    fireEvent.click(screen.getByTestId('search-hit-c1'));
    await advance(0);
    expect(h.fake.mocks.getCommunityMembers).toHaveBeenCalledTimes(1);
    expect(h.fake.mocks.getCommunityMembers.mock.calls[0]?.[1]).toBe('c1');
    expect(h.fake.mocks.getNeighbourhood).not.toHaveBeenCalled();
  });

  it('1fdcd72f AC-G45 typing writes the query to the store (the URL bridge mirrors it as q)', async () => {
    const h = await connected(vi.fn());
    expect(h.store.getState().searchQuery).toBe('val');
  });
});

describe('SearchBox accessibility', () => {
  it('1fdcd72f AC-G46 AC-UI18 axe reports 0 serious or critical violations: idle, open with results, error, and unsupported', async () => {
    vi.useRealTimers();
    const idle = renderPanel(<main><SearchBox sourceId="s" supported value="" onValueChange={() => undefined} onPick={() => undefined} /></main>);
    expect(await seriousViolations(idle.container)).toEqual([]);
    idle.unmount();

    const unsupported = renderPanel(<main><SearchBox sourceId="s" supported={false} value="" onValueChange={() => undefined} onPick={() => undefined} /></main>);
    expect(await seriousViolations(unsupported.container)).toEqual([]);
    unsupported.unmount();

    const open = renderPanel(<main><SearchBox sourceId="s" supported value="val" onValueChange={() => undefined} onPick={() => undefined} /></main>, { api: { searchNodes: async () => PAGE } });
    input().focus();
    await open.findByText('Label n1');
    expect(screen.getByRole('combobox')).toHaveAttribute('aria-expanded', 'true');
    expect(await seriousViolations(open.container)).toEqual([]);
    open.unmount();

    const failing = renderPanel(<main><SearchBox sourceId="s" supported value="val" onValueChange={() => undefined} onPick={() => undefined} /></main>, {
      api: { searchNodes: async () => { throw new UiRequestError({ code: 'E_INTERNAL', message: 'x', retryable: false }); } },
    });
    await failing.findByTestId('search-error');
    expect(await seriousViolations(failing.container)).toEqual([]);
  });
});
