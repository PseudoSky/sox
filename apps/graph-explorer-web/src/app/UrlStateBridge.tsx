/**
 * URL <-> store bridge (components spec section 5; 9ff9ba0e AC-UI22). Renders nothing.
 *
 *  - Boot: once the source list is known, parse the URL, choose the source (URL, else the first ready/idle one),
 *    restore the state in the specified order, then rewrite the URL from what actually restored.
 *  - Afterwards: every store change is mirrored into the URL. A change of source or selection pushes a history
 *    entry; everything else replaces it; camera-only changes are throttled to one write per 500 ms.
 *  - Back/forward (`popstate`) restores the URL's state. Every restore takes a generation number; a restore that a
 *    newer one superseded stops between steps and never clears `restoring` or writes the URL.
 *  - A URL `s` that is not in the source list falls back to the default source and says so in an info banner.
 */
import type { SourceInfo } from '@adhd/sox-graph-source/wire';
import { useEffect, useRef, type ReactElement } from 'react';
import type { GraphApi } from '../api/graph-api';
import { useGraphStoreApi } from '../state/context';
import { restoreUrlState } from '../state/restore';
import { parseUrl, serializeUrl, urlStateFromStore, type UrlState } from '../state/url';

export const CAMERA_WRITE_INTERVAL_MS = 500;

export interface UrlStateBridgeProps {
  api: GraphApi;
  /** `undefined` while the source list is loading. */
  sources: readonly SourceInfo[] | undefined;
  /** Test seam; defaults to `window.location.search`. */
  initialSearch?: string;
  /** Test seam; defaults to `window`. */
  win?: Pick<Window, 'location' | 'history' | 'addEventListener' | 'removeEventListener'>;
}

export function defaultSourceId(sources: readonly SourceInfo[]): string | null {
  return sources.find((s) => s.health.state === 'ready' || s.health.state === 'idle')?.id ?? null;
}

export function UrlStateBridge(props: UrlStateBridgeProps): ReactElement | null {
  const store = useGraphStoreApi();
  const { api } = props;
  const win = props.win ?? window;
  // Boot from the FIRST source list only; later refetches of `listSources` must not re-restore the URL.
  const bootSources = useRef<readonly SourceInfo[] | undefined>(undefined);
  if (bootSources.current === undefined && props.sources !== undefined) bootSources.current = props.sources;
  const sources = bootSources.current;

  useEffect(() => {
    if (sources === undefined) return;
    const fallback = defaultSourceId(sources);
    let lastWritten = '';
    let lastUrl: UrlState | null = null;
    let restoring = true;
    let extra: UrlState['extra'] = [];
    let cameraTimer: ReturnType<typeof setTimeout> | undefined;
    let disposed = false;
    let generation = 0;

    const currentUrlState = (): UrlState => {
      const u = urlStateFromStore(store.getState(), extra);
      // The default source is omitted from the URL (components spec section 5).
      if (u.s !== null && u.s === fallback) u.s = null;
      return u;
    };

    const write = (mode: 'push' | 'replace'): void => {
      const u = currentUrlState();
      const qs = serializeUrl(u);
      // `lastUrl` is always refreshed, even when the query string is unchanged (for example the default source
      // with nothing else set), so the next change is compared against the state that is actually on screen.
      lastUrl = u;
      if (qs === lastWritten) return;
      const url = `${win.location.pathname}${qs === '' ? '' : `?${qs}`}`;
      if (mode === 'push') win.history.pushState(null, '', url);
      else win.history.replaceState(null, '', url);
      lastWritten = qs;
    };

    const onStoreChange = (): void => {
      if (restoring || disposed) return;
      const next = currentUrlState();
      const prev = lastUrl;
      const navigates = prev !== null && (prev.s !== next.s || prev.n !== next.n);
      if (navigates) {
        write('push');
        return;
      }
      const onlyCamera =
        prev !== null && serializeUrl({ ...next, cam: prev.cam }) === serializeUrl(prev);
      if (onlyCamera) {
        if (cameraTimer === undefined) {
          cameraTimer = setTimeout(() => {
            cameraTimer = undefined;
            write('replace');
          }, CAMERA_WRITE_INTERVAL_MS);
        }
        return;
      }
      write('replace');
    };

    const restore = async (search: string): Promise<void> => {
      const mine = ++generation;
      const superseded = (): boolean => disposed || mine !== generation;
      // A restore that is still running is superseded: restarting the source aborts its requests for good.
      const reset = restoring;
      restoring = true;
      const parsed = parseUrl(search);
      extra = parsed.extra;
      const unknown = parsed.s !== null && !sources.some((s) => s.id === parsed.s);
      const requested = parsed.s;
      // Ids in `x`, `f` and `n` belong to the source the URL named; they mean nothing on the fallback source.
      const url: UrlState = unknown
        ? { ...parsed, s: fallback, x: [], f: [], n: null }
        : { ...parsed, s: parsed.s ?? fallback };
      await restoreUrlState(store, api, url, sources, superseded, { reset });
      if (superseded()) return;
      if (unknown && requested !== null && url.s !== null) {
        const text = `Source "${requested}" is not available; showing ${url.s} instead`;
        store.getState().pushBanner({ id: 'source-fallback', kind: 'info', severity: 'info', text, dismissible: true });
        store.getState().announce(text);
      }
      restoring = false;
      // What is really on screen (the browser navigated, or the URL named an unknown source), so `write` corrects it.
      lastWritten = win.location.search.replace(/^\?/, '');
      write('replace');
    };

    const onPopState = (): void => {
      void restore(win.location.search);
    };

    const unsubscribe = store.subscribe(onStoreChange);
    win.addEventListener('popstate', onPopState);
    void restore(props.initialSearch ?? win.location.search);

    return () => {
      disposed = true;
      unsubscribe();
      win.removeEventListener('popstate', onPopState);
      if (cameraTimer !== undefined) clearTimeout(cameraTimer);
    };
    // Boot exactly once, when the source list first becomes available.
  }, [sources]);

  return null;
}
