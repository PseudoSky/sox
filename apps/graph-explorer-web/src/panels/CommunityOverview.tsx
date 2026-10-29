/**
 * CommunityOverview (1fdcd72f AC-UI26): the loaded community meta-nodes by member count (descending), a chevron per row
 * to expand / collapse, a row button to focus the meta-node, and "Load more" which pages `getOverview` with the last
 * `next` cursor (the store action owns the cursor).
 */
import type { NodeId, WireNode } from '@adhd/sox-graph-source/wire';
import type { ReactElement } from 'react';
import type { UiError } from '../api/errors';
import { formatCount } from './format';
import { ErrorDetails } from './status/ErrorDetails';

export interface CommunityOverviewProps {
  /** `capabilities.communities`; unsupported sources hide the panel. */
  supported: boolean;
  communities: readonly WireNode[];
  expandedIds: ReadonlySet<NodeId>;
  total?: number;
  hasMore: boolean;
  loadingMore: boolean;
  loading?: boolean;
  error?: UiError;
  onToggle(id: NodeId): void;
  onFocus(id: NodeId): void;
  onLoadMore(): void;
}

export function rankCommunities(list: readonly WireNode[]): WireNode[] {
  return [...list].sort(
    (a, b) => (b.meta?.memberCount ?? 0) - (a.meta?.memberCount ?? 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
}

export function CommunityOverview(props: CommunityOverviewProps): ReactElement | null {
  const { supported, communities, expandedIds, total, hasMore, loadingMore, error } = props;
  if (!supported) return null;
  const ranked = rankCommunities(communities);
  return (
    <section className="gx-communities" data-testid="community-overview" aria-labelledby="gx-communities-title" aria-busy={props.loading === true || loadingMore || undefined}>
      <h2 className="gx-panel__title" id="gx-communities-title">
        Communities
      </h2>
      {props.loading === true ? (
        <>
          <span className="gx-skeleton" aria-hidden="true" />
          <span className="gx-visually-hidden" role="status">
            Loading communities
          </span>
        </>
      ) : null}
      {error !== undefined ? <ErrorDetails error={error} /> : null}
      {props.loading !== true && error === undefined && ranked.length === 0 ? <p className="gx-muted">No communities</p> : null}
      {ranked.length > 0 ? (
        <ul className="gx-communities__list">
          {ranked.map((c) => {
            const expanded = expandedIds.has(c.id);
            return (
              <li key={c.id} className="gx-communities__row" data-testid={`community-${c.id}`}>
                <button type="button" className="gx-communities__focus" onClick={() => props.onFocus(c.id)}>
                  <span>{c.label}</span>
                  <span className="gx-count">{formatCount(c.meta?.memberCount ?? 0)}</span>
                </button>
                <button
                  type="button"
                  className="gx-button gx-button--quiet"
                  aria-expanded={expanded}
                  aria-label={`${expanded ? 'Collapse' : 'Expand'} ${c.label}`}
                  onClick={() => props.onToggle(c.id)}
                >
                  <span aria-hidden="true">{expanded ? '▾' : '▸'}</span>
                </button>
              </li>
            );
          })}
        </ul>
      ) : null}
      {hasMore ? (
        <button type="button" className="gx-button" disabled={loadingMore} aria-busy={loadingMore || undefined} onClick={props.onLoadMore}>
          {loadingMore
            ? 'Loading'
            : total !== undefined
              ? `Load more (${formatCount(ranked.length)} of ${formatCount(total)})`
              : 'Load more'}
        </button>
      ) : null}
    </section>
  );
}
