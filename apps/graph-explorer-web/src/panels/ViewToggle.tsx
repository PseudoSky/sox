/** ViewToggle: Graph | Table (key `t`). Without WebGL2 the graph option is unavailable (1fdcd72f AC-UI41 follow-through). */
import { useEffect, type ReactElement } from 'react';
import type { ViewMode } from '../state/types';

export interface ViewToggleProps {
  view: ViewMode;
  graphAvailable: boolean;
  onChange(view: ViewMode): void;
}

function isEditable(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName);
}

export function ViewToggle(props: ViewToggleProps): ReactElement {
  const { view, graphAvailable, onChange } = props;
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 't' || e.ctrlKey || e.metaKey || e.altKey || isEditable(e.target)) return;
      const next: ViewMode = view === 'graph' ? 'table' : 'graph';
      if (next === 'graph' && !graphAvailable) return;
      e.preventDefault();
      onChange(next);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [view, graphAvailable, onChange]);
  return (
    <div role="group" aria-label="View" className="gx-segmented" data-testid="view-toggle">
      <button type="button" className="gx-segmented__item" aria-pressed={view === 'graph'} disabled={!graphAvailable} onClick={() => onChange('graph')}>
        Graph
      </button>
      <button type="button" className="gx-segmented__item" aria-pressed={view === 'table'} onClick={() => onChange('table')}>
        Table
      </button>
    </div>
  );
}
