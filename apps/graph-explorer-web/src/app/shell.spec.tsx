import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BASE, errorResponse, fakeFetch, jsonResponse } from '../test/fakes';
import { SCHEMA, SOURCE, fakeApi, meta, win } from '../test/builders';
import { UiRequestError } from '../api/errors';
import { useGraphStore } from '../state/context';
import type { LayoutEngine } from '../state/layout-engine';
import { GraphExplorerApp } from './GraphExplorerApp';
import { useTheme } from './theme';

beforeEach(() => window.history.replaceState(null, '', '/'));
afterEach(() => vi.restoreAllMocks());

function transport() {
  return fakeFetch((req) => {
    const path = new URL(req.url).pathname;
    if (path.endsWith('/list-sources')) return jsonResponse([SOURCE]);
    if (path.endsWith('/get-schema')) return jsonResponse(SCHEMA);
    if (path.endsWith('/get-overview')) return jsonResponse(win([meta('c1', 3)]));
    return jsonResponse({ code: 'E_NOT_FOUND', message: 'x', details: { domainCode: 'x', retryable: false } }, 404);
  });
}

describe('GraphExplorerApp shell', () => {
  it('9ff9ba0e AC-G38 renders the landmark layout with every slot optional', () => {
    const f = transport();
    render(<GraphExplorerApp apiBase={BASE} fetch={f.fetch} probeWebGl2={() => true} />);
    expect(screen.getByRole('banner')).toBeTruthy();
    expect(screen.getByRole('main')).toBeTruthy();
    expect(screen.getByRole('region', { name: 'Filters' })).toBeTruthy();
    expect(screen.getByRole('complementary', { name: 'Inspector' })).toBeTruthy();
    expect(screen.getByRole('contentinfo')).toBeTruthy();
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Graph explorer');
  });

  it('9ff9ba0e AC-G38 landmarks use their native elements: no redundant role attributes, no filter rail posing as navigation', () => {
    const f = transport();
    const { container } = render(<GraphExplorerApp apiBase={BASE} fetch={f.fetch} probeWebGl2={() => true} />);
    expect(container.querySelector('header')?.hasAttribute('role')).toBe(false);
    expect(container.querySelector('footer')?.hasAttribute('role')).toBe(false);
    expect(screen.getByRole('banner')).toBe(container.querySelector('header'));
    expect(screen.getByRole('contentinfo')).toBe(container.querySelector('footer'));
    expect(screen.queryByRole('navigation')).toBeNull();
    expect(screen.getAllByRole('complementary').map((e) => e.getAttribute('aria-label'))).toEqual(['Inspector']);
  });

  it('9ff9ba0e AC-UI42 a skip link is the first focusable element and targets the focusable stage', () => {
    const f = transport();
    const { container } = render(<GraphExplorerApp apiBase={BASE} fetch={f.fetch} probeWebGl2={() => true} slots={{ header: <button type="button">H</button> }} />);
    const link = screen.getByRole('link', { name: /skip to/i });
    expect(link.getAttribute('href')).toBe('#gx-stage');
    expect(container.querySelector('a, button, [tabindex]')).toBe(link);
    const target = container.querySelector('#gx-stage') as HTMLElement | null;
    expect(target?.tagName).toBe('MAIN');
    expect(target?.getAttribute('tabindex')).toBe('-1');
    target?.focus();
    expect(document.activeElement).toBe(target);
  });

  it('9ff9ba0e AC-G38 mounts sibling work items through slots, and the stage slot sees the view and WebGL2 state', async () => {
    const f = transport();
    render(
      <GraphExplorerApp
        apiBase={BASE}
        fetch={f.fetch}
        probeWebGl2={() => false}
        slots={{
          header: <span>HEADER</span>,
          rail: <span>RAIL</span>,
          inspector: <span>INSPECTOR</span>,
          statusBar: <span>STATUS</span>,
          banners: <span>BANNERS</span>,
          overlays: <span data-testid="overlay" />,
          stage: (ctx) => <span data-testid="stage">{`${ctx.view}/${String(ctx.webgl2Available)}`}</span>,
        }}
      />,
    );
    expect(within(screen.getByRole('banner')).getByText('HEADER')).toBeTruthy();
    expect(within(screen.getByRole('region', { name: 'Filters' })).getByText('RAIL')).toBeTruthy();
    expect(within(screen.getByRole('complementary', { name: 'Inspector' })).getByText('INSPECTOR')).toBeTruthy();
    expect(within(screen.getByRole('contentinfo')).getByText('STATUS')).toBeTruthy();
    expect(screen.getByText('BANNERS')).toBeTruthy();
    expect(screen.getByTestId('overlay')).toBeTruthy();
    await waitFor(() => expect(screen.getByTestId('stage').textContent).toBe('table/false'));
    expect(screen.getByTestId('webgl2-unavailable')).toBeTruthy();
  });

  it('9ff9ba0e AC-G38 boots end to end: sources, then the first source overview, using only API-base requests', async () => {
    const f = transport();
    render(<GraphExplorerApp apiBase={BASE} fetch={f.fetch} probeWebGl2={() => true} />);
    await waitFor(() => expect(f.calls.some((r) => new URL(r.url).pathname.endsWith('/get-overview'))).toBe(true));
    for (const req of f.calls) {
      expect(req.method).toBe('GET');
      expect(req.url.startsWith(BASE)).toBe(true);
      expect(req.headers.get('authorization')).toBeNull();
    }
    expect(f.calls[0] && new URL(f.calls[0].url).pathname.endsWith('/list-sources')).toBe(true);
  });

  it('9ff9ba0e AC-UI42 the theme attribute is applied by the shell', () => {
    const f = transport();
    render(<GraphExplorerApp apiBase={BASE} fetch={f.fetch} probeWebGl2={() => true} theme={{ storage: null, matchMedia: () => ({ matches: true, addEventListener() {}, removeEventListener() {} }) as never }} />);
    expect(document.documentElement.dataset['theme']).toBe('dark');
  });

  it('9ff9ba0e AC-UI42 cycling the theme through the app triggers no layout call and no fetch', async () => {
    const f = transport();
    const layout: LayoutEngine = {
      place: vi.fn(async () => new Map()),
      layoutAll: vi.fn(async () => new Map()),
    };
    let cycle: (() => void) | undefined;
    function Cycler(): null {
      cycle = useTheme().cycle;
      return null;
    }
    render(
      <GraphExplorerApp
        apiBase={BASE}
        fetch={f.fetch}
        layoutEngine={layout}
        probeWebGl2={() => true}
        theme={{ storage: null }}
        slots={{ overlays: <Cycler /> }}
      />,
    );
    await waitFor(() => expect(f.calls.some((r) => new URL(r.url).pathname.endsWith('/get-overview'))).toBe(true));
    await act(async () => {
      for (let i = 0; i < 20; i++) await Promise.resolve();
    });
    const before = { fetches: f.calls.length, place: vi.mocked(layout.place).mock.calls.length, all: vi.mocked(layout.layoutAll).mock.calls.length };
    const seen = new Set<string | undefined>();
    for (let i = 0; i < 4; i++) {
      act(() => cycle?.());
      seen.add(document.documentElement.dataset['themeMode']);
    }
    expect([...seen].sort()).toEqual(['dark', 'light', 'system']);
    expect(f.calls.length).toBe(before.fetches);
    expect(vi.mocked(layout.place).mock.calls.length).toBe(before.place);
    expect(vi.mocked(layout.layoutAll).mock.calls.length).toBe(before.all);
  });

  it('9ff9ba0e AC-UI40 a failed source list raises an alert with a Retry that refetches and boots the app on recovery (M2)', async () => {
    let listAttempts = 0;
    const f = fakeFetch((req) => {
      const path = new URL(req.url).pathname;
      if (path.endsWith('/list-sources')) {
        listAttempts++;
        return listAttempts === 1
          ? errorResponse(500, 'internal', { domainCode: 'E_INTERNAL', retryable: false }, 'The graph service is down')
          : jsonResponse([SOURCE]);
      }
      if (path.endsWith('/get-schema')) return jsonResponse(SCHEMA);
      if (path.endsWith('/get-overview')) return jsonResponse(win([meta('c1', 3)]));
      return jsonResponse({ code: 'not_found', message: 'x' }, 404);
    });
    render(<GraphExplorerApp apiBase={BASE} fetch={f.fetch} probeWebGl2={() => true} />);
    const alert = await screen.findByTestId('banner-source-unavailable');
    expect(alert.getAttribute('role')).toBe('alert');
    expect(alert.textContent).toContain('The graph service is down');
    expect(f.calls.some((r) => new URL(r.url).pathname.endsWith('/get-overview'))).toBe(false);
    fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(f.calls.some((r) => new URL(r.url).pathname.endsWith('/get-overview'))).toBe(true));
    expect(listAttempts).toBe(2);
    await waitFor(() => expect(screen.queryByTestId('banner-source-unavailable')).toBeNull());
  });

  it('9ff9ba0e AC-UI40 a source list that is unreachable raises the store offline banner with a Retry that refetches (M2)', async () => {
    let attempts = 0;
    const f = fakeApi({
      listSources: async () => {
        attempts++;
        if (attempts === 1) throw new UiRequestError({ code: 'E_NETWORK', message: 'Failed to fetch', retryable: true });
        return [SOURCE];
      },
      getOverview: async () => win([meta('c1', 3)]),
    });
    let banners: string[] = [];
    function Probe(): null {
      const ids = useGraphStore((s) => s.banners.map((b) => b.id).join(','));
      banners = ids === '' ? [] : ids.split(',');
      return null;
    }
    render(<GraphExplorerApp api={f.api} probeWebGl2={() => true} slots={{ overlays: <Probe /> }} />);
    await waitFor(() => expect(banners).toEqual(['offline']));
    expect(f.mocks.getOverview).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(f.mocks.getOverview).toHaveBeenCalled());
    expect(attempts).toBe(2);
    await waitFor(() => expect(banners).toEqual([]));
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('9ff9ba0e AC-UI39 the default banner renderer yields to a mounted banners slot, which receives the same store data (M2)', async () => {
    const f = fakeApi({ listSources: async () => { throw new UiRequestError({ code: 'E_INTERNAL', message: 'down', retryable: false }); } });
    function Slot(): ReactElement {
      const ids = useGraphStore((s) => s.banners.map((b) => b.id).join(','));
      return <span data-testid="slot">{ids}</span>;
    }
    render(<GraphExplorerApp api={f.api} probeWebGl2={() => true} slots={{ banners: <Slot /> }} />);
    await waitFor(() => expect(screen.getByTestId('slot').textContent).toBe('source-unavailable'));
    expect(screen.queryByRole('alert')).toBeNull();
  });
});
