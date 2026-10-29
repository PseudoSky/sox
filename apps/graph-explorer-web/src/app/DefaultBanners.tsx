/**
 * Minimal renderer for `store.banners`, used by the shell while no `slots.banners` is mounted (the full renderer is
 * G-9's, 9ff9ba0e AC-G46). One mechanism: every banner, including a failed source list, is store data (AC-UI39,
 * AC-UI40); this component only draws it and routes its actions through `runBannerAction`.
 */
import type { ReactElement } from 'react';
import { useGraphStore, useGraphStoreApi } from '../state/context';
import type { Banner } from '../state/types';

export function DefaultBanners(): ReactElement | null {
  const store = useGraphStoreApi();
  const banners = useGraphStore((s) => s.banners);
  if (banners.length === 0) return null;
  return (
    <>
      {banners.map((b: Banner) => (
        <div
          key={b.id}
          role={b.severity === 'error' ? 'alert' : 'status'}
          className={`gx-banner gx-banner--${b.severity}`}
          data-testid={`banner-${b.id}`}
        >
          <span>{b.text}</span>
          {b.actions?.map((a) => (
            <button key={a.id} type="button" onClick={() => void store.getState().runBannerAction(b.id, a.id)}>
              {a.label}
            </button>
          ))}
          {b.dismissible && (
            <button type="button" onClick={() => store.getState().dismissBanner(b.id)}>
              Dismiss
            </button>
          )}
        </div>
      ))}
    </>
  );
}
