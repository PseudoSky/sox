/**
 * ErrorDetails (UI-SPEC-states section 4; 1fdcd72f AC-UI24): every `UiError` renders through this one component:
 * headline by code, then code, message, source, hint, status and retryable, then the action the table specifies.
 */
import { useEffect, useId, useState, type ReactElement } from 'react';
import type { UiError } from '../../api/errors';
import { ERROR_ACTION_LABEL, ERROR_COPY } from './error-copy';

export interface ErrorDetailsProps {
  error: UiError;
  onRetry?(): void;
  onAction?(action: 'reload' | 'copy' | 'smaller-window'): void;
}

type CopyState = 'idle' | 'copied' | 'failed';

/**
 * A polite live region that is already in the document, empty, when its text arrives. Assistive technology announces
 * changes to an existing live region reliably, but often stays silent for one that is inserted already filled, and an
 * error nearly always appears after the user acted.
 */
function LiveSummary(props: { text: string }): ReactElement {
  const [announced, setAnnounced] = useState('');
  useEffect(() => {
    setAnnounced(props.text);
  }, [props.text]);
  return (
    <span className="gx-visually-hidden" role="status" data-testid="error-live">
      {announced}
    </span>
  );
}

export function ErrorDetails(props: ErrorDetailsProps): ReactElement {
  const { error, onRetry, onAction } = props;
  const copy = ERROR_COPY[error.code];
  const headingId = useId();
  const [copyState, setCopyState] = useState<CopyState>('idle');

  const copyDetails = (): void => {
    onAction?.('copy');
    const clipboard = typeof navigator !== 'undefined' ? navigator.clipboard : undefined;
    if (clipboard === undefined) {
      console.warn('graph-explorer: the clipboard is unavailable; error details were not copied');
      setCopyState('failed');
      return;
    }
    clipboard.writeText(JSON.stringify(error, null, 2)).then(
      () => setCopyState('copied'),
      (reason: unknown) => {
        console.warn('graph-explorer: could not copy error details', reason);
        setCopyState('failed');
      },
    );
  };

  const reload = (): void => {
    if (onAction !== undefined) onAction('reload');
    else window.location.reload();
  };

  let action: ReactElement | null = null;
  switch (copy.action) {
    case 'retry':
      if (onRetry !== undefined) {
        action = (
          <button type="button" className="gx-button" onClick={onRetry}>
            {error.code === 'E_NOT_FOUND' ? 'Refresh' : ERROR_ACTION_LABEL.retry}
          </button>
        );
      }
      break;
    case 'smaller-window':
      // Only a caller that can shrink the request handles this action; without one the button would do nothing.
      if (onAction !== undefined) {
        action = (
          <button type="button" className="gx-button" onClick={() => onAction('smaller-window')}>
            {ERROR_ACTION_LABEL['smaller-window']}
          </button>
        );
      }
      break;
    case 'reload':
      action = (
        <button type="button" className="gx-button" onClick={reload}>
          {ERROR_ACTION_LABEL.reload}
        </button>
      );
      break;
    case 'copy':
      action = (
        <button type="button" className="gx-button" onClick={copyDetails}>
          {ERROR_ACTION_LABEL.copy}
        </button>
      );
      break;
    case 'none':
      break;
  }

  const blocking = 'blocking' in copy;
  return (
    <section
      className="gx-error"
      role={blocking ? 'alert' : 'group'}
      aria-labelledby={headingId}
      data-testid="error-details"
      data-error-code={error.code}
    >
      {/* A group is not announced on insertion; the summary rides on a polite status (a blocking error is already an assertive alert). */}
      {blocking ? null : <LiveSummary text={`${copy.headline}: ${error.message}`} />}
      <h3 id={headingId} className="gx-error__headline">
        {copy.headline}
      </h3>
      <dl className="gx-error__facts">
        <div>
          <dt>Code</dt>
          <dd>
            <code>{error.code}</code>
          </dd>
        </div>
        <div>
          <dt>Message</dt>
          <dd>{error.message}</dd>
        </div>
        {error.sourceId !== undefined ? (
          <div>
            <dt>Source</dt>
            <dd>{error.sourceId}</dd>
          </div>
        ) : null}
        {error.hint !== undefined ? (
          <div>
            <dt>Hint</dt>
            <dd>{error.hint}</dd>
          </div>
        ) : null}
        {error.status !== undefined ? (
          <div>
            <dt>Status</dt>
            <dd>{error.status}</dd>
          </div>
        ) : null}
        <div>
          <dt>Retryable</dt>
          <dd>{error.retryable ? 'yes' : 'no'}</dd>
        </div>
      </dl>
      {action}
      {copyState === 'copied' ? <span role="status">Copied</span> : null}
      {copyState === 'failed' ? <span role="status">Could not copy</span> : null}
    </section>
  );
}
