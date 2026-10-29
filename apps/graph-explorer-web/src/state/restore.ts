/**
 * Apply a parsed URL to the store (components spec section 5). Order: source -> overview -> `x` expansions ->
 * `f` roots -> selection -> camera. Any id the server reports `E_NOT_FOUND` is dropped and announced; the caller
 * rewrites the URL from the resulting state (9ff9ba0e AC-UI22).
 *
 * The source is switched (which clears the graph) only when it differs from the active one, so a back/forward step
 * between two selections of the same source keeps what is loaded. `isCancelled` is polled after every await: a
 * superseded restore stops before it touches state again.
 */
import type { NodeId, SourceInfo } from '@adhd/sox-graph-source/wire';
import { isUiError } from '../api/errors';
import type { GraphApi } from '../api/graph-api';
import { membersRootKey } from './merge';
import { DEFAULT_CAMERA, neighbourhoodRootKey, type GraphStore } from './store';
import type { UrlState } from './url';

export interface RestoreResult {
  /** Ids that no longer exist (community ids from `x`, node ids from `f` and `n`). */
  dropped: { x: NodeId[]; f: NodeId[]; n: NodeId | null };
}

export async function restoreUrlState(
  store: GraphStore,
  api: GraphApi,
  url: UrlState,
  sources: readonly SourceInfo[] = [],
  isCancelled: () => boolean = () => false,
): Promise<RestoreResult> {
  const dropped: RestoreResult['dropped'] = { x: [], f: [], n: null };
  const a = store.getState();
  if (url.s === null) return { dropped };
  const info = sources.find((s) => s.id === url.s);
  if (a.activeSourceId !== url.s) await a.setSource(url.s, info);

  if (isCancelled()) return { dropped };
  const s = store.getState();
  s.setFilters(url.hk, url.hr);
  s.setSearchQuery(url.q);
  s.setView(url.v);

  const notFound = (scope: string): boolean => store.getState().errors[scope]?.code === 'E_NOT_FOUND';

  for (const id of url.x) {
    if (isCancelled()) return { dropped };
    await store.getState().expandCommunity(id);
    if (isCancelled()) return { dropped };
    const scope = `root:${membersRootKey(id)}`;
    if (notFound(scope)) {
      dropped.x.push(id);
      store.getState().clearError(scope);
      store.getState().announce(`Community ${id} no longer exists; removed from the view`);
    }
  }
  for (const r of url.f) {
    if (isCancelled()) return { dropped };
    await store.getState().expandNeighbourhood(r.id, { depth: r.depth, direction: r.dir });
    if (isCancelled()) return { dropped };
    const scope = `root:${neighbourhoodRootKey(r.id, { depth: r.depth, direction: r.dir })}`;
    if (notFound(scope)) {
      dropped.f.push(r.id);
      store.getState().clearError(scope);
      store.getState().announce(`Node ${r.id} no longer exists; removed from the view`);
    }
  }
  if (isCancelled()) return { dropped };
  if (url.n !== null) {
    const id = url.n;
    if (store.getState().nodes[id] === undefined) {
      try {
        await api.getNode(url.s, id);
        if (isCancelled()) return { dropped };
        await store.getState().expandNeighbourhood(id, { depth: 1, direction: 'both' });
      } catch (e) {
        if (isCancelled()) return { dropped };
        if (isUiError(e) && e.code === 'E_NOT_FOUND') {
          dropped.n = id;
          store.getState().announce(`Node ${id} no longer exists; selection cleared`);
        } else {
          store.getState().announce(`Could not restore the selection of ${id}`, 'assertive');
        }
      }
    }
    if (isCancelled()) return { dropped };
    if (dropped.n === null && store.getState().nodes[id] !== undefined) store.getState().select(id);
    else store.getState().select(null);
  } else {
    store.getState().select(null);
  }
  if (isCancelled()) return { dropped };
  if (url.cam !== null) store.getState().setCamera({ ...store.getState().camera, ...url.cam });
  else store.getState().setCamera(DEFAULT_CAMERA);
  return { dropped };
}
