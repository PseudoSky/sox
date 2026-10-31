/**
 * Connected-panel corrections for 1fdcd72f (bucket G-9c). Seeded faults (red before green, recorded 2026-10-29):
 *   M2  connected inspector drops the selection on E_NOT_FOUND            -> "keeps 'This node no longer exists' visible" failed
 *   M4  opener ref kept when the canvas (document.body) held focus         -> "does not return focus to a stale opener" failed
 *   L8  focusInspectorHeading used an uncancelled requestAnimationFrame    -> "focuses the inspector heading without a timer" failed
 *   L8b same helper could focus the empty-state heading                    -> "never focuses the empty-state heading" failed
 *   m10 `void run.finally(...)` / `.loadMoreOverview().finally(...)`        -> "a rejecting expand ..." / "a rejecting load-more ..." failed
 *   M5  filters panel reported 'Loading filters' forever with no source    -> "says no source is selected" failed
 *   m7  native select fired setSource per arrow key                         -> "arrowing through sources switches once" failed
 *   m9  Escape closed the inspector only for a node selection               -> "Escape clears an edge-only selection" failed
 */
import { act, fireEvent, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { UiRequestError } from '../api/errors';
import { SOURCE, edge, meta, node, source, win } from '../test/builders';
import {
  CommunityOverviewConnected,
  FilterPanelConnected,
  NodeInspectorConnected,
  NodeTableStage,
  SourcePickerConnected,
  focusInspectorHeading,
} from './connected';
import { renderPanel, settle } from './render.testing';

async function withSource(h: ReturnType<typeof renderPanel>): Promise<void> {
  await act(async () => {
    await h.store.getState().setSource('s', SOURCE);
  });
  await settle();
}

describe('NodeInspectorConnected', () => {
  it('graph-ui-5 blind-review PAN-AC3 1fdcd72f AC-G46 keeps "This node no longer exists" visible instead of dropping the selection', async () => {
    const h = renderPanel(<NodeInspectorConnected />, {
      api: {
        getNode: async () => {
          throw new UiRequestError({ code: 'E_NOT_FOUND', message: 'gone', retryable: false });
        },
      },
    });
    await withSource(h);
    act(() => h.store.getState().select('n1'));
    await screen.findByText('This node no longer exists');
    await settle();
    expect(screen.getByText('This node no longer exists')).toBeInTheDocument();
    expect(h.store.getState().selectedId).toBe('n1');
    // A later selection replaces the message.
    act(() => h.store.getState().select(null));
    expect(screen.queryByText('This node no longer exists')).toBeNull();
  });

  it('1fdcd72f AC-G46 does not return focus to a stale opener when a canvas click (focus on body) selected the node', async () => {
    const h = renderPanel(
      <>
        <button type="button">first opener</button>
        <NodeInspectorConnected />
      </>,
    );
    await withSource(h);
    const opener = screen.getByRole('button', { name: 'first opener' });
    opener.focus();
    act(() => h.store.getState().select('n1'));
    // The user clicks the canvas: nothing focusable holds focus any more.
    act(() => opener.blur());
    expect(document.activeElement).toBe(document.body);
    act(() => h.store.getState().select('n2'));
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(document.activeElement).not.toBe(opener);
  });

  it('1fdcd72f AC-G46 still returns focus to the element that opened the node when that element held focus', async () => {
    const h = renderPanel(
      <>
        <button type="button">opener</button>
        <NodeInspectorConnected />
      </>,
    );
    await withSource(h);
    const opener = screen.getByRole('button', { name: 'opener' });
    opener.focus();
    act(() => h.store.getState().select('n1'));
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(document.activeElement).toBe(opener);
  });

  it('1fdcd72f AC-UI23 Escape clears an edge-only selection and a Close button is offered', async () => {
    const h = renderPanel(<NodeInspectorConnected />);
    await withSource(h);
    act(() => {
      h.store.getState().mergeWindow(win([node('a'), node('b')], [edge('a', 'b')]), { key: 'k', kind: 'overview', params: {} }, 99);
      h.store.setState({ selectedEdgeId: 'a|RELATES_TO|b' });
    });
    const inspector = await screen.findByTestId('node-inspector');
    expect(within(inspector).getByRole('button', { name: 'Close' })).toBeInTheDocument();
    fireEvent.keyDown(inspector, { key: 'Escape' });
    expect(h.store.getState().selectedEdgeId).toBeNull();
    expect(screen.getByTestId('node-inspector')).toHaveAttribute('data-state', 'empty');
  });

  it('1fdcd72f AC-UI25 a rejecting expand leaves no unhandled rejection, resets the pending state and reports through the store', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (e: unknown): void => {
      unhandled.push(e);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const h = renderPanel(<NodeInspectorConnected />, {
        api: {
          getOverview: async () => win([node('n1', { degree: 3 })]),
          getNode: async () => ({ node: node('n1', { degree: 3 }), props: {}, degree: { in: 1, out: 2, byRel: {} } }) },
      });
      await withSource(h);
      h.store.setState({ expandNeighbourhood: vi.fn(async () => Promise.reject(new Error('expand exploded'))) });
      act(() => h.store.getState().select('n1'));
      fireEvent.click(await screen.findByRole('button', { name: 'Expand neighbours' }));
      await settle();
      await new Promise((r) => setImmediate(r));
      expect(unhandled).toEqual([]);
      expect(screen.getByRole('button', { name: /Expand neighbours|Expand again/ })).toBeEnabled();
      const recorded = Object.values(h.store.getState().errors).map((e) => e.message);
      expect(recorded.join('|')).toContain('expand exploded');
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});

describe('focusInspectorHeading', () => {
  it('1fdcd72f AC-UI23 focuses the inspector heading without a timer when a row is opened from the keyboard', async () => {
    const raf = vi.spyOn(window, 'requestAnimationFrame');
    const h = renderPanel(
      <>
        <NodeTableStage />
        <NodeInspectorConnected />
      </>,
      { api: { getOverview: async () => win([node('a', { label: 'Alpha' }), node('b', { label: 'Bravo' })]) } },
    );
    await withSource(h);
    const row = screen.getByTestId('table-row-b');
    row.focus();
    act(() => {
      fireEvent.keyDown(row, { key: 'Enter' });
    });
    expect(document.activeElement).toBe(within(screen.getByTestId('node-inspector')).getByRole('heading', { level: 2 }));
    expect(document.activeElement).toHaveTextContent('Bravo');
    expect(raf).not.toHaveBeenCalled();
    raf.mockRestore();
  });

  it('1fdcd72f AC-UI23 never focuses the empty-state heading', async () => {
    const h = renderPanel(<NodeInspectorConnected />);
    await withSource(h);
    act(() => focusInspectorHeading());
    await settle();
    await new Promise((r) => setTimeout(r, 60)); // longer than one animation frame: a deferred focus would have landed
    expect(document.activeElement).toBe(document.body);
    expect(screen.getByTestId('node-inspector')).toHaveAttribute('data-state', 'empty');
  });
});

describe('FilterPanelConnected', () => {
  it('1fdcd72f AC-UI19 says no source is selected instead of loading forever', () => {
    renderPanel(<FilterPanelConnected />);
    expect(screen.queryByText('Loading filters')).toBeNull();
    expect(screen.getByText('No source selected')).toBeInTheDocument();
  });
});

describe('CommunityOverviewConnected', () => {
  it('1fdcd72f AC-UI26 a rejecting load-more leaves no unhandled rejection and resets the loading state', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (e: unknown): void => {
      unhandled.push(e);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const h = renderPanel(<CommunityOverviewConnected />, {
        api: { getOverview: async () => win([meta('c1', 5)], [], { next: 'c2' }) },
      });
      await withSource(h);
      h.store.setState({ loadMoreOverview: vi.fn(async () => Promise.reject(new Error('page exploded'))) });
      fireEvent.click(await screen.findByRole('button', { name: /Load more/ }));
      await settle();
      await new Promise((r) => setImmediate(r));
      expect(unhandled).toEqual([]);
      expect(screen.getByRole('button', { name: /Load more/ })).toBeEnabled();
      expect(h.store.getState().errors['overview']?.message).toContain('page exploded');
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});

describe('SourcePickerConnected', () => {
  it('1fdcd72f AC-G48 arrowing through sources switches once, on Enter (or blur), not once per arrow key', async () => {
    const a = source('a');
    const b = source('b');
    const c = source('c');
    const h = renderPanel(<SourcePickerConnected />, { api: { listSources: async () => [a, b, c] } });
    await act(async () => {
      await h.store.getState().setSource('a', a);
    });
    const setSource = vi.fn(async () => undefined);
    h.store.setState({ setSource });
    const select = (await screen.findByRole('combobox', { name: 'Source' })) as HTMLSelectElement;
    select.focus();
    fireEvent.keyDown(select, { key: 'ArrowDown' });
    fireEvent.change(select, { target: { value: 'b' } });
    fireEvent.keyUp(select, { key: 'ArrowDown' });
    fireEvent.keyDown(select, { key: 'ArrowDown' });
    fireEvent.change(select, { target: { value: 'c' } });
    fireEvent.keyUp(select, { key: 'ArrowDown' });
    expect(setSource).not.toHaveBeenCalled();
    expect(select.value).toBe('c'); // the draft is what the user sees
    fireEvent.keyDown(select, { key: 'Enter' });
    expect(setSource).toHaveBeenCalledTimes(1);
    expect(setSource.mock.calls[0]).toEqual(['c', c]);
  });

  it('1fdcd72f AC-G48 a pending keyboard choice commits on blur, and Escape abandons it', async () => {
    const a = source('a');
    const b = source('b');
    const h = renderPanel(<SourcePickerConnected />, { api: { listSources: async () => [a, b] } });
    await act(async () => {
      await h.store.getState().setSource('a', a);
    });
    const setSource = vi.fn(async () => undefined);
    h.store.setState({ setSource });
    const select = (await screen.findByRole('combobox', { name: 'Source' })) as HTMLSelectElement;
    select.focus();
    fireEvent.keyDown(select, { key: 'ArrowDown' });
    fireEvent.change(select, { target: { value: 'b' } });
    fireEvent.keyUp(select, { key: 'ArrowDown' });
    fireEvent.keyDown(select, { key: 'Escape' });
    expect(select.value).toBe('a');
    fireEvent.blur(select);
    expect(setSource).not.toHaveBeenCalled();

    fireEvent.keyDown(select, { key: 'ArrowDown' });
    fireEvent.change(select, { target: { value: 'b' } });
    fireEvent.keyUp(select, { key: 'ArrowDown' });
    fireEvent.blur(select);
    expect(setSource).toHaveBeenCalledTimes(1);
  });

  it('1fdcd72f AC-G48 a pointer choice (no key held) switches immediately', async () => {
    const a = source('a');
    const b = source('b');
    const h = renderPanel(<SourcePickerConnected />, { api: { listSources: async () => [a, b] } });
    await act(async () => {
      await h.store.getState().setSource('a', a);
    });
    const setSource = vi.fn(async () => undefined);
    h.store.setState({ setSource });
    const select = (await screen.findByRole('combobox', { name: 'Source' })) as HTMLSelectElement;
    fireEvent.change(select, { target: { value: 'b' } });
    expect(setSource).toHaveBeenCalledTimes(1);
  });

  it('1fdcd72f AC-G46 an unavailable source explains itself through a live status', async () => {
    const a = source('a');
    const down = source('down', { health: { state: 'unavailable', code: 'E_SOURCE_UNAVAILABLE', message: 'cannot open' } });
    const h = renderPanel(<SourcePickerConnected />, { api: { listSources: async () => [a, down] } });
    await act(async () => {
      await h.store.getState().setSource('a', a);
    });
    const select = (await screen.findByRole('combobox', { name: 'Source' })) as HTMLSelectElement;
    expect(screen.queryByRole('status')).toBeNull();
    fireEvent.change(select, { target: { value: 'down' } });
    const blocked = await screen.findByTestId('source-unavailable');
    expect(within(blocked).getByRole('status')).toHaveTextContent(/cannot open/);
  });
});
