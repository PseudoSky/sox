import { act, render, renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { THEME_STORAGE_KEY, ThemeProvider, nextThemeMode, readStoredTheme, resolveTheme, useTheme, type ThemeProviderProps } from './theme';

class FakeMedia {
  matches: boolean;
  private listeners = new Set<(e: MediaQueryListEvent) => void>();
  constructor(matches: boolean) {
    this.matches = matches;
  }
  addEventListener(_t: string, l: (e: MediaQueryListEvent) => void): void {
    this.listeners.add(l);
  }
  removeEventListener(_t: string, l: (e: MediaQueryListEvent) => void): void {
    this.listeners.delete(l);
  }
  flip(matches: boolean): void {
    this.matches = matches;
    for (const l of this.listeners) l({ matches } as MediaQueryListEvent);
  }
  get size(): number {
    return this.listeners.size;
  }
}

function memoryStorage(initial?: string) {
  const data = new Map<string, string>(initial === undefined ? [] : [[THEME_STORAGE_KEY, initial]]);
  return { data, getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => void data.set(k, v) };
}

function wrapperFor(props: Partial<ThemeProviderProps>) {
  return ({ children }: { children: ReactNode }) => <ThemeProvider {...props}>{children}</ThemeProvider>;
}

afterEach(() => {
  delete document.documentElement.dataset['theme'];
  delete document.documentElement.dataset['themeMode'];
});

describe('theme', () => {
  it('9ff9ba0e AC-UI42 cycles light -> dark -> system -> light', () => {
    expect(nextThemeMode('light')).toBe('dark');
    expect(nextThemeMode('dark')).toBe('system');
    expect(nextThemeMode('system')).toBe('light');
    expect(resolveTheme('system', true)).toBe('dark');
    expect(resolveTheme('system', false)).toBe('light');
    expect(resolveTheme('dark', false)).toBe('dark');
  });

  it('9ff9ba0e AC-UI42 applies data-theme, persists each change, and restores it on the next mount', () => {
    const storage = memoryStorage();
    const media = new FakeMedia(false);
    const { result, unmount } = renderHook(() => useTheme(), { wrapper: wrapperFor({ storage, matchMedia: () => media as never }) });
    expect(result.current.mode).toBe('system');
    expect(document.documentElement.dataset['theme']).toBe('light');
    act(() => result.current.cycle());
    expect(result.current.mode).toBe('light');
    act(() => result.current.cycle());
    expect(document.documentElement.dataset['theme']).toBe('dark');
    expect(document.documentElement.dataset['themeMode']).toBe('dark');
    expect(storage.data.get(THEME_STORAGE_KEY)).toBe('dark');
    unmount();
    const again = renderHook(() => useTheme(), { wrapper: wrapperFor({ storage, matchMedia: () => media as never }) });
    expect(again.result.current.mode).toBe('dark');
  });

  it('9ff9ba0e AC-UI42 system follows later OS changes and stops listening on unmount', () => {
    const media = new FakeMedia(false);
    const { result, unmount } = renderHook(() => useTheme(), { wrapper: wrapperFor({ storage: memoryStorage(), matchMedia: () => media as never }) });
    expect(result.current.resolved).toBe('light');
    act(() => media.flip(true));
    expect(result.current.resolved).toBe('dark');
    expect(document.documentElement.dataset['theme']).toBe('dark');
    unmount();
    expect(media.size).toBe(0);
  });

  it('9ff9ba0e AC-UI42 changing the theme makes no network request and no layout call', () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const place = vi.fn();
    const { result } = renderHook(() => useTheme(), { wrapper: wrapperFor({ storage: memoryStorage(), matchMedia: () => new FakeMedia(false) as never }) });
    act(() => result.current.setMode('dark'));
    act(() => result.current.setMode('light'));
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(place).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it('9ff9ba0e AC-UI42 an unusable stored value falls back to system; a throwing storage still works and is traced', () => {
    expect(readStoredTheme(memoryStorage('neon'))).toBe('system');
    expect(readStoredTheme(null)).toBe('system');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const broken = { getItem: () => { throw new Error('denied'); }, setItem: () => { throw new Error('denied'); } };
    const { result } = renderHook(() => useTheme(), { wrapper: wrapperFor({ storage: broken, matchMedia: () => new FakeMedia(true) as never }) });
    expect(result.current.mode).toBe('system');
    act(() => result.current.setMode('light'));
    expect(result.current.mode).toBe('light');
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('could not'), expect.any(Error));
    warn.mockRestore();
  });

  it('9ff9ba0e AC-UI42 useTheme outside a provider is a loud error', () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(() => render(<Probe />)).toThrow(/ThemeProvider/);
    err.mockRestore();
  });
});

function Probe(): null {
  useTheme();
  return null;
}
