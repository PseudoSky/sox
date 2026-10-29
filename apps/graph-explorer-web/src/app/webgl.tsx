/**
 * WebGL2 capability gate (9ff9ba0e AC-G74, AC-UI41). Sigma needs WebGL2; without it the canvas cannot work, so the
 * gate renders a visible message and switches the store to the table view (which is feature-equivalent, UI-SPEC
 * principle 4). The probe is injected so tests can stub the context; the default creates a throw-away canvas.
 */
import { useEffect, type ReactElement } from 'react';
import { useGraphStore } from '../state/context';

type CanvasLike = Pick<HTMLCanvasElement, 'getContext'>;

export function detectWebGl2(create: () => CanvasLike = () => document.createElement('canvas')): boolean {
  try {
    return create().getContext('webgl2') != null;
  } catch (error) {
    console.warn('graph-explorer: WebGL2 probe failed', error);
    return false;
  }
}

export const WEBGL2_MESSAGE =
  'WebGL2 is not available in this browser, so the graph canvas is turned off. The table view lists the same nodes.';

export function WebGl2Gate(props: { probe?: () => boolean }): ReactElement | null {
  const available = useGraphStore((s) => s.webgl2Available);
  const setAvailable = useGraphStore((s) => s.setWebGl2Available);
  const probe = props.probe ?? (() => detectWebGl2());
  useEffect(() => {
    setAvailable(probe());
    // The probe runs once per mount; its identity is not a reason to probe again.
  }, []);
  if (available !== false) return null;
  return (
    <div role="alert" className="gx-banner gx-banner--warning" data-testid="webgl2-unavailable">
      {WEBGL2_MESSAGE}
    </div>
  );
}
