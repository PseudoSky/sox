/**
 * BannerStack (UI-SPEC section 3, 1fdcd72f AC-UI39 render half): at most two notices are visible, in priority order
 * (offline > source unavailable > clamped/truncated > evicted > info); the rest collapse into a "+N notices" toggle.
 * Pure view of the store's `banners`; actions and dismissals are routed through the callbacks.
 */
import { useState, type ReactElement } from 'react';
import { sortBanners } from '../../state/selectors';
import type { Banner } from '../../state/types';

export const MAX_VISIBLE_BANNERS = 2;

export interface BannerStackProps {
  banners: readonly Banner[];
  onDismiss(id: string): void;
  onAction(id: string, action: string): void;
}

export function BannerStack(props: BannerStackProps): ReactElement | null {
  const [expanded, setExpanded] = useState(false);
  const ordered = sortBanners(props.banners);
  if (ordered.length === 0) return null;
  const hidden = Math.max(0, ordered.length - MAX_VISIBLE_BANNERS);
  const visible = expanded ? ordered : ordered.slice(0, MAX_VISIBLE_BANNERS);
  return (
    <div className="gx-banner-stack" data-testid="banner-stack">
      {visible.map((b) => (
        <div
          key={b.id}
          role={b.severity === 'error' ? 'alert' : 'status'}
          className={`gx-banner gx-banner--${b.severity}`}
          data-testid={`banner-${b.id}`}
        >
          <span className="gx-banner__text">{b.text}</span>
          {b.actions?.map((a) => (
            <button key={a.id} type="button" className="gx-button" onClick={() => props.onAction(b.id, a.id)}>
              {a.label}
            </button>
          ))}
          {b.dismissible ? (
            <button
              type="button"
              className="gx-button gx-button--quiet"
              aria-label={`Dismiss: ${b.text}`}
              onClick={() => props.onDismiss(b.id)}
            >
              Dismiss
            </button>
          ) : null}
        </div>
      ))}
      {hidden > 0 ? (
        <button
          type="button"
          className="gx-button gx-banner-stack__more"
          aria-expanded={expanded}
          data-testid="banner-more"
          onClick={() => setExpanded((e) => !e)}
        >
          {expanded ? 'Show fewer notices' : `+${hidden} ${hidden === 1 ? 'notice' : 'notices'}`}
        </button>
      ) : null}
    </div>
  );
}
