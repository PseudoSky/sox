/**
 * SourcePicker (1fdcd72f; AC-G48, AC-UI20, AC-UI21, AC-G46 axe). Seeded faults (red before green, recorded 2026-10-29):
 *   F11 healthText returns '● ready' for every state   -> "idle and unavailable are distinct" failed
 *   F12 unavailable option calls onSelect                   -> "an unavailable source does not call setSource" failed
 */
import { fireEvent, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { UiRequestError } from '../api/errors';
import { source, win } from '../test/builders';
import { SourcePickerConnected } from './connected';
import { seriousViolations } from './a11y.testing';
import { renderPanel, settle } from './render.testing';
import { SourcePicker, healthText } from './SourcePicker';

const READY = source('memory', { label: 'Memory' });
const IDLE = source('backlog', { label: 'Backlog', health: { state: 'idle' } });
const DOWN = source('code', { label: 'Code', health: { state: 'unavailable', code: 'E_SOURCE_UNAVAILABLE', message: 'store is locked' } });

function view(over: Partial<Parameters<typeof SourcePicker>[0]> = {}) {
  const onSelect = vi.fn();
  const onRetry = vi.fn();
  const utils = renderPanel(
    <SourcePicker sources={[READY, IDLE, DOWN]} status="ready" activeSourceId="memory" onSelect={onSelect} onRetry={onRetry} {...over} />,
  );
  return { ...utils, onSelect, onRetry };
}

describe('SourcePicker listing', () => {
  it('1fdcd72f AC-UI20 AC-G48 lists every source returned by listSources', () => {
    view();
    const options = within(screen.getByRole('combobox', { name: 'Source' })).getAllByRole('option');
    expect(options.map((o) => o.getAttribute('value'))).toEqual(['memory', 'backlog', 'code']);
    expect(screen.getByRole('combobox', { name: 'Source' })).toHaveValue('memory');
  });

  it('1fdcd72f AC-UI20 AC-G48 ready, idle and unavailable are distinct in icon AND text', () => {
    view();
    const texts = [READY, IDLE, DOWN].map(healthText);
    expect(texts[0]).toBe('● ready');
    expect(texts[1]).toBe('○ idle - opens on use');
    expect(texts[2]).toBe('⚠ unavailable: E_SOURCE_UNAVAILABLE');
    expect(new Set(texts).size).toBe(3);
    expect(new Set(texts.map((t) => t.codePointAt(0))).size).toBe(3);
    const opts = screen.getAllByRole('option');
    expect(opts[0]).toHaveTextContent('Memory - ● ready');
    expect(opts[1]).toHaveTextContent('Backlog - ○ idle - opens on use');
    expect(opts[2]).toHaveTextContent('Code - ⚠ unavailable: E_SOURCE_UNAVAILABLE');
    expect(opts.map((o) => o.getAttribute('data-health'))).toEqual(['ready', 'idle', 'unavailable']);
  });

  it('1fdcd72f AC-UI20 the active source health is also shown as visible text beside the picker', () => {
    view({ activeSourceId: 'backlog' });
    expect(screen.getByTestId('source-health')).toHaveTextContent('○ idle - opens on use');
  });
});

describe('SourcePicker selection', () => {
  it('1fdcd72f AC-UI21 selecting an idle source proceeds (it opens lazily)', () => {
    const { onSelect } = view();
    fireEvent.change(screen.getByRole('combobox', { name: 'Source' }), { target: { value: 'backlog' } });
    expect(onSelect).toHaveBeenCalledWith('backlog');
  });

  it('1fdcd72f AC-UI21 selecting an unavailable source shows code, message and Retry and does not select it', () => {
    const { onSelect, onRetry } = view();
    fireEvent.change(screen.getByRole('combobox', { name: 'Source' }), { target: { value: 'code' } });
    expect(onSelect).not.toHaveBeenCalled();
    const blocked = screen.getByTestId('source-unavailable');
    expect(blocked).toHaveTextContent('E_SOURCE_UNAVAILABLE');
    expect(blocked).toHaveTextContent('store is locked');
    fireEvent.click(within(blocked).getByRole('button', { name: 'Retry' }));
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('combobox', { name: 'Source' })).toHaveValue('memory');
  });

  it('1fdcd72f AC-UI21 the explanation goes away when a selectable source is chosen afterwards', () => {
    view();
    const select = screen.getByRole('combobox', { name: 'Source' });
    fireEvent.change(select, { target: { value: 'code' } });
    expect(screen.getByTestId('source-unavailable')).toBeInTheDocument();
    fireEvent.change(select, { target: { value: 'backlog' } });
    expect(screen.queryByTestId('source-unavailable')).toBeNull();
  });
});

describe('SourcePicker states', () => {
  it('1fdcd72f AC-UI20 loading is a busy skeleton with a status message', () => {
    view({ status: 'loading', sources: [] });
    expect(screen.getByTestId('source-picker')).toHaveAttribute('aria-busy', 'true');
    expect(screen.getByRole('status')).toHaveTextContent('Loading sources');
  });

  it('1fdcd72f AC-UI20 empty says no sources are configured', () => {
    view({ sources: [] });
    expect(screen.getByText('No graph sources configured')).toBeInTheDocument();
  });

  it('1fdcd72f AC-UI20 an error shows code and message, with Retry only when retryable', () => {
    const retryable = view({ status: 'error', sources: [], error: { code: 'E_NETWORK', message: 'offline', retryable: true } });
    expect(screen.getByTestId('error-details')).toHaveTextContent('E_NETWORK');
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(retryable.onRetry).toHaveBeenCalledTimes(1);
    retryable.unmount();
    view({ status: 'error', sources: [], error: { code: 'E_BAD_REQUEST', message: 'nope', retryable: false } });
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  });
});

describe('SourcePicker connected', () => {
  it('1fdcd72f AC-G48 lists /sources via listSources and switching to an idle source calls setSource with its info', async () => {
    const api = { listSources: vi.fn(async () => [READY, IDLE, DOWN]), getOverview: async () => win([]) };
    const h = renderPanel(<SourcePickerConnected />, { api });
    await h.findByRole('option', { name: /Backlog/ });
    expect(h.fake.mocks.listSources).toHaveBeenCalledTimes(1);
    await h.store.getState().setSource('memory', READY);
    fireEvent.change(screen.getByRole('combobox', { name: 'Source' }), { target: { value: 'backlog' } });
    await settle();
    expect(h.store.getState().activeSourceId).toBe('backlog');
    expect(h.store.getState().activeSource).toEqual(IDLE);
  });

  it('1fdcd72f AC-UI21 selecting an unavailable source leaves the current graph and active source untouched', async () => {
    const api = { listSources: async () => [READY, DOWN], getOverview: async () => win([{ id: 'a', kind: 'entity', label: 'A' }]) };
    const h = renderPanel(<SourcePickerConnected />, { api });
    await h.findByRole('option', { name: /Code/ });
    await h.store.getState().setSource('memory', READY);
    const before = h.store.getState().nodes;
    expect(Object.keys(before)).toEqual(['a']);
    fireEvent.change(screen.getByRole('combobox', { name: 'Source' }), { target: { value: 'code' } });
    await settle();
    expect(h.store.getState().activeSourceId).toBe('memory');
    expect(h.store.getState().nodes).toBe(before);
    expect(screen.getByTestId('source-unavailable')).toHaveTextContent('store is locked');
  });

  it('1fdcd72f AC-UI20 a failed listSources shows the error and Retry refetches the list', async () => {
    let calls = 0;
    const api = {
      listSources: vi.fn(async () => {
        calls += 1;
        if (calls === 1) throw new UiRequestError({ code: 'E_NETWORK', message: 'offline', retryable: true });
        return [READY];
      }),
    };
    const h = renderPanel(<SourcePickerConnected />, { api });
    await h.findByTestId('error-details');
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await h.findByRole('option', { name: /Memory/ });
    expect(h.fake.mocks.listSources).toHaveBeenCalledTimes(2);
  });
});

describe('SourcePicker accessibility', () => {
  it('1fdcd72f AC-G46 AC-UI18 axe reports 0 serious or critical violations: ready, loading, empty, error, unavailable explained', async () => {
    const states: Array<Partial<Parameters<typeof SourcePicker>[0]>> = [
      {},
      { status: 'loading', sources: [] },
      { sources: [] },
      { status: 'error', sources: [], error: { code: 'E_NETWORK', message: 'offline', retryable: true } },
    ];
    for (const s of states) {
      const v = renderPanel(<main><SourcePicker sources={[READY, IDLE, DOWN]} status="ready" activeSourceId="memory" onSelect={() => undefined} onRetry={() => undefined} {...s} /></main>);
      expect(await seriousViolations(v.container)).toEqual([]);
      v.unmount();
    }
    const v = renderPanel(<main><SourcePicker sources={[READY, IDLE, DOWN]} status="ready" activeSourceId="memory" onSelect={() => undefined} onRetry={() => undefined} /></main>);
    fireEvent.change(screen.getByRole('combobox', { name: 'Source' }), { target: { value: 'code' } });
    expect(await seriousViolations(v.container)).toEqual([]);
  });
});

describe('SourcePicker keyboard drafts', () => {
  it('graph-ui-5 blind-review PAN-AC1 a type-ahead letter is a draft: no onSelect until Enter, blur or pointer commit', () => {
    const { onSelect } = view();
    const select = screen.getByRole('combobox', { name: 'Source' });
    fireEvent.keyDown(select, { key: 'b' });
    fireEvent.change(select, { target: { value: 'backlog' } });
    fireEvent.keyUp(select, { key: 'b' });
    expect(onSelect).not.toHaveBeenCalled();
    expect(select).toHaveValue('backlog');
    fireEvent.keyDown(select, { key: 'Enter' });
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenCalledWith('backlog');
  });

  it('graph-ui-5 blind-review PAN-AC1 a type-ahead draft commits on blur and is abandoned by Escape', () => {
    const { onSelect } = view();
    const select = screen.getByRole('combobox', { name: 'Source' });
    fireEvent.keyDown(select, { key: 'b' });
    fireEvent.change(select, { target: { value: 'backlog' } });
    fireEvent.keyUp(select, { key: 'b' });
    fireEvent.keyDown(select, { key: 'Escape' });
    expect(select).toHaveValue('memory');
    expect(onSelect).not.toHaveBeenCalled();
    fireEvent.keyDown(select, { key: 'c' });
    fireEvent.change(select, { target: { value: 'backlog' } });
    fireEvent.keyUp(select, { key: 'c' });
    fireEvent.blur(select);
    expect(onSelect).toHaveBeenCalledWith('backlog');
  });

  it('graph-ui-5 blind-review PAN-AC1 navigation keys still draft and a pointer choice still commits at once', () => {
    const { onSelect } = view();
    const select = screen.getByRole('combobox', { name: 'Source' });
    fireEvent.keyDown(select, { key: 'ArrowDown' });
    fireEvent.change(select, { target: { value: 'backlog' } });
    fireEvent.keyUp(select, { key: 'ArrowDown' });
    expect(onSelect).not.toHaveBeenCalled();
    fireEvent.keyDown(select, { key: 'Escape' });
    fireEvent.change(select, { target: { value: 'backlog' } });
    expect(onSelect).toHaveBeenCalledWith('backlog');
  });
});
