/**
 * RefreshControl (UI-SPEC-components section 2; 1fdcd72f AC-UI32): a Refresh button plus "Updated <time>" text. A pure
 * view of `lastFetchedAt` and `refreshing`; the action (`refreshRoots`, G-10) is injected through `onRefresh`.
 */
import type { ReactElement } from 'react';
import { formatClock } from '../format';

export interface RefreshControlProps {
  /** Epoch ms of the last completed root fetch; null before the first load. */
  lastFetchedAt: number | null;
  refreshing: boolean;
  /** No active source (or the offline banner is up): the button cannot be used. */
  disabled: boolean;
  onRefresh(): void;
  /** Test seam; defaults to local `HH:MM:SS`. */
  formatTime?: (epochMs: number) => string;
}

export function RefreshControl(props: RefreshControlProps): ReactElement {
  const { lastFetchedAt, refreshing, disabled, onRefresh } = props;
  const format = props.formatTime ?? formatClock;
  return (
    <div className="gx-refresh" data-testid="refresh-control">
      <button
        type="button"
        className="gx-button"
        disabled={disabled}
        // A refresh in flight keeps the button focusable (aria-disabled, not disabled) so focus is not lost mid-click.
        aria-disabled={refreshing || undefined}
        aria-busy={refreshing || undefined}
        onClick={() => {
          if (!refreshing) onRefresh();
        }}
      >
        {refreshing ? <span className="gx-spinner" aria-hidden="true" /> : null}
        {refreshing ? 'Refreshing' : 'Refresh'}
      </button>
      <span className="gx-refresh__time" data-testid="refresh-time">
        {lastFetchedAt === null ? 'Updated -' : `Updated ${format(lastFetchedAt)}`}
      </span>
    </div>
  );
}
