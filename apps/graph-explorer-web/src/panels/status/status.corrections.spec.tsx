/**
 * Status-component corrections for 1fdcd72f (bucket G-9c). Seeded faults (red before green, recorded 2026-10-29):
 *   M3a LiveAnnouncer swapped text only: identical consecutive text caused no DOM mutation   -> both "mutates the live region" tests failed
 *   M2  ErrorDetails rendered 'Retry with fewer nodes' with no onAction to receive it        -> "offers ... only when" / inspector tests failed
 *   M3b ErrorDetails non-blocking errors had no live region that existed before its text arrived -> "announces a later-inserted ..." / "exists empty first" failed
 *   L11 BannerStack dismissal dropped focus to body; `expanded` outlived the overflow        -> the two BannerStack tests failed
 */
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { useState, type ReactElement } from 'react';
import { describe, expect, it, vi } from 'vitest';
import type { UiError } from '../../api/errors';
import type { Banner } from '../../state/types';
import { SCHEMA, node } from '../../test/builders';
import { NodeInspector } from '../NodeInspector';
import { renderPanel } from '../render.testing';
import { createStyleBook } from '../style-book';
import { LiveAnnouncerConnected } from '../connected';
import { BannerStack } from './BannerStack';
import { ErrorDetails } from './ErrorDetails';
import { LiveAnnouncer, type LiveAnnouncement } from './LiveAnnouncer';

function observe(el: HTMLElement): { records: MutationRecord[]; stop(): void } {
  const records: MutationRecord[] = [];
  const mo = new MutationObserver((r) => records.push(...r));
  mo.observe(el, { childList: true, characterData: true, subtree: true });
  return {
    records,
    stop: () => {
      records.push(...mo.takeRecords());
      mo.disconnect();
    },
  };
}

const a = (id: string, text: string, politeness: LiveAnnouncement['politeness'] = 'polite'): LiveAnnouncement => ({ id, text, politeness });

describe('LiveAnnouncer', () => {
  it.each(['polite', 'assertive'] as const)('1fdcd72f AC-UI33 two identical %s announcements each mutate the live region', (politeness) => {
    const testId = politeness === 'polite' ? 'announcer-polite' : 'announcer-assertive';
    const { rerender } = render(<LiveAnnouncer announcements={[a('a1', 'Selected Bravo', politeness)]} />);
    const region = screen.getByTestId(testId);
    const firstNode = region.firstChild;
    const watch = observe(region);
    rerender(<LiveAnnouncer announcements={[a('a1', 'Selected Bravo', politeness), a('a2', 'Selected Bravo', politeness)]} />);
    watch.stop();
    expect(watch.records.length).toBeGreaterThan(0);
    expect(region.firstChild).not.toBe(firstNode);
    expect(region).toHaveTextContent('Selected Bravo');
  });

  it('1fdcd72f AC-UI33 an unchanged announcement does not re-announce on an unrelated re-render', () => {
    const list = [a('a1', 'Selected Bravo')];
    const { rerender } = render(<LiveAnnouncer announcements={list} />);
    const region = screen.getByTestId('announcer-polite');
    const watch = observe(region);
    rerender(<LiveAnnouncer announcements={[...list]} />);
    watch.stop();
    expect(watch.records).toHaveLength(0);
  });

  it('1fdcd72f AC-UI33 the store\'s repeated identical assertive announcement mutates the connected live region', () => {
    const h = renderPanel(<LiveAnnouncerConnected />);
    act(() => h.store.getState().announce('Source switched', 'assertive'));
    const region = screen.getByTestId('announcer-assertive');
    const watch = observe(region);
    act(() => h.store.getState().announce('Source switched', 'assertive'));
    watch.stop();
    expect(watch.records.length).toBeGreaterThan(0);
  });
});

describe('ErrorDetails', () => {
  const timeout: UiError = { code: 'E_SOURCE_TIMEOUT', message: 'slow', retryable: true };

  it('1fdcd72f AC-UI24 offers "Retry with fewer nodes" only when an onAction handler can receive it', () => {
    const { rerender } = render(<ErrorDetails error={timeout} />);
    expect(screen.queryByRole('button', { name: 'Retry with fewer nodes' })).toBeNull();
    const onAction = vi.fn();
    rerender(<ErrorDetails error={timeout} onAction={onAction} />);
    fireEvent.click(screen.getByRole('button', { name: 'Retry with fewer nodes' }));
    expect(onAction).toHaveBeenCalledWith('smaller-window');
  });

  it('1fdcd72f AC-UI24 the inspector\'s own load error offers no dead "Retry with fewer nodes" button', () => {
    render(
      <NodeInspector
        sourceId="s"
        nodeId="n1"
        preview={node('n1')}
        query={{ status: 'error', error: timeout }}
        styleBook={createStyleBook(SCHEMA)}
        onNavigate={vi.fn()}
        onExpand={vi.fn()}
        onCollapse={vi.fn()}
        onClose={vi.fn()}
        onRetry={vi.fn()}
      />,
    );
    expect(within(screen.getByTestId('error-details')).queryByRole('button', { name: 'Retry with fewer nodes' })).toBeNull();
  });

  it('1fdcd72f AC-G46 announces a later-inserted non-blocking error through a polite live status', () => {
    function Host(): ReactElement {
      const [shown, setShown] = useState(false);
      return (
        <>
          <button type="button" onClick={() => setShown(true)}>
            fail
          </button>
          {shown ? <ErrorDetails error={{ code: 'E_SOURCE_BUSY', message: 'busy right now', retryable: true }} onRetry={() => undefined} /> : null}
        </>
      );
    }
    render(<Host />);
    expect(screen.queryByRole('status')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'fail' }));
    const live = screen.getByRole('status');
    expect(live).toHaveTextContent('Source is busy');
    expect(live).toHaveTextContent('busy right now');
    expect(screen.queryByRole('alert')).toBeNull();
    // The structured section is still a labelled group for navigation.
    expect(screen.getByRole('group', { name: 'Source is busy' })).toBeInTheDocument();
  });

  it('1fdcd72f AC-G46 the live status exists empty first and receives its text afterwards (an existing live region, not one inserted filled)', () => {
    const records: MutationRecord[] = [];
    const mo = new MutationObserver((r) => records.push(...r));
    mo.observe(document.body, { childList: true, characterData: true, subtree: true });
    render(<ErrorDetails error={{ code: 'E_SOURCE_BUSY', message: 'busy right now', retryable: true }} onRetry={() => undefined} />);
    records.push(...mo.takeRecords());
    mo.disconnect();
    const live = screen.getByTestId('error-live');
    const insertedAt = records.findIndex((r) => [...r.addedNodes].some((n) => n === live || n.contains(live)));
    const filledAt = records.findIndex((r) => r.target === live && [...r.addedNodes].some((n) => n.nodeType === Node.TEXT_NODE));
    expect(insertedAt).toBeGreaterThanOrEqual(0);
    expect(filledAt).toBeGreaterThan(insertedAt);
    // At the moment the region was inserted it held no text.
    expect(live).toHaveTextContent('Source is busy: busy right now');
  });

  it('1fdcd72f AC-G46 a changed error updates the same live region', () => {
    const { rerender } = render(<ErrorDetails error={{ code: 'E_SOURCE_BUSY', message: 'first', retryable: true }} />);
    const live = screen.getByTestId('error-live');
    rerender(<ErrorDetails error={{ code: 'E_SOURCE_BUSY', message: 'second', retryable: true }} />);
    expect(screen.getByTestId('error-live')).toBe(live);
    expect(live).toHaveTextContent('Source is busy: second');
  });

  it('1fdcd72f AC-G46 a blocking error is one assertive alert and no extra status', () => {
    render(<ErrorDetails error={{ code: 'E_FORBIDDEN_HOST', message: 'no', retryable: false }} />);
    expect(screen.getAllByRole('alert')).toHaveLength(1);
    expect(screen.queryByRole('status')).toBeNull();
  });
});

describe('BannerStack', () => {
  const banner = (id: string): Banner => ({ id, kind: 'info', severity: 'info', text: `Notice ${id}`, dismissible: true });

  function Host(props: { initial: string[] }): ReactElement {
    const [ids, setIds] = useState(props.initial);
    return (
      <>
        <button type="button" onClick={() => setIds(['a', 'b', 'c'])}>
          restore
        </button>
        <BannerStack banners={ids.map(banner)} onDismiss={(id) => setIds((x) => x.filter((i) => i !== id))} onAction={vi.fn()} />
      </>
    );
  }

  it('1fdcd72f AC-UI39 dismissing the focused banner button keeps focus inside the stack', () => {
    render(<Host initial={['a', 'b']} />);
    const dismiss = within(screen.getByTestId('banner-a')).getByRole('button', { name: /Dismiss/ });
    dismiss.focus();
    fireEvent.click(dismiss);
    expect(screen.queryByTestId('banner-a')).toBeNull();
    expect(screen.getByTestId('banner-stack')).toContainElement(document.activeElement as HTMLElement);
  });

  it('1fdcd72f AC-UI39 dismissing the last banner hands focus to the page\'s main landmark rather than <body>', () => {
    render(
      <main tabIndex={-1} data-testid="main">
        <Host initial={['a']} />
      </main>,
    );
    const dismiss = within(screen.getByTestId('banner-a')).getByRole('button', { name: /Dismiss/ });
    dismiss.focus();
    fireEvent.click(dismiss);
    expect(screen.queryByTestId('banner-stack')).toBeNull();
    expect(document.activeElement).toBe(screen.getByTestId('main'));
  });

  it('1fdcd72f AC-UI39 the expanded state resets once the overflow is gone', () => {
    render(<Host initial={['a', 'b', 'c']} />);
    fireEvent.click(screen.getByTestId('banner-more'));
    expect(screen.getByTestId('banner-c')).toBeInTheDocument();
    fireEvent.click(within(screen.getByTestId('banner-c')).getByRole('button', { name: /Dismiss/ }));
    expect(screen.queryByTestId('banner-more')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'restore' }));
    expect(screen.getByTestId('banner-more')).toHaveTextContent('+1 notice');
    expect(screen.queryByTestId('banner-c')).toBeNull();
  });
});
