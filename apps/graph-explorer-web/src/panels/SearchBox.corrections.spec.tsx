/**
 * SearchBox corrections for 1fdcd72f (bucket G-9c). Every test goes through the real providers and a fake `GraphApi`;
 * fake timers drive the debounce. Seeded faults (red before green, recorded 2026-10-29):
 *   H1a hits built from `search.data` regardless of the debounced value / placeholder  -> "hides the previous query's hits" failed
 *   H1b same, across a source switch (searchQuery survives setSource)                   -> "hides the previous source's hits" failed
 *   H1c activeIndex reset only on a debounced-value change                              -> "clears the highlight when fresh data lands" failed
 *   M1  connected pick() calls onCenterNode before expandNeighbourhood resolves        -> "centres a far hit only after ..." failed
 *   m6  active option never scrolled into view                                          -> "scrolls the active option into view" failed
 *   m8  connected passes [] for "every kind hidden", SearchBox reads [] as "every kind"  -> "every kind hidden ..." failed
 *   L7  Enter not guarded against IME composition                                        -> "ignores Enter while composing" failed
 *   M3  search error <p> inserted without a live role                                    -> "announces a search failure" failed
 */
import type { SearchHit, SearchPage } from '@adhd/sox-graph-source/wire';
import { act, fireEvent, screen } from '@testing-library/react';
import { useState, type ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UiRequestError } from '../api/errors';
import { SEARCH_DEBOUNCE_MS } from '../state/limits';
import { SCHEMA, SOURCE, deferred, edge, meta, node, source, win } from '../test/builders';
import { SearchBoxConnected } from './connected';
import { renderPanel } from './render.testing';
import { SearchBox } from './SearchBox';

const hit = (id: string): SearchHit => ({ node: node(id, { label: `Label ${id}` }), score: 1 });
const page = (...ids: string[]): SearchPage => ({ hits: ids.map(hit) });

function Host(props: { onPick?: (h: SearchHit) => void }): ReactElement {
  const [value, setValue] = useState('');
  return <SearchBox sourceId="s" supported value={value} onValueChange={setValue} onPick={props.onPick ?? (() => undefined)} />;
}

const input = (): HTMLInputElement => screen.getByTestId('search-input') as HTMLInputElement;
const type = (text: string): void => {
  fireEvent.change(input(), { target: { value: text } });
};
const advance = (ms: number): Promise<void> =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
const hitsOnScreen = (): string[] =>
  screen.queryAllByRole('option', { hidden: true }).map((o) => o.getAttribute('data-testid')?.replace('search-hit-', '') ?? '');

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('SearchBox never shows or picks results of another query or source (H1)', () => {
  it('1fdcd72f AC-G45 AC-UI14 hides the previous query\'s hits while the new one is debounced and in flight, and cannot pick them (connected)', async () => {
    const second = deferred<SearchPage>();
    const searchNodes = vi.fn(async (_s: string, q: string) => (q === 'val' ? page('n1', 'n2', 'n3') : second.promise));
    const onCenterNode = vi.fn();
    const h = renderPanel(<SearchBoxConnected onCenterNode={onCenterNode} />, { api: { searchNodes } });
    await act(async () => {
      await h.store.getState().setSource('s', SOURCE);
    });
    input().focus();
    type('val');
    await advance(SEARCH_DEBOUNCE_MS);
    await advance(0);
    expect(hitsOnScreen()).toEqual(['n1', 'n2', 'n3']);
    fireEvent.keyDown(input(), { key: 'ArrowDown' });
    expect(input()).toHaveAttribute('aria-activedescendant');

    type('valx');
    // The keystroke has not been debounced yet: the old list must already be gone.
    expect(hitsOnScreen()).toEqual([]);
    expect(input()).not.toHaveAttribute('aria-activedescendant');
    fireEvent.keyDown(input(), { key: 'Enter' });
    expect(h.store.getState().selectedId).toBeNull();

    await advance(SEARCH_DEBOUNCE_MS);
    // Request in flight: still no stale options (keepPreviousData would otherwise show the old page).
    expect(searchNodes.mock.calls.at(-1)?.[1]).toBe('valx');
    expect(hitsOnScreen()).toEqual([]);
    fireEvent.keyDown(input(), { key: 'ArrowDown' });
    fireEvent.keyDown(input(), { key: 'Enter' });
    expect(h.store.getState().selectedId).toBeNull();

    second.resolve(page('m1'));
    await advance(0);
    expect(hitsOnScreen()).toEqual(['m1']);
    expect(input()).not.toHaveAttribute('aria-activedescendant');
  });

  it('1fdcd72f AC-G45 clearing and retyping never resurfaces the cleared query\'s hits', async () => {
    const again = deferred<SearchPage>();
    let calls = 0;
    const searchNodes = vi.fn(async () => (++calls === 1 ? page('n1', 'n2') : again.promise));
    const h = renderPanel(<SearchBoxConnected />, { api: { searchNodes } });
    await act(async () => {
      await h.store.getState().setSource('s', SOURCE);
    });
    input().focus();
    type('val');
    await advance(SEARCH_DEBOUNCE_MS);
    await advance(0);
    expect(hitsOnScreen()).toEqual(['n1', 'n2']);
    type('');
    await advance(SEARCH_DEBOUNCE_MS);
    expect(hitsOnScreen()).toEqual([]);
    type('vb');
    expect(hitsOnScreen()).toEqual([]);
    await advance(SEARCH_DEBOUNCE_MS);
    expect(hitsOnScreen()).toEqual([]);
    again.resolve(page('b1'));
    await advance(0);
    expect(hitsOnScreen()).toEqual(['b1']);
  });

  it('1fdcd72f AC-G45 hides the previous source\'s hits after a source switch (searchQuery survives setSource) and does not pick them', async () => {
    const t = deferred<SearchPage>();
    const searchNodes = vi.fn(async (sourceId: string) => (sourceId === 's' ? page('n1', 'n2') : t.promise));
    const onCenterNode = vi.fn();
    const h = renderPanel(<SearchBoxConnected onCenterNode={onCenterNode} />, { api: { searchNodes } });
    await act(async () => {
      await h.store.getState().setSource('s', SOURCE);
    });
    input().focus();
    type('val');
    await advance(SEARCH_DEBOUNCE_MS);
    await advance(0);
    expect(hitsOnScreen()).toEqual(['n1', 'n2']);

    await act(async () => {
      await h.store.getState().setSource('t', source('t'));
    });
    await advance(SEARCH_DEBOUNCE_MS);
    expect(h.store.getState().searchQuery).toBe('val');
    expect(searchNodes.mock.calls.some((c) => c[0] === 't')).toBe(true);
    expect(hitsOnScreen()).toEqual([]);
    fireEvent.keyDown(input(), { key: 'ArrowDown' });
    fireEvent.keyDown(input(), { key: 'Enter' });
    expect(h.store.getState().selectedId).toBeNull();

    t.resolve(page('t1'));
    await advance(0);
    expect(hitsOnScreen()).toEqual(['t1']);
  });

  it('1fdcd72f AC-UI14 clears the highlight when fresh data lands for the same debounced text', async () => {
    const entityOnly: SearchPage = { hits: [hit('e1'), hit('e2'), hit('e3')] };
    const searchNodes = vi.fn(async (_s: string, _q: string, o?: { kinds?: readonly string[] }) => (o?.kinds !== undefined ? entityOnly : page('n1', 'n2', 'n3')));
    const props = { sourceId: 's', supported: true, value: 'val', onValueChange: () => undefined, onPick: () => undefined } as const;
    const h = renderPanel(<SearchBox {...props} />, { api: { searchNodes } });
    input().focus();
    await advance(SEARCH_DEBOUNCE_MS);
    await advance(0);
    fireEvent.keyDown(input(), { key: 'ArrowDown' });
    fireEvent.keyDown(input(), { key: 'ArrowDown' });
    expect(input()).toHaveAttribute('aria-activedescendant', expect.stringMatching(/-opt-1$/));

    h.rerender(<SearchBox {...props} kinds={[{ kind: 'entity', count: 1, propertyKeys: [], style: { colorKey: 0 } }]} />);
    await advance(0);
    await advance(0);
    expect(hitsOnScreen()).toEqual(['e1', 'e2', 'e3']);
    expect(input()).not.toHaveAttribute('aria-activedescendant');
  });
});

describe('SearchBox keyboard and live-region details', () => {
  it('1fdcd72f AC-UI14 scrolls the active option into view (block nearest)', async () => {
    const calls: Array<{ id: string; arg: unknown }> = [];
    const original = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = function (this: Element, arg?: boolean | ScrollIntoViewOptions) {
      calls.push({ id: this.id, arg });
    };
    try {
      renderPanel(<Host />, { api: { searchNodes: async () => page('n1', 'n2', 'n3') } });
      input().focus();
      type('val');
      await advance(SEARCH_DEBOUNCE_MS);
      await advance(0);
      fireEvent.keyDown(input(), { key: 'ArrowDown' });
      fireEvent.keyDown(input(), { key: 'ArrowDown' });
      const active = input().getAttribute('aria-activedescendant');
      expect(active).toMatch(/-opt-1$/);
      expect(calls.at(-1)).toEqual({ id: active, arg: { block: 'nearest' } });
    } finally {
      Element.prototype.scrollIntoView = original;
    }
  });

  it('1fdcd72f AC-UI14 does not throw where scrollIntoView is missing (jsdom)', async () => {
    renderPanel(<Host />, { api: { searchNodes: async () => page('n1', 'n2') } });
    input().focus();
    type('val');
    await advance(SEARCH_DEBOUNCE_MS);
    await advance(0);
    expect(() => fireEvent.keyDown(input(), { key: 'ArrowDown' })).not.toThrow();
  });

  it('1fdcd72f AC-UI14 ignores Enter while composing (IME) and picks on a plain Enter', async () => {
    const onPick = vi.fn();
    renderPanel(<Host onPick={onPick} />, { api: { searchNodes: async () => page('n1', 'n2') } });
    input().focus();
    type('val');
    await advance(SEARCH_DEBOUNCE_MS);
    await advance(0);
    fireEvent.keyDown(input(), { key: 'ArrowDown' });
    fireEvent.keyDown(input(), { key: 'Enter', isComposing: true });
    expect(onPick).not.toHaveBeenCalled();
    fireEvent.keyDown(input(), { key: 'Enter' });
    expect(onPick).toHaveBeenCalledTimes(1);
  });

  it('1fdcd72f AC-G46 announces a search failure through a live alert', async () => {
    renderPanel(<SearchBox sourceId="s" supported value="val" onValueChange={() => undefined} onPick={() => undefined} />, {
      api: {
        searchNodes: async () => {
          throw new UiRequestError({ code: 'E_INTERNAL', message: 'boom', retryable: false });
        },
      },
    });
    await advance(SEARCH_DEBOUNCE_MS);
    await advance(0);
    const alert = screen.getByTestId('search-error');
    expect(alert).toHaveAttribute('role', 'alert');
  });
});

describe('SearchBox kind filter: "no filter" is not "none visible" (m8)', () => {
  const ALL = SCHEMA.kinds.map((k) => k.kind);

  async function connected() {
    const searchNodes = vi.fn(async () => page('n1'));
    const h = renderPanel(<SearchBoxConnected />, { api: { searchNodes } });
    await act(async () => {
      await h.store.getState().setSource('s', SOURCE);
    });
    return { h, searchNodes };
  }

  it('1fdcd72f AC-G47 every kind hidden (applied to the server) issues no search and says why', async () => {
    const { h, searchNodes } = await connected();
    act(() => {
      h.store.getState().setApplyFiltersToServer(true);
      h.store.getState().setFilters(ALL, []);
    });
    input().focus();
    type('val');
    await advance(SEARCH_DEBOUNCE_MS);
    await advance(0);
    expect(searchNodes).not.toHaveBeenCalled();
    expect(hitsOnScreen()).toEqual([]);
    expect(screen.getByTestId('search-status')).toHaveTextContent(/every kind is hidden/i);
  });

  it('1fdcd72f AC-G47 nothing hidden searches every kind (no kinds parameter); some hidden narrows to the visible kinds', async () => {
    const { h, searchNodes } = await connected();
    input().focus();
    type('val');
    await advance(SEARCH_DEBOUNCE_MS);
    await advance(0);
    expect(searchNodes).toHaveBeenCalledTimes(1);
    expect((searchNodes.mock.calls[0] as unknown[])[2]).not.toHaveProperty('kinds');

    act(() => {
      h.store.getState().setApplyFiltersToServer(true);
      h.store.getState().setFilters(['claim', 'community'], []);
    });
    await advance(0);
    await advance(0);
    expect((searchNodes.mock.calls.at(-1) as unknown[])[2]).toMatchObject({ kinds: ['entity'] });
  });
});

describe('connected pick centres only once the node is in the store (M1)', () => {
  it('1fdcd72f AC-UI15 AC-G45 centres a far hit only after its neighbourhood has resolved and the node exists', async () => {
    const neighbourhood = deferred<ReturnType<typeof win>>();
    const searchNodes = vi.fn(async () => page('far1'));
    const getNeighbourhood = vi.fn(async () => neighbourhood.promise);
    const seen: Array<{ id: string; inStore: boolean }> = [];
    const onCenterNode = (id: string): void => {
      seen.push({ id, inStore: view.store.getState().nodes[id] !== undefined });
    };
    const view = renderPanel(<SearchBoxConnected onCenterNode={onCenterNode} />, { api: { searchNodes, getNeighbourhood } });
    await act(async () => {
      await view.store.getState().setSource('s', SOURCE);
    });
    input().focus();
    type('far');
    await advance(SEARCH_DEBOUNCE_MS);
    await advance(0);
    expect(view.store.getState().nodes['far1']).toBeUndefined();

    fireEvent.click(screen.getByTestId('search-hit-far1'));
    await advance(0);
    expect(getNeighbourhood).toHaveBeenCalledTimes(1);
    expect(seen).toEqual([]); // still waiting: the node is not in the graph yet

    neighbourhood.resolve(win([node('far1'), node('x')], [edge('far1', 'x')]));
    await advance(0);
    await advance(0);
    expect(seen).toEqual([{ id: 'far1', inStore: true }]);
  });

  it('1fdcd72f AC-UI15 centres a loaded community hit after its members have loaded', async () => {
    const onCenterNode = vi.fn();
    const h = renderPanel(<SearchBoxConnected onCenterNode={onCenterNode} />, {
      api: {
        searchNodes: async () => ({ hits: [{ node: meta('c1', 9), score: 1 }] }),
        getOverview: async () => win([meta('c1', 9)]),
      },
    });
    await act(async () => {
      await h.store.getState().setSource('s', SOURCE);
    });
    input().focus();
    type('com');
    await advance(SEARCH_DEBOUNCE_MS);
    await advance(0);
    fireEvent.click(screen.getByTestId('search-hit-c1'));
    await advance(0);
    await advance(0);
    expect(h.fake.mocks.getCommunityMembers).toHaveBeenCalledTimes(1);
    expect(onCenterNode).toHaveBeenCalledWith('c1');
  });

  it('1fdcd72f AC-UI15 a rejecting expand is reported once and its retry runs the expand again', async () => {
    const h = renderPanel(<SearchBoxConnected onCenterNode={() => undefined} />, { api: { searchNodes: async () => page('far1') } });
    await act(async () => {
      await h.store.getState().setSource('s', SOURCE);
    });
    const expand = vi.fn(async () => Promise.reject(new Error('expand exploded')));
    h.store.setState({ expandNeighbourhood: expand });
    input().focus();
    type('far');
    await advance(SEARCH_DEBOUNCE_MS);
    await advance(0);
    fireEvent.click(screen.getByTestId('search-hit-far1'));
    await advance(0);
    await advance(0);
    expect(expand).toHaveBeenCalledTimes(1);
    expect(Object.values(h.store.getState().errors).map((e) => e.message).join('|')).toContain('expand exploded');
    await act(async () => {
      await h.store.getState().retryFailed();
    });
    expect(expand).toHaveBeenCalledTimes(2); // a fresh call, not the same rejected promise awaited again
  });

  it('1fdcd72f AC-UI15 never asks the camera to centre a node that failed to load, and leaks no rejection', async () => {
    const onCenterNode = vi.fn();
    const unhandled: unknown[] = [];
    const onUnhandled = (e: unknown): void => {
      unhandled.push(e);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const view = renderPanel(<SearchBoxConnected onCenterNode={onCenterNode} />, {
        api: {
          searchNodes: async () => page('far1'),
          getNeighbourhood: async () => {
            throw new UiRequestError({ code: 'E_INTERNAL', message: 'nope', retryable: false });
          },
        },
      });
      await act(async () => {
        await view.store.getState().setSource('s', SOURCE);
      });
      input().focus();
      type('far');
      await advance(SEARCH_DEBOUNCE_MS);
      await advance(0);
      fireEvent.click(screen.getByTestId('search-hit-far1'));
      await advance(0);
      await advance(0);
      expect(onCenterNode).not.toHaveBeenCalled();
      vi.useRealTimers();
      await new Promise((r) => setImmediate(r));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});
