import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { GraphStoreProvider } from '../state/context';
import { createGraphStore } from '../state/store';
import { fakeApi } from '../test/builders';
import { WEBGL2_MESSAGE, WebGl2Gate, detectWebGl2 } from './webgl';

function mount(probe: () => boolean) {
  const store = createGraphStore({ api: fakeApi().api });
  render(
    <GraphStoreProvider store={store}>
      <WebGl2Gate probe={probe} />
    </GraphStoreProvider>,
  );
  return store;
}

describe('detectWebGl2', () => {
  it('9ff9ba0e AC-G74 true only when the canvas yields a webgl2 context', () => {
    const getContext = vi.fn((kind: string) => (kind === 'webgl2' ? ({} as unknown as RenderingContext) : null));
    expect(detectWebGl2(() => ({ getContext }) as never)).toBe(true);
    expect(getContext).toHaveBeenCalledWith('webgl2');
    expect(detectWebGl2(() => ({ getContext: () => null }) as never)).toBe(false);
  });

  it('9ff9ba0e AC-G74 a probe that throws is reported as unavailable, with a trace', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect(detectWebGl2(() => { throw new Error('no gl'); })).toBe(false);
    expect(warn).toHaveBeenCalledWith('graph-explorer: WebGL2 probe failed', expect.any(Error));
    warn.mockRestore();
  });

  it('9ff9ba0e AC-G74 the default probe works against jsdom, which has no WebGL2', () => {
    expect(detectWebGl2()).toBe(false);
  });
});

describe('WebGl2Gate', () => {
  it('9ff9ba0e AC-UI41 without WebGL2 a visible alert explains it and the store switches to the table view', () => {
    const store = mount(() => false);
    const alert = screen.getByRole('alert');
    expect(alert.textContent).toBe(WEBGL2_MESSAGE);
    expect(alert.textContent).toMatch(/table view/i);
    expect(store.getState().webgl2Available).toBe(false);
    expect(store.getState().view).toBe('table');
  });

  it('9ff9ba0e AC-G74 with WebGL2 nothing is rendered and the view is left alone', () => {
    const store = mount(() => true);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(store.getState().webgl2Available).toBe(true);
    expect(store.getState().view).toBe('graph');
  });

  it('9ff9ba0e AC-UI41 before the probe has run (null) nothing flashes', () => {
    const store = createGraphStore({ api: fakeApi().api });
    expect(store.getState().webgl2Available).toBeNull();
  });
});
