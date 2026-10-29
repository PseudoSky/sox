/**
 * The panels assembled through the shell's slots (1fdcd72f; AC-G46, AC-UI18 page-level axe, AC-UI32 wiring, AC-UI44 test
 * ids, AC-UI39 / AC-UI40 banners end to end). Only the assembled render can catch duplicate landmark names, a banner
 * that never reaches the screen, or a slot the shell does not honour. Seeded faults (red before green, recorded
 * 2026-10-29):
 *   F28 createPanelSlots omits `banners` (shell falls back)      -> "a truncated and clamped window raises banners that the BannerStack renders" failed
 *   F29 RefreshControlConnected ignores store.refreshing         -> "Refresh shows busy while the store is refreshing" failed
 *   F30 FilterPanel root drops data-testid="filter-panel"       -> "stable test ids" failed
 */
import type { GraphWindow } from '@adhd/sox-graph-source/wire';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { UiRequestError } from '../api/errors';
import { GraphExplorerApp } from '../app/GraphExplorerApp';
import { useGraphStoreApi } from '../state/context';
import type { GraphStore } from '../state/store';
import { edge, fakeApi, meta, node, win } from '../test/builders';
import type { GraphApi } from '../api/graph-api';
import { seriousViolations } from './a11y.testing';
import { NodeTableStage, createPanelSlots } from './connected';
import { formatClock } from './format';

let captured: GraphStore | null = null;
function StoreProbe(): null {
  captured = useGraphStoreApi();
  return null;
}
const storeNow = (): GraphStore => {
  if (captured === null) throw new Error('store probe did not mount');
  return captured;
};

const OVERVIEW: GraphWindow = win(
  [node('a', { label: 'Alpha', kind: 'entity', degree: 2, communityId: 'c1' }), node('b', { label: 'Bravo', kind: 'claim', degree: 1 }), meta('c1', 40, { label: 'Auth' })],
  [edge('a', 'b')],
  { truncated: true, clamped: { requestedMaxNodes: 5000, appliedMaxNodes: 2000 }, next: 'o2' },
);

async function mount(api: Partial<GraphApi> = {}, options: { onRefresh?: () => void | Promise<void> } = {}) {
  const fake = fakeApi({ getOverview: async () => OVERVIEW, getNode: async (_s, id) => ({ node: node(id, { label: id === 'a' ? 'Alpha' : id }), props: { team: 'auth' }, degree: { in: 1, out: 1, byRel: { RELATES_TO: { in: 1, out: 1 } } }, related: [{ label: 'Next', nodeId: 'b' }] }), ...api });
  const slots = {
    ...createPanelSlots({ ...(options.onRefresh !== undefined && { onRefresh: options.onRefresh }), lod: 1, renderer: 'sigma 4' }),
    overlays: (
      <>
        {createPanelSlots().overlays}
        <StoreProbe />
      </>
    ),
    stage: ({ view }: { view: 'graph' | 'table' }) => (view === 'table' ? <NodeTableStage /> : <div role="img" aria-label="Graph canvas placeholder" />),
  };
  const view = render(<GraphExplorerApp api={fake.api} theme={{ storage: null }} probeWebGl2={() => true} slots={slots} />);
  await screen.findByTestId('kind-entity');
  return { fake, ...view };
}

beforeEach(() => {
  captured = null;
  window.history.replaceState(null, '', '/');
});

describe('assembled panels', () => {
  it('1fdcd72f AC-UI44 the stable test ids of the panels exist in the assembled page', async () => {
    await mount();
    for (const id of ['source-picker', 'search-input', 'node-inspector', 'filter-panel', 'community-overview', 'legend', 'refresh-control', 'status-bar']) {
      expect(screen.getByTestId(id), id).toBeInTheDocument();
    }
    fireEvent.click(screen.getByRole('button', { name: 'Table' }));
    expect(await screen.findByTestId('node-table')).toBeInTheDocument();
  });

  it('1fdcd72f AC-UI44 error-details carries its test id when an error is shown', async () => {
    await mount({ getSchema: async () => { throw new UiRequestError({ code: 'E_INTERNAL', message: 'schema down', retryable: true }); } }).catch(() => undefined);
    expect(await screen.findByTestId('error-details')).toHaveTextContent('E_INTERNAL');
  });

  it('1fdcd72f AC-UI39 AC-G46 a truncated and clamped window raises banners that the BannerStack renders', async () => {
    await mount();
    expect(await screen.findByTestId('banner-stack')).toBeInTheDocument();
    expect(await screen.findByTestId('banner-clamped')).toHaveTextContent('Requested 5,000, limited to 2,000');
    expect(screen.getByTestId('banner-truncated')).toHaveTextContent('Showing 3 of 12,034 nodes');
  });

  it('1fdcd72f AC-UI39 dismissing a banner removes it and keeps it dismissed', async () => {
    await mount();
    const clamped = await screen.findByTestId('banner-clamped');
    fireEvent.click(within(clamped).getByRole('button', { name: /Dismiss/ }));
    expect(screen.queryByTestId('banner-clamped')).toBeNull();
  });

  it('1fdcd72f AC-UI40 an exhausted network failure shows the offline banner whose Retry re-issues the failed request', async () => {
    let fail = true;
    await mount({
      getOverview: vi.fn(async () => {
        if (fail) throw new UiRequestError({ code: 'E_NETWORK', message: 'offline', retryable: true });
        return OVERVIEW;
      }),
    }).catch(() => undefined);
    const offline = await screen.findByTestId('banner-offline');
    expect(offline).toHaveTextContent('Cannot reach the server');
    fail = false;
    fireEvent.click(within(offline).getByRole('button', { name: 'Retry' }));
    await vi.waitFor(() => expect(screen.queryByTestId('banner-offline')).toBeNull());
  });

  it('1fdcd72f AC-UI32 Refresh shows "Updated <time>" from the store, calls the injected refresh, and the new time follows', async () => {
    const onRefresh = vi.fn(async () => {
      await storeNow().getState().loadOverview();
    });
    const { fake } = await mount({}, { onRefresh });
    await vi.waitFor(() => expect(storeNow().getState().lastFetchedAt).not.toBeNull());
    const first = storeNow().getState().lastFetchedAt as number;
    expect(screen.getByTestId('refresh-time')).toHaveTextContent(`Updated ${formatClock(first)}`);
    const before = fake.mocks.getOverview.mock.calls.length;
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    });
    expect(onRefresh).toHaveBeenCalledTimes(1);
    expect(fake.mocks.getOverview.mock.calls.length).toBe(before + 1);
    const second = storeNow().getState().lastFetchedAt as number;
    expect(second).toBeGreaterThanOrEqual(first);
    expect(screen.getByTestId('refresh-time')).toHaveTextContent(`Updated ${formatClock(second)}`);
  });

  it('1fdcd72f AC-UI32 Refresh shows busy while the store is refreshing and is disabled without a refresh handler', async () => {
    await mount();
    expect(screen.getByRole('button', { name: 'Refresh' })).toBeDisabled();
    act(() => storeNow().getState().setRefreshing(true));
    const button = screen.getByRole('button', { name: 'Refreshing' });
    expect(button).toHaveAttribute('aria-busy', 'true');
    act(() => storeNow().getState().setRefreshing(false));
    expect(screen.getByRole('button', { name: 'Refresh' })).not.toHaveAttribute('aria-busy');
  });

  it('1fdcd72f AC-UI32 Refresh is disabled while the offline banner is up', async () => {
    await mount({}, { onRefresh: vi.fn() });
    expect(screen.getByRole('button', { name: 'Refresh' })).toBeEnabled();
    act(() => storeNow().getState().pushBanner({ id: 'offline', kind: 'offline', severity: 'error', text: 'Cannot reach the server', dismissible: false }));
    expect(screen.getByRole('button', { name: 'Refresh' })).toBeDisabled();
  });

  it('1fdcd72f AC-UI33 the announcer renders what the store announces', async () => {
    await mount();
    await vi.waitFor(() => expect(screen.getByTestId('announcer-polite')).toHaveTextContent(/Loaded 3 items/));
  });

  it('1fdcd72f AC-G46 the status bar shows counts from the store and the canvas facts it was given', async () => {
    await mount();
    expect(screen.getByTestId('status-bar')).toHaveTextContent('3 shown · 12,034 total · LOD 1 · renderer: sigma 4');
  });

  it('1fdcd72f AC-UI42 the theme toggle cycles the theme through the shell provider', async () => {
    await mount();
    const toggle = screen.getByTestId('theme-toggle');
    expect(toggle).toHaveTextContent('Theme: system');
    fireEvent.click(toggle);
    expect(toggle).toHaveTextContent('Theme: light');
    expect(document.documentElement.dataset['theme']).toBe('light');
    fireEvent.click(toggle);
    expect(document.documentElement.dataset['theme']).toBe('dark');
  });

  it('1fdcd72f AC-UI41 the Graph option is unavailable without WebGL2, and "t" toggles the view', async () => {
    await mount();
    expect(screen.getByRole('button', { name: 'Graph' })).toHaveAttribute('aria-pressed', 'true');
    fireEvent.keyDown(document.body, { key: 't' });
    expect(screen.getByRole('button', { name: 'Table' })).toHaveAttribute('aria-pressed', 'true');
    act(() => storeNow().getState().setWebGl2Available(false));
    expect(screen.getByRole('button', { name: 'Graph' })).toBeDisabled();
    fireEvent.keyDown(document.body, { key: 't' });
    expect(screen.getByRole('button', { name: 'Table' })).toHaveAttribute('aria-pressed', 'true');
  });
});

describe('assembled panels accessibility', () => {
  it('1fdcd72f AC-G46 AC-UI18 axe reports 0 serious or critical violations on the whole assembled page: loaded, selected, table, offline', async () => {
    const { container } = await mount();
    expect(await seriousViolations(container)).toEqual([]);

    act(() => storeNow().getState().select('a'));
    await screen.findByText('Next');
    expect(await seriousViolations(container)).toEqual([]);

    act(() => storeNow().getState().selectEdge('a|RELATES_TO|b'));
    expect(await seriousViolations(container)).toEqual([]);

    fireEvent.click(screen.getByRole('button', { name: 'Table' }));
    await screen.findByTestId('node-table');
    expect(await seriousViolations(container)).toEqual([]);

    act(() => storeNow().getState().pushBanner({ id: 'offline', kind: 'offline', severity: 'error', text: 'Cannot reach the server', actions: [{ id: 'retry', label: 'Retry' }], dismissible: false }));
    expect(await seriousViolations(container)).toEqual([]);
  });

  it('1fdcd72f AC-G46 the page has exactly one h1, one banner, one main, one complementary and one contentinfo landmark with unique names', async () => {
    const { container } = await mount();
    expect(container.querySelectorAll('h1')).toHaveLength(1);
    expect(screen.getAllByRole('banner')).toHaveLength(1);
    expect(screen.getAllByRole('main')).toHaveLength(1);
    expect(screen.getAllByRole('complementary')).toHaveLength(1);
    expect(screen.getAllByRole('contentinfo')).toHaveLength(1);
    const names = screen.getAllByRole('region').map((r) => r.getAttribute('aria-label') ?? r.getAttribute('aria-labelledby'));
    expect(new Set(names).size).toBe(names.length);
  });
});
