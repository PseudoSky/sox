import { render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BASE, fakeFetch, jsonResponse } from '../test/fakes';
import { SCHEMA, SOURCE, meta, win } from '../test/builders';
import { GraphExplorerApp } from './GraphExplorerApp';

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
  it('9ff9ba0e AC-UI47 renders the landmark layout with every slot optional', () => {
    const f = transport();
    render(<GraphExplorerApp apiBase={BASE} fetch={f.fetch} probeWebGl2={() => true} />);
    expect(screen.getByRole('banner')).toBeTruthy();
    expect(screen.getByRole('main')).toBeTruthy();
    expect(screen.getByRole('navigation', { name: 'Filters' })).toBeTruthy();
    expect(screen.getByRole('complementary', { name: 'Inspector' })).toBeTruthy();
    expect(screen.getByRole('contentinfo')).toBeTruthy();
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Graph explorer');
  });

  it('9ff9ba0e AC-UI47 mounts sibling work items through slots, and the stage slot sees the view and WebGL2 state', async () => {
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
    expect(within(screen.getByRole('navigation')).getByText('RAIL')).toBeTruthy();
    expect(within(screen.getByRole('complementary')).getByText('INSPECTOR')).toBeTruthy();
    expect(within(screen.getByRole('contentinfo')).getByText('STATUS')).toBeTruthy();
    expect(screen.getByText('BANNERS')).toBeTruthy();
    expect(screen.getByTestId('overlay')).toBeTruthy();
    await waitFor(() => expect(screen.getByTestId('stage').textContent).toBe('table/false'));
    expect(screen.getByTestId('webgl2-unavailable')).toBeTruthy();
  });

  it('9ff9ba0e AC-UI47 boots end to end: sources, then the first source overview, using only API-base requests', async () => {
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

  it('9ff9ba0e AC-UI48 the theme attribute is applied by the shell', () => {
    const f = transport();
    render(<GraphExplorerApp apiBase={BASE} fetch={f.fetch} probeWebGl2={() => true} theme={{ storage: null, matchMedia: () => ({ matches: true, addEventListener() {}, removeEventListener() {} }) as never }} />);
    expect(document.documentElement.dataset['theme']).toBe('dark');
  });
});
