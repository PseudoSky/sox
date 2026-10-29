/** `prefers-reduced-motion: reduce` as a hook (7aa7ca41 AC-UI11). The media-query function is injectable for tests. */
import { useEffect, useState } from 'react';

const QUERY = '(prefers-reduced-motion: reduce)';
type MatchMedia = (query: string) => MediaQueryList;

/**
 * One module-level function: the effect below depends on the media-query function's identity, so a fresh
 * `window.matchMedia.bind(window)` per render would tear the listener down and re-subscribe on every render.
 */
const windowMatchMedia: MatchMedia = (query) => window.matchMedia(query);

function read(mm: MatchMedia | undefined): boolean {
  return mm?.(QUERY).matches === true;
}

export function usePrefersReducedMotion(matchMedia?: MatchMedia): boolean {
  const mm = matchMedia ?? (typeof window !== 'undefined' && typeof window.matchMedia === 'function' ? windowMatchMedia : undefined);
  const [reduced, setReduced] = useState(() => read(mm));
  useEffect(() => {
    const list = mm?.(QUERY);
    if (list === undefined) return undefined;
    const onChange = (e: MediaQueryListEvent): void => setReduced(e.matches);
    setReduced(list.matches);
    list.addEventListener('change', onChange);
    return () => list.removeEventListener('change', onChange);
  }, [mm]);
  return reduced;
}
