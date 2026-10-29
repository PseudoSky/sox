/**
 * Refetch on window focus (080bc7ba AC-G85b; UI-SPEC-states section 6). Event driven only: a browser `focus` /
 * `visibilitychange` event runs `check`; there is no polling timer.
 *
 * Rule: if at least 30 s have passed since `max(lastFetchedAt, lastProbedAt)`, probe `listSources(probeIds=[active])`
 * once, record `lastProbedAt` (so an unchanged probe is not repeated on every focus), compare the source `watermark`
 * with the loaded graph's, and run the refresh only when they differ. A `null` watermark means the source cannot tell,
 * so nothing happens (the user can press Refresh).
 */
import type { GraphApi } from '../api/graph-api';
import { toUiError } from '../api/errors';
import type { GraphStore } from '../state/store';
import type { RefreshResult } from './refresh';

export const FOCUS_PROBE_MIN_INTERVAL_MS = 30_000;

export type FocusOutcome =
  | 'no-source' // nothing is open
  | 'not-loaded' // the first load has not completed, so there is nothing to compare against
  | 'too-soon' // less than 30 s since the last fetch / probe
  | 'in-flight' // a probe is already running
  | 'unknown-watermark' // the source reports `watermark: null`
  | 'unchanged'
  | 'refetched' // the refresh merged every root
  | 'partial' // the refresh ran but left some roots out (hard cap / not reconstructible)
  | 'skipped' // the refresh had nothing to do (the source closed in between)
  | 'failed' // the probe or the refresh failed
  | 'aborted'; // the source changed while probing

export interface FocusRefetchDeps {
  store: GraphStore;
  api: GraphApi;
  refresh: () => Promise<RefreshResult>;
  now?: () => number;
  minIntervalMs?: number;
}

export interface FocusRefetch {
  /** Run the rule once; a probe is cancelled with the epoch (`listSources` takes the signal). `force` skips the 30 s interval (the offline banner's Retry). Never rejects. */
  check(opts?: { force?: boolean }): Promise<FocusOutcome>;
}

export function createFocusRefetch(deps: FocusRefetchDeps): FocusRefetch {
  const { store, api, refresh } = deps;
  const now = deps.now ?? Date.now;
  const minInterval = deps.minIntervalMs ?? FOCUS_PROBE_MIN_INTERVAL_MS;
  let probing = false;

  const check = async (opts: { force?: boolean } = {}): Promise<FocusOutcome> => {
    const s = store.getState();
    const sourceId = s.activeSourceId;
    if (sourceId === null) return 'no-source';
    if (s.lastFetchedAt === null) return 'not-loaded';
    if (probing) return 'in-flight';
    const last = Math.max(s.lastFetchedAt, s.lastProbedAt ?? Number.NEGATIVE_INFINITY);
    if (opts.force !== true && now() - last < minInterval) return 'too-soon';

    const epoch = s.epoch;
    const current = (): boolean => store.getState().epoch === epoch;
    // The probe belongs to this epoch: switching source aborts the request instead of only discarding its answer.
    const ctrl = new AbortController();
    const unsubscribe = store.subscribe((st) => {
      if (st.epoch !== epoch) ctrl.abort();
    });
    probing = true;
    try {
      let watermark: string | null;
      try {
        const sources = await api.listSources([sourceId], { signal: ctrl.signal });
        watermark = sources.find((x) => x.id === sourceId)?.watermark ?? null;
      } catch (e) {
        if (!current()) return 'aborted';
        const err = toUiError(e);
        store.getState().markProbed(now());
        if (err.code === 'E_ABORTED') return 'failed';
        store.getState().reportFailure('probe', err, async () => {
          await check({ force: true });
        });
        return 'failed';
      }
      if (!current()) return 'aborted';
      store.getState().markProbed(now());
      store.getState().reportRecovered('probe');
      if (watermark === null) return 'unknown-watermark';
      if (watermark === store.getState().windowMeta.watermark) return 'unchanged';
      let result: RefreshResult;
      try {
        result = await refresh();
      } catch (e) {
        console.warn('graph-explorer: the focus refresh rejected', e);
        return 'failed';
      }
      switch (result.status) {
        case 'refreshed':
          return 'refetched';
        case 'partial':
          return 'partial';
        case 'skipped':
          return 'skipped';
        case 'aborted':
          return 'aborted';
        case 'failed':
          return 'failed';
      }
    } finally {
      unsubscribe();
      probing = false;
    }
  };

  return { check };
}

export interface FocusAttachment {
  window: Pick<EventTarget, 'addEventListener' | 'removeEventListener'>;
  document: Pick<Document, 'addEventListener' | 'removeEventListener' | 'visibilityState'>;
  check: () => Promise<FocusOutcome>;
}

/** Subscribe `check` to window `focus` and to `visibilitychange` becoming visible. Returns the unsubscribe. */
export function attachFocusRefetch(target: FocusAttachment): () => void {
  const onFocus = (): void => {
    void target.check();
  };
  const onVisibility = (): void => {
    if (target.document.visibilityState === 'visible') void target.check();
  };
  target.window.addEventListener('focus', onFocus);
  target.document.addEventListener('visibilitychange', onVisibility);
  return () => {
    target.window.removeEventListener('focus', onFocus);
    target.document.removeEventListener('visibilitychange', onVisibility);
  };
}
