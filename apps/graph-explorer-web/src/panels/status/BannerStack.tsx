/**
 * BannerStack (UI-SPEC section 3, 1fdcd72f AC-UI39 render half): at most two notices are visible, in priority order
 * (offline > source unavailable > clamped/truncated > evicted > info); the rest collapse into a "+N notices" toggle.
 * Pure view of the store's `banners`; actions and dismissals are routed through the callbacks.
 */
import { useEffect, useRef, useState, type ReactElement } from 'react';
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
  const stackRef = useRef<HTMLDivElement>(null);
  const refocus = useRef(false);
  const ordered = sortBanners(props.banners);
  const hidden = Math.max(0, ordered.length - MAX_VISIBLE_BANNERS);
  // "Show fewer notices" has nothing to collapse once the overflow is gone; a later overflow starts collapsed.
  if (expanded && hidden === 0) setExpanded(false);

  // Dismissing the focused button removes it; focus would fall to <body>. Hand it to the stack (or, when the
  // stack is gone, to the page's main landmark or the document) instead.
  useEffect(() => {
    if (!refocus.current) return;
    refocus.current = false;
    const active = document.activeElement;
    if (active !== null && active !== document.body) return;
    const stack = stackRef.current;
    if (stack !== null) {
      stack.focus();
      return;
    }
    document.querySelector<HTMLElement>('main, [role="main"]')?.focus();
  });

  if (ordered.length === 0) return null;
  const visible = expanded ? ordered : ordered.slice(0, MAX_VISIBLE_BANNERS);
  return (
    <div ref={stackRef} className="gx-banner-stack" data-testid="banner-stack" tabIndex={-1}>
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
              onClick={() => {
                refocus.current = true;
                props.onDismiss(b.id);
              }}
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
