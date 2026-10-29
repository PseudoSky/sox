/**
 * "+N more" affordances for `FrontierStub`s (7aa7ca41 AC-G75, AC-UI8). One real `<button>` per stub, positioned over its
 * anchor node and re-positioned imperatively on camera / layout ticks (no React render per frame). Activating one hands
 * the stub to `onActivate`, which the stage maps to `pageStub` -> `getNeighbourhood(cursor = stub.next, same params)`.
 */
import { useLayoutEffect, useMemo, useRef, type ReactElement } from 'react';
import type { FrontierStub, NodeId } from '@adhd/sox-graph-source/wire';
import type { RendererAdapter, XYPoint } from './adapter/types';
import type { FrameBus } from './bus';

export const STUB_RENDER_LIMIT = 300;

export interface StubAffordancesProps {
  stubs: readonly FrontierStub[];
  renderer: RendererAdapter;
  bus: FrameBus;
  /** Anchor position in graph coordinates (the position book). */
  positionOf(id: NodeId): XYPoint | undefined;
  /** Label for the accessible name. */
  labelOf(id: NodeId): string;
  /** The positioned container's client origin. */
  origin(): { left: number; top: number };
  reducedMotion: boolean;
  onActivate(stub: FrontierStub): void;
}

const keyOf = (s: FrontierStub): string => `${s.anchor}|${s.direction}`;

export function StubAffordances(props: StubAffordancesProps): ReactElement | null {
  const { stubs, renderer, bus, positionOf, origin } = props;
  const refs = useRef(new Map<string, HTMLButtonElement>());
  const shown = useMemo(() => [...stubs].sort((a, b) => b.hiddenCount - a.hiddenCount || (keyOf(a) < keyOf(b) ? -1 : 1)).slice(0, STUB_RENDER_LIMIT), [stubs]);
  const perAnchor = useMemo(() => {
    const m = new Map<NodeId, number>();
    for (const s of shown) m.set(s.anchor, (m.get(s.anchor) ?? 0) + 1);
    return m;
  }, [shown]);

  useLayoutEffect(() => {
    const place = (): void => {
      const o = origin();
      for (const s of shown) {
        const el = refs.current.get(keyOf(s));
        const p = positionOf(s.anchor);
        if (el === undefined) continue;
        if (p === undefined) {
          el.hidden = true;
          continue;
        }
        const c = renderer.graphToClient(p);
        el.hidden = false;
        el.style.left = `${c.x - o.left + 10}px`;
        el.style.top = `${c.y - o.top + 10}px`;
      }
    };
    place();
    return bus.subscribe(place);
  }, [shown, renderer, bus, positionOf, origin]);

  if (shown.length === 0) return null;
  return (
    <div className="gx-stubs" data-testid="stub-layer">
      {shown.map((s) => {
        const key = keyOf(s);
        const unique = perAnchor.get(s.anchor) === 1;
        return (
          <button
            key={key}
            ref={(el) => {
              if (el === null) refs.current.delete(key);
              else refs.current.set(key, el);
            }}
            type="button"
            className={props.reducedMotion ? 'gx-stub' : 'gx-stub gx-fade-in'}
            data-testid={unique ? `stub-${s.anchor}` : `stub-${s.anchor}-${s.direction}`}
            aria-label={`+${s.hiddenCount} more, neighbours of ${props.labelOf(s.anchor)}`}
            onClick={() => props.onActivate(s)}
          >
            +{s.hiddenCount} more
          </button>
        );
      })}
    </div>
  );
}
