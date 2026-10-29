/**
 * FilterPanel (1fdcd72f; AC-G47, AC-UI19, AC-G46 axe). The integration cases mount the real shell
 * (GraphExplorerApp: store, UrlStateBridge, query client) with a fake `GraphApi`, so the request parameters and the URL
 * are observed, not inferred. Seeded faults (red before green, recorded 2026-10-29):
 *   F13 FilterPanelConnected toggles kinds on the rel handler     -> "toggling a kind hides it" / URL tests failed
 *   F14 apply-to-server toggle is a no-op                         -> "turning off Also apply to new requests" failed
 *   F15 FilterPanel renders the Reset button always enabled       -> "Reset is disabled when nothing is hidden" failed
 */
import type { SourceInfo } from '@adhd/sox-graph-source/wire';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { UiRequestError } from '../api/errors';
import { GraphExplorerApp } from '../app/GraphExplorerApp';
import { SCHEMA, SOURCE, fakeApi, node, win } from '../test/builders';
import { seriousViolations } from './a11y.testing';
import { FilterPanel, type FilterPanelProps } from './FilterPanel';
import { FilterPanelConnected } from './connected';
import { renderPanel } from './render.testing';
import { useGraphStoreApi } from '../state/context';
import type { GraphStore } from '../state/store';

// The shell owns the store and mounts the panel through a slot, so a probe in the same slot hands the store to the test.
let captured: GraphStore | null = null;
function StoreProbe(): null {
  captured = useGraphStoreApi();
  return null;
}
async function storeOf(): Promise<GraphStore> {
  await vi.waitFor(() => expect(captured).not.toBeNull());
  return captured as unknown as GraphStore;
}
const railSlots = { rail: (<><FilterPanelConnected /><StoreProbe /></>) };

function props(over: Partial<FilterPanelProps> = {}): FilterPanelProps {
  return {
    schema: { status: 'success', data: SCHEMA },
    visibleKindCounts: { entity: 812, claim: 340 },
    visibleRelCounts: { RELATES_TO: 7 },
    hiddenKinds: new Set(),
    hiddenRels: new Set(),
    onToggleKind: vi.fn(),
    onToggleRel: vi.fn(),
    onSoloKind: vi.fn(),
    onReset: vi.fn(),
    applyToServer: true,
    ...over,
  };
}

describe('FilterPanel view', () => {
  it('1fdcd72f AC-UI19 lists every kind and relation with its in-window count, checked unless hidden', () => {
    render(<FilterPanel {...props({ hiddenKinds: new Set(['claim']), hiddenRels: new Set(['MEMBER_OF']) })} />);
    expect(screen.getByRole('checkbox', { name: /^entity\s*812$/ })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: /^claim\s*340$/ })).not.toBeChecked();
    expect(screen.getByRole('checkbox', { name: /^community\s*0$/ })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: /^RELATES_TO\s*7$/ })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: /^MEMBER_OF\s*0$/ })).not.toBeChecked();
  });

  it('1fdcd72f AC-UI19 toggles, solo and reset report the user intent', () => {
    const p = props({ hiddenKinds: new Set(['claim']) });
    render(<FilterPanel {...p} />);
    fireEvent.click(screen.getByTestId('kind-entity'));
    expect(p.onToggleKind).toHaveBeenCalledWith('entity');
    fireEvent.click(screen.getByTestId('rel-MEMBER_OF'));
    expect(p.onToggleRel).toHaveBeenCalledWith('MEMBER_OF');
    fireEvent.click(screen.getByRole('button', { name: 'Show only claim' }));
    expect(p.onSoloKind).toHaveBeenCalledWith('claim');
    fireEvent.click(screen.getByRole('button', { name: 'Reset filters' }));
    expect(p.onReset).toHaveBeenCalledTimes(1);
  });

  it('1fdcd72f AC-UI19 Reset is disabled when nothing is hidden', () => {
    render(<FilterPanel {...props()} />);
    expect(screen.getByRole('button', { name: 'Reset filters' })).toBeDisabled();
  });

  it('1fdcd72f AC-UI19 the apply-to-server checkbox reports its new value and is inert without a handler', () => {
    const onToggleApplyToServer = vi.fn();
    const { rerender } = render(<FilterPanel {...props({ onToggleApplyToServer })} />);
    fireEvent.click(screen.getByTestId('apply-to-server'));
    expect(onToggleApplyToServer).toHaveBeenCalledWith(false);
    rerender(<FilterPanel {...props()} />);
    expect(screen.getByTestId('apply-to-server')).toBeDisabled();
  });

  it('1fdcd72f AC-UI19 offers "Refresh with filters" only when a handler is supplied', () => {
    const onRefreshWithFilters = vi.fn();
    const { rerender } = render(<FilterPanel {...props()} />);
    expect(screen.queryByRole('button', { name: 'Refresh with filters' })).toBeNull();
    rerender(<FilterPanel {...props({ onRefreshWithFilters })} />);
    fireEvent.click(screen.getByRole('button', { name: 'Refresh with filters' }));
    expect(onRefreshWithFilters).toHaveBeenCalledTimes(1);
  });

  it('1fdcd72f AC-UI19 loading, empty and error states', () => {
    const { rerender } = render(<FilterPanel {...props({ schema: { status: 'loading' } })} />);
    expect(screen.getByTestId('filter-panel')).toHaveAttribute('aria-busy', 'true');
    rerender(<FilterPanel {...props({ schema: { status: 'success', data: { ...SCHEMA, kinds: [], rels: [] } } })} />);
    expect(screen.getByText('No kinds reported')).toBeInTheDocument();
    const onRetry = vi.fn();
    rerender(<FilterPanel {...props({ schema: { status: 'error', error: { code: 'E_INTERNAL', message: 'down', retryable: true } }, onRetry })} />);
    expect(screen.getByTestId('error-details')).toHaveTextContent('E_INTERNAL');
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('1fdcd72f AC-G46 AC-UI18 axe reports 0 serious or critical violations: loaded, hidden, loading, empty, error', async () => {
    const states: FilterPanelProps[] = [
      props(),
      props({ hiddenKinds: new Set(['claim']), hiddenRels: new Set(['MEMBER_OF']), onToggleApplyToServer: vi.fn(), onRefreshWithFilters: vi.fn() }),
      props({ schema: { status: 'loading' } }),
      props({ schema: { status: 'success', data: { ...SCHEMA, kinds: [], rels: [] } } }),
      props({ schema: { status: 'error', error: { code: 'E_INTERNAL', message: 'x', retryable: true } }, onRetry: vi.fn() }),
    ];
    for (const p of states) {
      const v = render(<main><FilterPanel {...p} /></main>);
      expect(await seriousViolations(v.container)).toEqual([]);
      v.unmount();
    }
  });
});

describe('FilterPanel connected to the store', () => {
  it('1fdcd72f AC-UI19 toggling a kind hides it in the store and the checkbox follows', async () => {
    const h = renderPanel(<FilterPanelConnected />);
    await h.store.getState().setSource('s', SOURCE);
    fireEvent.click(await screen.findByTestId('kind-claim'));
    expect(h.store.getState().hiddenKinds).toEqual(['claim']);
    expect(screen.getByTestId('kind-claim')).not.toBeChecked();
    fireEvent.click(screen.getByRole('button', { name: 'Reset filters' }));
    expect(h.store.getState().hiddenKinds).toEqual([]);
  });

  it('1fdcd72f AC-UI19 "Show only" keeps a single kind and a retry after a failed schema reloads it', async () => {
    let calls = 0;
    const h = renderPanel(<FilterPanelConnected />, {
      api: {
        getSchema: vi.fn(async () => {
          calls += 1;
          if (calls === 1) throw new UiRequestError({ code: 'E_SOURCE_BUSY', message: 'busy', retryable: true });
          return SCHEMA;
        }),
      },
    });
    await act(async () => {
      await h.store.getState().setSource('s', SOURCE);
    });
    expect(screen.getByTestId('error-details')).toHaveTextContent('E_SOURCE_BUSY');
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Show only claim' }));
    expect(h.store.getState().hiddenKinds).toEqual(['community', 'entity']);
  });
});

describe('FilterPanel end to end: request parameters and URL', () => {
  const sources: SourceInfo[] = [SOURCE];

  async function boot() {
    window.history.replaceState(null, '', '/');
    const fake = fakeApi({
      listSources: async () => sources,
      getOverview: async () => win([node('n1')]),
      getNeighbourhood: async (_s, id) => win([node(id)]),
    });
    const view = render(<GraphExplorerApp api={fake.api} theme={{ storage: null }} slots={railSlots} />);
    await screen.findByTestId('kind-entity');
    return { fake, ...view };
  }

  beforeEach(() => {
    captured = null;
    window.history.replaceState(null, '', '/');
  });

  it('1fdcd72f AC-UI19 AC-G47 with nothing hidden a neighbourhood request carries neither kinds nor rels', async () => {
    const { fake } = await boot();
    const store = await storeOf();
    await act(async () => store.getState().expandNeighbourhood('n1'));
    const q = fake.mocks.getNeighbourhood.mock.calls[0]?.[2] ?? {};
    expect('kinds' in q).toBe(false);
    expect('rels' in q).toBe(false);
  });

  it('1fdcd72f AC-UI19 AC-G47 hiding a kind and a relation narrows the next neighbourhood request exactly and writes hk / hr to the URL', async () => {
    const { fake } = await boot();
    fireEvent.click(screen.getByTestId('kind-claim'));
    fireEvent.click(screen.getByTestId('rel-MEMBER_OF'));
    expect(window.location.search).toContain('hk=claim');
    expect(window.location.search).toContain('hr=MEMBER_OF');
    const store = await storeOf();
    await act(async () => store.getState().expandNeighbourhood('n1'));
    const q = fake.mocks.getNeighbourhood.mock.calls[0]?.[2];
    expect(q?.kinds).toEqual(['entity', 'community']);
    expect(q?.rels).toEqual(['RELATES_TO']);
  });

  it('1fdcd72f AC-UI19 AC-G47 Reset filters restores the omitted parameters and clears hk / hr from the URL', async () => {
    const { fake } = await boot();
    fireEvent.click(screen.getByTestId('kind-claim'));
    expect(window.location.search).toContain('hk=claim');
    fireEvent.click(screen.getByRole('button', { name: 'Reset filters' }));
    expect(window.location.search).not.toContain('hk=');
    const store = await storeOf();
    await act(async () => store.getState().expandNeighbourhood('n1'));
    expect('kinds' in (fake.mocks.getNeighbourhood.mock.calls[0]?.[2] ?? {})).toBe(false);
  });

  it('1fdcd72f AC-UI19 turning off "Also apply to new requests" keeps the hiding client-side only', async () => {
    const { fake } = await boot();
    fireEvent.click(screen.getByTestId('kind-claim'));
    fireEvent.click(screen.getByTestId('apply-to-server'));
    const store = await storeOf();
    await act(async () => store.getState().expandNeighbourhood('n1'));
    const q = fake.mocks.getNeighbourhood.mock.calls[0]?.[2] ?? {};
    expect('kinds' in q).toBe(false);
    expect(store.getState().hiddenKinds).toEqual(['claim']);
  });

  it('1fdcd72f AC-UI19 a hidden kind in the URL is restored as an unchecked box on load', async () => {
    window.history.replaceState(null, '', '/?hk=claim');
    const fake = fakeApi({ listSources: async () => sources, getOverview: async () => win([node('n1')]) });
    render(<GraphExplorerApp api={fake.api} theme={{ storage: null }} slots={railSlots} />);
    const box = await screen.findByTestId('kind-claim');
    await vi.waitFor(() => expect(box).not.toBeChecked());
  });
});
