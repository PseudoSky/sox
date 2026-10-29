/**
 * Status surfaces (1fdcd72f; AC-UI24, AC-UI32, AC-UI33, AC-UI39 render half, AC-UI40 offline banner, AC-G46 axe).
 * Rendered from a fake store, no client. Seeded faults (red before green, recorded 2026-10-29):
 *   F1 RefreshControl ignores `refreshing`            -> the busy-state test failed
 *   F2 LiveAnnouncer shows the FIRST polite message   -> the AC-UI33 latest-message test failed
 *   F3 ERROR_COPY.E_SOURCE_TIMEOUT action 'retry'     -> the table-driven AC-UI24 test failed for that code
 *   F4 BannerStack shows every banner (no cap)        -> the "+N notices" test failed
 */
import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { UiError } from '../../api/errors';
import { ERROR_CODES } from '../../api/errors';
import { createGraphStore } from '../../state/store';
import type { Banner } from '../../state/types';
import { fakeApi } from '../../test/builders';
import { seriousViolations } from '../a11y.testing';
import { BannerStack } from './BannerStack';
import { ERROR_COPY } from './error-copy';
import { ErrorDetails } from './ErrorDetails';
import { LiveAnnouncer } from './LiveAnnouncer';
import { RefreshControl } from './RefreshControl';
import { StatusBar } from './StatusBar';

const T0 = new Date(2026, 9, 14, 14, 2, 11).getTime();

describe('RefreshControl', () => {
  it('1fdcd72f AC-UI32 renders a Refresh button and "Updated <time>" text, and pressing it calls onRefresh', () => {
    const onRefresh = vi.fn();
    render(<RefreshControl lastFetchedAt={T0} refreshing={false} disabled={false} onRefresh={onRefresh} />);
    expect(screen.getByRole('button', { name: 'Refresh' })).toBeEnabled();
    expect(screen.getByTestId('refresh-time')).toHaveTextContent('Updated 14:02:11');
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    expect(onRefresh).toHaveBeenCalledTimes(1);
  });

  it('1fdcd72f AC-UI32 shows "Updated -" before the first load', () => {
    render(<RefreshControl lastFetchedAt={null} refreshing={false} disabled={false} onRefresh={vi.fn()} />);
    expect(screen.getByTestId('refresh-time')).toHaveTextContent('Updated -');
  });

  it('1fdcd72f AC-UI32 shows a busy state while refreshing, keeps the last time and ignores further clicks', () => {
    const onRefresh = vi.fn();
    render(<RefreshControl lastFetchedAt={T0} refreshing disabled={false} onRefresh={onRefresh} />);
    const button = screen.getByRole('button', { name: 'Refreshing' });
    expect(button).toHaveAttribute('aria-busy', 'true');
    expect(button).toHaveAttribute('aria-disabled', 'true');
    expect(screen.getByTestId('refresh-time')).toHaveTextContent('Updated 14:02:11');
    fireEvent.click(button);
    expect(onRefresh).not.toHaveBeenCalled();
  });

  it('1fdcd72f AC-UI32 is disabled with no active source and never calls onRefresh', () => {
    const onRefresh = vi.fn();
    render(<RefreshControl lastFetchedAt={null} refreshing={false} disabled onRefresh={onRefresh} />);
    const button = screen.getByRole('button', { name: 'Refresh' });
    expect(button).toBeDisabled();
    fireEvent.click(button);
    expect(onRefresh).not.toHaveBeenCalled();
  });

  it('1fdcd72f AC-UI32 uses an injected formatter for the time text', () => {
    render(<RefreshControl lastFetchedAt={T0} refreshing={false} disabled={false} onRefresh={vi.fn()} formatTime={() => 'noon'} />);
    expect(screen.getByTestId('refresh-time')).toHaveTextContent('Updated noon');
  });
});

const banner = (id: string, kind: Banner['kind'], over: Partial<Banner> = {}): Banner => ({
  id,
  kind,
  severity: 'warning',
  text: `text of ${id}`,
  dismissible: true,
  ...over,
});

describe('BannerStack', () => {
  it('1fdcd72f AC-UI39 renders the composed truncation and clamp banner text', () => {
    render(
      <BannerStack
        banners={[banner('clamped', 'clamped', { text: 'Requested 5,000, limited to 2,000' }), banner('truncated', 'truncated', { text: 'Showing 412 of 12,034 nodes' })]}
        onDismiss={vi.fn()}
        onAction={vi.fn()}
      />,
    );
    expect(screen.getByTestId('banner-clamped')).toHaveTextContent('Requested 5,000, limited to 2,000');
    expect(screen.getByTestId('banner-truncated')).toHaveTextContent('Showing 412 of 12,034 nodes');
  });

  it('1fdcd72f AC-UI40 an offline banner is an alert with a Retry action routed to onAction(id, action)', () => {
    const onAction = vi.fn();
    render(
      <BannerStack
        banners={[banner('offline', 'offline', { severity: 'error', text: 'Cannot reach the server', dismissible: false, actions: [{ id: 'retry', label: 'Retry' }] })]}
        onDismiss={vi.fn()}
        onAction={onAction}
      />,
    );
    const alert = screen.getByRole('alert');
    fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }));
    expect(onAction).toHaveBeenCalledWith('offline', 'retry');
    expect(within(alert).queryByRole('button', { name: /Dismiss/ })).toBeNull();
  });

  it('1fdcd72f AC-UI39 dismissible banners call onDismiss with their id', () => {
    const onDismiss = vi.fn();
    render(<BannerStack banners={[banner('clamped', 'clamped')]} onDismiss={onDismiss} onAction={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: /Dismiss/ }));
    expect(onDismiss).toHaveBeenCalledWith('clamped');
  });

  it('1fdcd72f AC-UI39 shows at most two banners in priority order and folds the rest into "+N notices"', () => {
    const list = [
      banner('evicted', 'evicted', { severity: 'info' }),
      banner('truncated', 'truncated'),
      banner('offline', 'offline', { severity: 'error' }),
      banner('source-unavailable', 'source-unavailable', { severity: 'error' }),
    ];
    render(<BannerStack banners={list} onDismiss={vi.fn()} onAction={vi.fn()} />);
    expect(screen.getByTestId('banner-offline')).toBeInTheDocument();
    expect(screen.getByTestId('banner-source-unavailable')).toBeInTheDocument();
    expect(screen.queryByTestId('banner-truncated')).toBeNull();
    const more = screen.getByRole('button', { name: '+2 notices' });
    expect(more).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(more);
    expect(screen.getByTestId('banner-truncated')).toBeInTheDocument();
    expect(screen.getByTestId('banner-evicted')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Show fewer notices' })).toHaveAttribute('aria-expanded', 'true');
  });

  it('1fdcd72f AC-UI39 renders nothing without banners', () => {
    const { container } = render(<BannerStack banners={[]} onDismiss={vi.fn()} onAction={vi.fn()} />);
    expect(container).toBeEmptyDOMElement();
  });
});

describe('LiveAnnouncer', () => {
  it('1fdcd72f AC-UI33 renders the latest polite message in a polite live region and assertive ones in an assertive region', () => {
    render(
      <LiveAnnouncer
        announcements={[
          { id: 'a1', text: 'Loaded 200 items', politeness: 'polite' },
          { id: 'a2', text: 'Expanded Auth: 40 members added', politeness: 'polite' },
          { id: 'a3', text: 'This host name is not allowed', politeness: 'assertive' },
        ]}
      />,
    );
    const polite = screen.getByTestId('announcer-polite');
    expect(polite).toHaveAttribute('aria-live', 'polite');
    expect(polite).toHaveTextContent('Expanded Auth: 40 members added');
    expect(screen.getByTestId('announcer-assertive')).toHaveAttribute('aria-live', 'assertive');
    expect(screen.getByTestId('announcer-assertive')).toHaveTextContent('This host name is not allowed');
  });

  it('1fdcd72f AC-UI33 keeps both live regions mounted (and empty) when nothing was announced', () => {
    render(<LiveAnnouncer announcements={[]} />);
    expect(screen.getByTestId('announcer-polite')).toBeEmptyDOMElement();
    expect(screen.getByTestId('announcer-assertive')).toBeEmptyDOMElement();
  });

  it('1fdcd72f AC-UI33 the store emits at most one polite message per 5 s, measured on an injected clock (no timer)', () => {
    const clock = { t: 1_000 };
    const store = createGraphStore({ api: fakeApi().api, now: () => clock.t });
    store.getState().announce('Expanded Auth: 40 members added');
    clock.t += 4_999;
    store.getState().announce('Selected validateUser');
    expect(store.getState().announcements.map((a) => a.text)).toEqual(['Expanded Auth: 40 members added']);
    clock.t += 1;
    store.getState().announce('Selected validateUser');
    expect(store.getState().announcements.map((a) => a.text)).toEqual(['Expanded Auth: 40 members added', 'Selected validateUser']);
    const view = render(<LiveAnnouncer announcements={store.getState().announcements} />);
    expect(view.getByTestId('announcer-polite')).toHaveTextContent('Selected validateUser');
  });

  it('1fdcd72f AC-UI33 assertive messages are never throttled', () => {
    const store = createGraphStore({ api: fakeApi().api, now: () => 1_000 });
    store.getState().announce('one', 'assertive');
    store.getState().announce('two', 'assertive');
    expect(store.getState().announcements).toHaveLength(2);
  });
});

describe('StatusBar', () => {
  it('1fdcd72f AC-G46 states what is shown, loaded, total, truncated, the LOD and the renderer as text', () => {
    render(<StatusBar shown={412} loaded={500} storeTotal={12034} truncatedAnchors={3} lod={2} renderer="sigma 4" />);
    expect(screen.getByTestId('status-bar')).toHaveTextContent('412 shown · 500 loaded · 12,034 total · 3 truncated anchors · LOD 2 · renderer: sigma 4');
  });

  it('1fdcd72f AC-G46 omits the parts that are unknown or equal', () => {
    render(<StatusBar shown={5} loaded={5} truncatedAnchors={0} />);
    expect(screen.getByTestId('status-bar')).toHaveTextContent(/^5 shown$/);
  });
});

const ALL_CODES: ReadonlyArray<UiError['code']> = [...ERROR_CODES, 'E_NETWORK', 'E_ABORTED', 'E_SCHEMA_MISMATCH'];

/** UI-SPEC-states section 4, "Structured error presentation", written out independently of `ERROR_COPY`. */
const SPEC: Record<UiError['code'], { headline: string; action: 'none' | 'retry' | 'copy' | 'reload' | 'smaller-window' }> = {
  E_BAD_REQUEST: { headline: 'The request was rejected', action: 'copy' },
  E_NOT_FOUND: { headline: 'Not found', action: 'retry' },
  E_FORBIDDEN_HOST: { headline: 'This host name is not allowed', action: 'none' },
  E_METHOD_NOT_ALLOWED: { headline: 'Unexpected method', action: 'copy' },
  E_SOURCE_UNAVAILABLE: { headline: 'Source cannot be opened right now', action: 'retry' },
  E_SOURCE_BUSY: { headline: 'Source is busy', action: 'retry' },
  E_SOURCE_TIMEOUT: { headline: 'The query took too long', action: 'smaller-window' },
  E_UNSUPPORTED: { headline: 'Not supported by this source', action: 'none' },
  E_INTERNAL: { headline: 'Server error', action: 'retry' },
  E_NETWORK: { headline: 'Cannot reach the server', action: 'retry' },
  E_ABORTED: { headline: 'Request cancelled', action: 'none' },
  E_SCHEMA_MISMATCH: { headline: 'Server and app versions differ', action: 'reload' },
};

describe('ErrorDetails', () => {
  it('1fdcd72f AC-UI24 the presentation table covers every UiError code', () => {
    expect(Object.keys(ERROR_COPY).sort()).toEqual([...ALL_CODES].sort());
  });

  describe.each(ALL_CODES)('%s', (code) => {
    it(`1fdcd72f AC-UI24 renders headline, code, message, status, retryable and its specified action for ${code}`, () => {
      const onRetry = vi.fn();
      const onAction = vi.fn();
      const error: UiError = { code, message: `msg for ${code}`, retryable: code === 'E_NETWORK', status: 500, sourceId: 'memory', hint: 'try later' };
      render(<ErrorDetails error={error} onRetry={onRetry} onAction={onAction} />);
      const copy = SPEC[code];
      const root = screen.getByTestId('error-details');
      expect(within(root).getByRole('heading', { name: copy.headline })).toBeInTheDocument();
      expect(root).toHaveTextContent(code);
      expect(root).toHaveTextContent(`msg for ${code}`);
      expect(root).toHaveTextContent('500');
      expect(root).toHaveTextContent('memory');
      expect(root).toHaveTextContent('try later');
      expect(root).toHaveTextContent(code === 'E_NETWORK' ? /Retryable\s*yes/ : /Retryable\s*no/);
      const buttons = within(root).queryAllByRole('button');
      switch (copy.action) {
        case 'none':
          expect(buttons).toHaveLength(0);
          break;
        case 'retry':
          expect(buttons).toHaveLength(1);
          fireEvent.click(buttons[0] as HTMLElement);
          expect(onRetry).toHaveBeenCalledTimes(1);
          expect(onAction).not.toHaveBeenCalled();
          break;
        case 'smaller-window':
          expect(buttons.map((b) => b.textContent)).toEqual(['Retry with fewer nodes']);
          fireEvent.click(buttons[0] as HTMLElement);
          expect(onAction).toHaveBeenCalledWith('smaller-window');
          break;
        case 'reload':
          expect(buttons.map((b) => b.textContent)).toEqual(['Reload']);
          fireEvent.click(buttons[0] as HTMLElement);
          expect(onAction).toHaveBeenCalledWith('reload');
          break;
        case 'copy':
          expect(buttons.map((b) => b.textContent)).toEqual(['Copy details']);
          break;
      }
    });
  });

  it('1fdcd72f AC-UI24 E_FORBIDDEN_HOST is a blocking alert; other errors are not', () => {
    const { rerender } = render(<ErrorDetails error={{ code: 'E_FORBIDDEN_HOST', message: 'bad host', retryable: false }} />);
    expect(screen.getByRole('alert')).toHaveTextContent('This host name is not allowed');
    rerender(<ErrorDetails error={{ code: 'E_INTERNAL', message: 'x', retryable: false }} />);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('1fdcd72f AC-UI24 Copy details writes the error as JSON to the clipboard and reports success', async () => {
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    const error: UiError = { code: 'E_BAD_REQUEST', message: 'bad', retryable: false, status: 400 };
    render(<ErrorDetails error={error} />);
    fireEvent.click(screen.getByRole('button', { name: 'Copy details' }));
    expect(writeText).toHaveBeenCalledWith(JSON.stringify(error, null, 2));
    expect(await screen.findByText('Copied')).toBeInTheDocument();
  });

  it('1fdcd72f AC-UI24 a clipboard failure is logged and reported, not swallowed', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: vi.fn(async () => Promise.reject(new Error('denied'))) }, configurable: true });
    render(<ErrorDetails error={{ code: 'E_BAD_REQUEST', message: 'bad', retryable: false }} />);
    fireEvent.click(screen.getByRole('button', { name: 'Copy details' }));
    expect(await screen.findByText('Could not copy')).toBeInTheDocument();
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });
});

describe('status surfaces accessibility', () => {
  it('1fdcd72f AC-G46 AC-UI18 axe reports 0 serious or critical violations for every status component in every state', async () => {
    const states = [
      <RefreshControl key="r1" lastFetchedAt={T0} refreshing={false} disabled={false} onRefresh={vi.fn()} />,
      <RefreshControl key="r2" lastFetchedAt={null} refreshing disabled={false} onRefresh={vi.fn()} />,
      <RefreshControl key="r3" lastFetchedAt={null} refreshing={false} disabled onRefresh={vi.fn()} />,
      <StatusBar key="s" shown={1} loaded={2} storeTotal={3} truncatedAnchors={1} lod={1} renderer="sigma 4" />,
      <LiveAnnouncer key="l" announcements={[{ id: 'a', text: 'hello', politeness: 'polite' }]} />,
      <BannerStack
        key="b"
        banners={[banner('offline', 'offline', { severity: 'error', actions: [{ id: 'retry', label: 'Retry' }] }), banner('a', 'truncated'), banner('b', 'clamped'), banner('c', 'evicted', { severity: 'info' })]}
        onDismiss={vi.fn()}
        onAction={vi.fn()}
      />,
      ...ALL_CODES.map((code) => <ErrorDetails key={code} error={{ code, message: 'm', retryable: true, status: 500 }} onRetry={vi.fn()} onAction={vi.fn()} />),
    ];
    for (const ui of states) {
      const { container, unmount } = render(<main>{ui}</main>);
      expect(await seriousViolations(container)).toEqual([]);
      unmount();
    }
  });
});
