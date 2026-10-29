/** StatusBar (UI-SPEC section 3 footer): what is shown, what is loaded, truncation, LOD and renderer, as text. */
import type { ReactElement } from 'react';
import { formatCount } from '../format';

export interface StatusBarProps {
  shown: number;
  loaded: number;
  storeTotal?: number;
  truncatedAnchors: number;
  /** Supplied by the canvas (G-8) when it is mounted; omitted otherwise. */
  lod?: 0 | 1 | 2 | 3;
  renderer?: string;
}

export function StatusBar(props: StatusBarProps): ReactElement {
  const { shown, loaded, storeTotal, truncatedAnchors, lod, renderer } = props;
  const parts: string[] = [`${formatCount(shown)} shown`];
  if (loaded !== shown) parts.push(`${formatCount(loaded)} loaded`);
  if (storeTotal !== undefined) parts.push(`${formatCount(storeTotal)} total`);
  if (truncatedAnchors > 0) parts.push(`${formatCount(truncatedAnchors)} truncated ${truncatedAnchors === 1 ? 'anchor' : 'anchors'}`);
  if (lod !== undefined) parts.push(`LOD ${lod}`);
  if (renderer !== undefined) parts.push(`renderer: ${renderer}`);
  return (
    <p className="gx-statusbar" data-testid="status-bar">
      {parts.join(' · ')}
    </p>
  );
}
