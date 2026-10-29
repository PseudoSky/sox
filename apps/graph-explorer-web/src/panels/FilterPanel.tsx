/**
 * FilterPanel (1fdcd72f AC-G47, AC-UI19): kind and relation toggles. Toggling hides instantly client-side; the store
 * turns the hidden sets into the `kinds` / `rels` parameters of later neighbourhood requests (omitted when nothing is
 * hidden) and the URL bridge mirrors them as `hk` / `hr`. This component only reports the user's intent.
 */
import type { GraphSchema } from '@adhd/sox-graph-source/wire';
import type { ReactElement } from 'react';
import type { UiError } from '../api/errors';
import { formatCount } from './format';
import { ErrorDetails } from './status/ErrorDetails';

export interface FilterPanelProps {
  /** `idle`: no source is selected, so there is nothing to load and nothing is busy. */
  schema: { status: 'idle' | 'loading' | 'error' | 'success'; data?: GraphSchema; error?: UiError };
  /** In the current window. */
  visibleKindCounts: Readonly<Record<string, number>>;
  visibleRelCounts: Readonly<Record<string, number>>;
  hiddenKinds: ReadonlySet<string>;
  hiddenRels: ReadonlySet<string>;
  onToggleKind(kind: string): void;
  onToggleRel(rel: string): void;
  onSoloKind(kind: string): void;
  onReset(): void;
  /** True: hidden kinds / rels also narrow later neighbourhood requests. */
  applyToServer: boolean;
  onToggleApplyToServer?(on: boolean): void;
  /** Re-run the roots with the current filters (needs the refresh code of G-10); the button is absent without it. */
  onRefreshWithFilters?(): void;
  onRetry?(): void;
}

export function FilterPanel(props: FilterPanelProps): ReactElement {
  const { schema, hiddenKinds, hiddenRels } = props;
  if (schema.status === 'idle') {
    return (
      <div className="gx-filters" data-testid="filter-panel">
        <p className="gx-muted">No source selected</p>
      </div>
    );
  }
  if (schema.status === 'loading') {
    return (
      <div className="gx-filters" data-testid="filter-panel" aria-busy="true">
        <span className="gx-skeleton" aria-hidden="true" />
        <span className="gx-skeleton" aria-hidden="true" />
        <span className="gx-visually-hidden" role="status">
          Loading filters
        </span>
      </div>
    );
  }
  if (schema.status === 'error' || schema.data === undefined) {
    return (
      <div className="gx-filters" data-testid="filter-panel">
        {schema.error !== undefined ? <ErrorDetails error={schema.error} {...(props.onRetry !== undefined && { onRetry: props.onRetry })} /> : <p role="alert">Filters could not be loaded</p>}
      </div>
    );
  }
  const { kinds, rels } = schema.data;
  const anyHidden = hiddenKinds.size > 0 || hiddenRels.size > 0;
  return (
    <div className="gx-filters" data-testid="filter-panel">
      <h2 className="gx-panel__title" id="gx-filter-kinds">
        Node kinds
      </h2>
      {kinds.length === 0 ? (
        <p className="gx-muted">No kinds reported</p>
      ) : (
        <ul className="gx-filters__list" aria-labelledby="gx-filter-kinds">
          {kinds.map((k) => (
            <li key={k.kind} className="gx-filters__row">
              <label className="gx-check">
                <input type="checkbox" checked={!hiddenKinds.has(k.kind)} onChange={() => props.onToggleKind(k.kind)} data-testid={`kind-${k.kind}`} />
                <span>{k.kind}</span>
                <span className="gx-count">{formatCount(props.visibleKindCounts[k.kind] ?? 0)}</span>
              </label>
              <button type="button" className="gx-button gx-button--quiet" aria-label={`Show only ${k.kind}`} onClick={() => props.onSoloKind(k.kind)}>
                Only
              </button>
            </li>
          ))}
        </ul>
      )}
      <h2 className="gx-panel__title" id="gx-filter-rels">
        Relations
      </h2>
      {rels.length === 0 ? (
        <p className="gx-muted">No relations reported</p>
      ) : (
        <ul className="gx-filters__list" aria-labelledby="gx-filter-rels">
          {rels.map((r) => (
            <li key={r.rel} className="gx-filters__row">
              <label className="gx-check">
                <input type="checkbox" checked={!hiddenRels.has(r.rel)} onChange={() => props.onToggleRel(r.rel)} data-testid={`rel-${r.rel}`} />
                <span>{r.rel}</span>
                <span className="gx-count">{formatCount(props.visibleRelCounts[r.rel] ?? 0)}</span>
              </label>
            </li>
          ))}
        </ul>
      )}
      <div className="gx-filters__actions">
        <label className="gx-check">
          <input
            type="checkbox"
            checked={props.applyToServer}
            disabled={props.onToggleApplyToServer === undefined}
            onChange={(e) => props.onToggleApplyToServer?.(e.target.checked)}
            data-testid="apply-to-server"
          />
          <span>Also apply to new requests</span>
        </label>
        <button type="button" className="gx-button" disabled={!anyHidden} onClick={props.onReset}>
          Reset filters
        </button>
        {props.onRefreshWithFilters !== undefined ? (
          <button type="button" className="gx-button" onClick={props.onRefreshWithFilters}>
            Refresh with filters
          </button>
        ) : null}
      </div>
    </div>
  );
}
