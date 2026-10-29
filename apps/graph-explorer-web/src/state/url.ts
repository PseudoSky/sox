/**
 * URL state (components spec section 5; 9ff9ba0e AC-UI22). Pure `parseUrl` / `serializeUrl`, no router library.
 *
 * Rules: unknown parameters are preserved (in order, after the known ones); invalid values are dropped without error;
 * `serializeUrl(parseUrl(u))` is the canonical form and serialising it again changes nothing. Lists are
 * comma-separated with each element percent-encoded individually, so an id may itself contain `:` or `%`.
 */
import type { NodeId, SourceId } from '@adhd/sox-graph-source/wire';
import { URL_MAX_EXPANDED, URL_MAX_ROOTS } from './limits';
import type { CameraState, GraphStoreState, ViewMode } from './types';

export interface UrlRoot {
  id: NodeId;
  depth: 1 | 2 | 3;
  dir: 'in' | 'out' | 'both';
}

export interface UrlCamera {
  x: number;
  y: number;
  ratio: number;
}

export interface UrlState {
  s: SourceId | null;
  n: NodeId | null;
  q: string;
  hk: string[];
  hr: string[];
  x: NodeId[];
  f: UrlRoot[];
  v: ViewMode;
  cam: UrlCamera | null;
  /** Parameters this module does not own, kept verbatim (decoded) and in their original order. */
  extra: Array<[string, string]>;
}

export const KNOWN_PARAMS = ['s', 'n', 'q', 'hk', 'hr', 'x', 'f', 'v', 'cam'] as const;

export function emptyUrlState(): UrlState {
  return { s: null, n: null, q: '', hk: [], hr: [], x: [], f: [], v: 'graph', cam: null, extra: [] };
}

function decode(raw: string): string | null {
  try {
    return decodeURIComponent(raw.replace(/\+/g, ' '));
  } catch (error) {
    // A malformed percent sequence makes the value invalid; invalid values are dropped by contract, and traced.
    console.warn('graph-explorer: dropped a URL value with a malformed percent sequence', error);
    return null;
  }
}

const uniqueInOrder = <T>(xs: readonly T[]): T[] => xs.filter((v, i) => xs.indexOf(v) === i);

function parseList(raw: string): string[] | null {
  const out: string[] = [];
  for (const part of raw.split(',')) {
    if (part === '') continue;
    const v = decode(part);
    if (v === null) return null;
    if (v !== '') out.push(v);
  }
  return out;
}

const round3 = (n: number): number => Math.round(n * 1000) / 1000;

function parseCamera(raw: string): UrlCamera | null {
  const parts = raw.split(',').map((p) => decode(p));
  if (parts.length !== 3 || parts.some((p) => p === null || p.trim() === '')) return null;
  const [x, y, ratio] = parts.map((p) => Number(p));
  if (x === undefined || y === undefined || ratio === undefined) return null;
  if (![x, y, ratio].every(Number.isFinite) || ratio <= 0) return null;
  return { x: round3(x), y: round3(y), ratio: round3(ratio) };
}

function parseRoot(raw: string): UrlRoot | null {
  const parts = raw.split(':');
  if (parts.length !== 3) return null;
  const [rawId, rawDepth, dir] = parts;
  if (rawId === undefined || rawDepth === undefined) return null;
  const id = decode(rawId);
  const depth = Number(rawDepth);
  if (id === null || id === '') return null;
  if (depth !== 1 && depth !== 2 && depth !== 3) return null;
  if (dir !== 'in' && dir !== 'out' && dir !== 'both') return null;
  return { id, depth, dir };
}

export function parseUrl(search: string): UrlState {
  const state = emptyUrlState();
  const query = search.startsWith('?') ? search.slice(1) : search;
  const seen = new Set<string>();
  for (const pair of query.split('&')) {
    if (pair === '') continue;
    const eq = pair.indexOf('=');
    const key = decode(eq < 0 ? pair : pair.slice(0, eq));
    const rawValue = eq < 0 ? '' : pair.slice(eq + 1);
    if (key === null || key === '') continue;
    if (!(KNOWN_PARAMS as readonly string[]).includes(key)) {
      const value = decode(rawValue);
      if (value !== null) state.extra.push([key, value]);
      continue;
    }
    if (seen.has(key)) continue; // first occurrence of a known parameter wins
    seen.add(key);
    switch (key) {
      case 's':
      case 'n':
      case 'q': {
        const v = decode(rawValue);
        if (v !== null && v !== '') state[key] = v;
        break;
      }
      case 'hk':
      case 'hr': {
        const list = parseList(rawValue);
        if (list !== null) state[key] = [...new Set(list)].sort();
        break;
      }
      case 'x': {
        const list = parseList(rawValue);
        if (list !== null) state.x = uniqueInOrder(list).slice(-URL_MAX_EXPANDED);
        break;
      }
      case 'f': {
        const roots = rawValue
          .split(',')
          .map((p) => (p === '' ? null : parseRoot(p)))
          .filter((r): r is UrlRoot => r !== null);
        const keyed = new Map(roots.map((r) => [`${r.id}:${r.depth}:${r.dir}`, r]));
        state.f = [...keyed.values()].slice(-URL_MAX_ROOTS);
        break;
      }
      case 'v':
        if (rawValue === 'graph' || rawValue === 'table') state.v = rawValue;
        break;
      case 'cam':
        state.cam = parseCamera(rawValue);
        break;
    }
  }
  return state;
}

const enc = encodeURIComponent;

/** Canonical query string (no leading `?`). Defaults are omitted; known parameters come first in a fixed order. */
export function serializeUrl(state: UrlState): string {
  const parts: string[] = [];
  if (state.s !== null && state.s !== '') parts.push(`s=${enc(state.s)}`);
  if (state.n !== null && state.n !== '') parts.push(`n=${enc(state.n)}`);
  if (state.q !== '') parts.push(`q=${enc(state.q)}`);
  const hk = [...new Set(state.hk.filter((v) => v !== ''))].sort();
  if (hk.length > 0) parts.push(`hk=${hk.map(enc).join(',')}`);
  const hr = [...new Set(state.hr.filter((v) => v !== ''))].sort();
  if (hr.length > 0) parts.push(`hr=${hr.map(enc).join(',')}`);
  const x = uniqueInOrder(state.x.filter((v) => v !== '')).slice(-URL_MAX_EXPANDED);
  if (x.length > 0) parts.push(`x=${x.map(enc).join(',')}`);
  const f = [...new Map(state.f.map((r) => [`${r.id}:${r.depth}:${r.dir}`, r])).values()].slice(-URL_MAX_ROOTS);
  if (f.length > 0) parts.push(`f=${f.map((r) => `${enc(r.id)}:${r.depth}:${r.dir}`).join(',')}`);
  if (state.v !== 'graph') parts.push(`v=${state.v}`);
  if (state.cam !== null) {
    parts.push(`cam=${[state.cam.x, state.cam.y, state.cam.ratio].map((n) => round3(n).toFixed(3)).join(',')}`);
  }
  for (const [k, v] of state.extra) parts.push(v === '' ? `${enc(k)}=` : `${enc(k)}=${enc(v)}`);
  return parts.join('&');
}

const DEFAULT_CAM: Pick<CameraState, 'x' | 'y' | 'ratio'> = { x: 0.5, y: 0.5, ratio: 1 };

/** The URL-relevant projection of the store (selection, filters, expansions, roots, view, camera). */
export function urlStateFromStore(
  s: Pick<
    GraphStoreState,
    'activeSourceId' | 'selectedId' | 'searchQuery' | 'hiddenKinds' | 'hiddenRels' | 'expansions' | 'roots' | 'view' | 'camera'
  >,
  extra: ReadonlyArray<[string, string]> = [],
): UrlState {
  const roots: UrlRoot[] = Object.values(s.roots)
    .filter((r) => r.kind === 'neighbourhood')
    .sort((a, b) => a.seq - b.seq || (a.key < b.key ? -1 : 1))
    .flatMap((r): UrlRoot[] => {
      const id = r.params['nodeId'];
      const depth = r.params['depth'];
      const dir = r.params['direction'];
      if (typeof id !== 'string') return [];
      if (depth !== 1 && depth !== 2 && depth !== 3) return [];
      if (dir !== 'in' && dir !== 'out' && dir !== 'both') return [];
      return [{ id, depth, dir }];
    });
  const expanded = Object.entries(s.expansions)
    .sort(([ia, a], [ib, b]) => a.seq - b.seq || (ia < ib ? -1 : 1))
    .map(([id]) => id);
  const cam = { x: round3(s.camera.x), y: round3(s.camera.y), ratio: round3(s.camera.ratio) };
  const isDefaultCam = cam.x === DEFAULT_CAM.x && cam.y === DEFAULT_CAM.y && cam.ratio === DEFAULT_CAM.ratio;
  return {
    s: s.activeSourceId,
    n: s.selectedId,
    q: s.searchQuery,
    hk: [...s.hiddenKinds],
    hr: [...s.hiddenRels],
    x: expanded.slice(-URL_MAX_EXPANDED),
    f: roots.slice(-URL_MAX_ROOTS),
    v: s.view,
    cam: isDefaultCam ? null : cam,
    extra: extra.map(([k, v]) => [k, v]),
  };
}
