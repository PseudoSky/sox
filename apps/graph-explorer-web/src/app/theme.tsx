/**
 * Theme state (UI-SPEC section 5; 9ff9ba0e AC-UI42): light / dark / system, persisted in `localStorage`, applied as
 * `data-theme="light|dark"` on the document element (system resolves through `prefers-color-scheme` and follows
 * later OS changes). Changing the theme only flips that attribute and the stored choice: it never touches the graph
 * store, the layout engine or the network, so it cannot relayout or refetch. The ThemeToggle control is G-9's; it
 * consumes `useTheme().cycle`.
 */
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactElement,
  type ReactNode,
} from 'react';

export type ThemeMode = 'light' | 'dark' | 'system';
export type ResolvedTheme = 'light' | 'dark';

export const THEME_STORAGE_KEY = 'gx-theme';
export const THEME_CYCLE: readonly ThemeMode[] = ['light', 'dark', 'system'];

export function nextThemeMode(mode: ThemeMode): ThemeMode {
  const i = THEME_CYCLE.indexOf(mode);
  return THEME_CYCLE[(i + 1) % THEME_CYCLE.length] ?? 'system';
}

export function isThemeMode(v: unknown): v is ThemeMode {
  return v === 'light' || v === 'dark' || v === 'system';
}

export function resolveTheme(mode: ThemeMode, prefersDark: boolean): ResolvedTheme {
  return mode === 'system' ? (prefersDark ? 'dark' : 'light') : mode;
}

type StorageLike = Pick<Storage, 'getItem' | 'setItem'>;
type MatchMedia = (query: string) => MediaQueryList;

export function readStoredTheme(storage: StorageLike | null): ThemeMode {
  if (storage === null) return 'system';
  try {
    const v = storage.getItem(THEME_STORAGE_KEY);
    return isThemeMode(v) ? v : 'system';
  } catch (error) {
    console.warn('graph-explorer: could not read the stored theme', error);
    return 'system';
  }
}

export function writeStoredTheme(storage: StorageLike | null, mode: ThemeMode): void {
  if (storage === null) return;
  try {
    storage.setItem(THEME_STORAGE_KEY, mode);
  } catch (error) {
    console.warn('graph-explorer: could not persist the theme', error);
  }
}

function defaultStorage(): StorageLike | null {
  try {
    return window.localStorage;
  } catch (error) {
    console.warn('graph-explorer: localStorage is unavailable', error);
    return null;
  }
}

export interface ThemeContextValue {
  mode: ThemeMode;
  resolved: ResolvedTheme;
  setMode(mode: ThemeMode): void;
  /** light -> dark -> system -> light */
  cycle(): void;
}

const ThemeContext = createContext<ThemeContextValue | null>(null);

export interface ThemeProviderProps {
  children?: ReactNode;
  /** Test seams; default to `window.localStorage` and `window.matchMedia`. */
  storage?: StorageLike | null;
  matchMedia?: MatchMedia;
}

export function ThemeProvider(props: ThemeProviderProps): ReactElement {
  const storage = props.storage === undefined ? defaultStorage() : props.storage;
  const media =
    props.matchMedia ??
    (typeof window !== 'undefined' && typeof window.matchMedia === 'function' ? window.matchMedia.bind(window) : undefined);
  const query = useMemo(() => media?.('(prefers-color-scheme: dark)') ?? null, [media]);
  const [mode, setModeState] = useState<ThemeMode>(() => readStoredTheme(storage));
  const [prefersDark, setPrefersDark] = useState<boolean>(() => query?.matches ?? false);

  useEffect(() => {
    if (query === null) return;
    const onChange = (e: MediaQueryListEvent): void => setPrefersDark(e.matches);
    query.addEventListener('change', onChange);
    return () => query.removeEventListener('change', onChange);
  }, [query]);

  const resolved = resolveTheme(mode, prefersDark);
  useEffect(() => {
    document.documentElement.dataset['theme'] = resolved;
    document.documentElement.dataset['themeMode'] = mode;
  }, [resolved, mode]);

  const setMode = useCallback(
    (m: ThemeMode) => {
      setModeState(m);
      writeStoredTheme(storage, m);
    },
    [storage],
  );
  const cycle = useCallback(() => setMode(nextThemeMode(mode)), [mode, setMode]);
  const value = useMemo(() => ({ mode, resolved, setMode, cycle }), [mode, resolved, setMode, cycle]);
  return <ThemeContext.Provider value={value}>{props.children}</ThemeContext.Provider>;
}

export function useTheme(): ThemeContextValue {
  const v = useContext(ThemeContext);
  if (v === null) throw new Error('useTheme must be used inside <ThemeProvider>');
  return v;
}
