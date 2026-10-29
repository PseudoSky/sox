/**
 * SourcePicker (components spec section 2; 1fdcd72f AC-G48, AC-UI20, AC-UI21): the `listSources` result as a labelled
 * select. Each source carries its health as an icon AND text, never colour alone:
 *   ready        "● ready"
 *   idle         "○ idle - opens on use"       (selectable: the source opens lazily on first use)
 *   unavailable  "⚠ unavailable: <code>"       (not selectable: shows code, message and Retry, current graph untouched)
 */
import type { SourceId, SourceInfo } from '@adhd/sox-graph-source/wire';
import { useId, useState, type ReactElement } from 'react';
import type { UiError } from '../api/errors';
import { ErrorDetails } from './status/ErrorDetails';

export interface SourcePickerProps {
  sources: readonly SourceInfo[];
  status: 'loading' | 'ready' | 'error';
  error?: UiError;
  activeSourceId: SourceId | null;
  onSelect(id: SourceId): void;
  onRetry(): void;
}

export function healthText(s: SourceInfo): string {
  switch (s.health.state) {
    case 'ready':
      return '● ready';
    case 'idle':
      return '○ idle - opens on use';
    case 'unavailable':
      return `⚠ unavailable: ${s.health.code}`;
  }
}

export function SourcePicker(props: SourcePickerProps): ReactElement {
  const { sources, status, error, activeSourceId, onSelect, onRetry } = props;
  const id = useId();
  const [blocked, setBlocked] = useState<SourceInfo | null>(null);

  if (status === 'loading') {
    return (
      <div className="gx-source" data-testid="source-picker" aria-busy="true">
        <span className="gx-skeleton gx-skeleton--button" aria-hidden="true" />
        <span className="gx-visually-hidden" role="status">
          Loading sources
        </span>
      </div>
    );
  }
  if (status === 'error') {
    return (
      <div className="gx-source" data-testid="source-picker">
        {error !== undefined ? <ErrorDetails error={error} /> : <p role="alert">Could not load the sources</p>}
        {error === undefined || error.retryable ? (
          <button type="button" className="gx-button" onClick={onRetry}>
            Retry
          </button>
        ) : null}
      </div>
    );
  }
  if (sources.length === 0) {
    return (
      <div className="gx-source" data-testid="source-picker">
        <p>No graph sources configured</p>
      </div>
    );
  }

  const active = sources.find((s) => s.id === activeSourceId) ?? null;
  const blockedLive = blocked === null ? null : (sources.find((s) => s.id === blocked.id) ?? blocked);
  const unavailable = blockedLive !== null && blockedLive.health.state === 'unavailable' ? blockedLive.health : null;

  return (
    <div className="gx-source" data-testid="source-picker">
      <label htmlFor={`${id}-select`} className="gx-source__label">
        Source
      </label>
      <select
        id={`${id}-select`}
        className="gx-select"
        value={active?.id ?? ''}
        onChange={(e) => {
          const next = sources.find((s) => s.id === e.target.value);
          if (next === undefined) return;
          if (next.health.state === 'unavailable') {
            // An unavailable source never replaces the graph on screen; it explains itself instead.
            setBlocked(next);
            return;
          }
          setBlocked(null);
          onSelect(next.id);
        }}
      >
        {active === null ? (
          <option value="" disabled>
            Choose a source
          </option>
        ) : null}
        {sources.map((s) => (
          <option key={s.id} value={s.id} data-health={s.health.state}>
            {`${s.label} - ${healthText(s)}`}
          </option>
        ))}
      </select>
      {active !== null ? (
        <span className="gx-source__health" data-testid="source-health">
          {healthText(active)}
        </span>
      ) : null}
      {blockedLive !== null && unavailable !== null ? (
        <div className="gx-source__blocked" data-testid="source-unavailable">
          <ErrorDetails
            error={{ code: unavailable.code, message: unavailable.message, retryable: true, sourceId: blockedLive.id }}
          />
          <button type="button" className="gx-button" onClick={onRetry}>
            Retry
          </button>
        </div>
      ) : null}
    </div>
  );
}
