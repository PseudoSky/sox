/**
 * NodeInspector (1fdcd72f AC-G46, AC-UI17, AC-UI25, AC-UI50): everything the server knows about the selected node.
 * Renders EVERY key of `NodeDetail.props` (nested objects and arrays included), `content` with its truncation notice,
 * `degree.byRel`, `temporal`, the `related` links, the community line (a link when the meta-node is loaded), the
 * `validTo` text, and for a selected edge its rel, weight, `createdAt` and `props`.
 */
import type { NodeDetail, NodeId, SourceId, WireEdge, WireNode } from '@adhd/sox-graph-source/wire';
import { useEffect, useRef, type KeyboardEvent, type ReactElement } from 'react';
import type { UiError } from '../api/errors';
import { DEFAULT_MAX_NODES } from '../state/limits';
import type { ExpandOptions } from '../state/types';
import { CONTENT_MAX_BYTES, formatCount, formatKiB, isPast } from './format';
import { NeighborhoodExpander } from './NeighborhoodExpander';
import { PropertyList } from './PropertyTree';
import { ShapeIcon } from './ShapeIcon';
import { ErrorDetails } from './status/ErrorDetails';
import type { StyleBook } from './style-book';

export interface NodeInspectorProps {
  sourceId: SourceId;
  nodeId: NodeId | null;
  /** The in-window node (instant paint before the detail arrives). */
  preview: WireNode | null;
  query: { status: 'idle' | 'loading' | 'error' | 'success'; data?: NodeDetail; error?: UiError };
  /** The meta-node of `communityId`, when it is loaded; otherwise the raw id is shown. */
  community?: { id: NodeId; label: string; expanded: boolean };
  /** Edge selected on the canvas or in the table (there is no edge-detail operation). */
  selectedEdge?: WireEdge | null;
  styleBook: StyleBook;
  onNavigate(id: NodeId): void;
  onExpand(id: NodeId, opts: ExpandOptions): void;
  onCollapse(id: NodeId): void;
  onClose(): void;
  onRetry(): void;
  // ---- expansion state, derived by the connected component ----
  isExpanded?: boolean;
  expandPending?: boolean;
  expandBlocked?: 'cap' | 'unsupported' | 'leaf';
  expandError?: UiError;
  hiddenRels?: ReadonlySet<string>;
  /** The selected node was removed from the source by a refresh; its last known data stays visible. */
  removed?: boolean;
  /** Epoch ms used to decide whether `validTo` is in the past; defaults to the wall clock. */
  now?: () => number;
  /**
   * Bumped by the caller when focus should move to the heading (a node was opened from the keyboard). A change after the
   * first render focuses the heading once the new content has committed; the empty-state heading is never focused.
   */
  focusToken?: number;
}

const DEFAULTS: ExpandOptions = { depth: 1, direction: 'both', maxNodes: DEFAULT_MAX_NODES };

export function NodeInspector(props: NodeInspectorProps): ReactElement {
  const { nodeId, preview, query, community, selectedEdge, styleBook } = props;
  const headingRef = useRef<HTMLHeadingElement>(null);
  const now = props.now ?? Date.now;
  const hasSelection = nodeId !== null || (selectedEdge !== undefined && selectedEdge !== null);

  const seenFocusToken = useRef(props.focusToken);
  useEffect(() => {
    if (props.focusToken === seenFocusToken.current) return;
    seenFocusToken.current = props.focusToken;
    if (hasSelection) headingRef.current?.focus();
  }, [props.focusToken, hasSelection]);

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>): void => {
    if (e.key === 'Escape') {
      e.stopPropagation();
      props.onClose();
    }
  };

  if (!hasSelection) {
    return (
      <div className="gx-inspector-body" data-testid="node-inspector" data-state="empty">
        <h2 className="gx-panel__title" ref={headingRef} tabIndex={-1}>
          Inspector
        </h2>
        <p className="gx-muted">Select a node</p>
      </div>
    );
  }

  const detail = query.data;
  const node = detail?.node ?? preview;
  const loading = query.status === 'loading';
  const notFound = query.status === 'error' && query.error?.code === 'E_NOT_FOUND';
  const validTo = detail?.temporal?.validTo ?? node?.validTo;
  const communityId = node?.communityId;
  const style = node !== null && node !== undefined ? styleBook.node(node.kind) : null;
  const edge = selectedEdge ?? null;

  return (
    <div className="gx-inspector-body" data-testid="node-inspector" data-state={query.status} aria-busy={loading || undefined} onKeyDown={onKeyDown}>
      <div className="gx-inspector-body__head">
        <h2 className="gx-panel__title gx-inspector-body__title" ref={headingRef} tabIndex={-1}>
          {node !== null && node !== undefined ? node.label : (nodeId ?? 'Inspector')}
        </h2>
        <button type="button" className="gx-button gx-button--quiet" onClick={props.onClose}>
          Close
        </button>
      </div>

      {props.removed === true ? (
        <p className="gx-banner gx-banner--warning" role="status">
          This node was removed from the source. Its last known data is shown.
        </p>
      ) : null}

      {notFound ? (
        <p role="status" className="gx-muted">
          This node no longer exists
        </p>
      ) : query.status === 'error' && query.error !== undefined ? (
        <ErrorDetails error={query.error} onRetry={props.onRetry} />
      ) : null}

      {node !== null && node !== undefined ? (
        <>
          <p className="gx-inspector-body__kind">
            {style !== null ? <ShapeIcon colorSlot={style.colorSlot} shape={style.shape} /> : null}
            <span>{node.kind}</span>
            {node.meta !== undefined ? <span className="gx-count">{`community of ${formatCount(node.meta.memberCount)}`}</span> : null}
          </p>
          <p className="gx-inspector-body__id">
            <span className="gx-muted">id </span>
            <code>{node.id}</code>
          </p>
          {communityId !== undefined ? (
            <p className="gx-inspector-body__community" data-testid="inspector-community">
              <span className="gx-muted">Community: </span>
              {community !== undefined && community.id === communityId ? (
                <button type="button" className="gx-link" onClick={() => props.onNavigate(community.id)}>
                  {community.label}
                </button>
              ) : (
                <code>{communityId}</code>
              )}
            </p>
          ) : null}
          {validTo !== undefined ? (
            <p data-testid="inspector-valid-to">
              Valid until <time dateTime={validTo}>{validTo}</time>
              {isPast(validTo, now()) ? ' (expired)' : ''}
            </p>
          ) : null}
          <NeighborhoodExpander
            key={node.id}
            node={node}
            {...(detail !== undefined && { degree: detail.degree })}
            isMeta={node.meta !== undefined}
            isExpanded={props.isExpanded === true}
            pending={props.expandPending === true}
            {...(props.expandBlocked !== undefined && { blocked: props.expandBlocked })}
            defaults={DEFAULTS}
            hiddenRels={props.hiddenRels ?? new Set()}
            {...(props.expandError !== undefined && { error: props.expandError })}
            onExpand={(o) => props.onExpand(node.id, o)}
            onCollapse={() => props.onCollapse(node.id)}
          />
        </>
      ) : null}

      {loading && detail === undefined ? (
        <div aria-hidden="true">
          <span className="gx-skeleton" />
          <span className="gx-skeleton" />
        </div>
      ) : null}

      {detail !== undefined ? (
        <>
          <section aria-labelledby="gx-insp-degree">
            <h3 id="gx-insp-degree" className="gx-panel__subtitle">
              Degree
            </h3>
            <p>{`in ${formatCount(detail.degree.in)} / out ${formatCount(detail.degree.out)}`}</p>
            {Object.keys(detail.degree.byRel).length > 0 ? (
              <ul className="gx-plain-list" aria-label="Degree by relation">
                {Object.entries(detail.degree.byRel).map(([rel, c]) => (
                  <li key={rel} data-rel={rel}>
                    <code>{rel}</code> {`in ${formatCount(c.in)} / out ${formatCount(c.out)}`}
                  </li>
                ))}
              </ul>
            ) : null}
          </section>

          <section aria-labelledby="gx-insp-props">
            <h3 id="gx-insp-props" className="gx-panel__subtitle">
              Properties
            </h3>
            {Object.keys(detail.props).length === 0 ? <p className="gx-muted">No properties</p> : <PropertyList props={detail.props} />}
          </section>

          {detail.content !== undefined ? (
            <section aria-labelledby="gx-insp-content">
              <h3 id="gx-insp-content" className="gx-panel__subtitle">
                Content
              </h3>
              <pre className="gx-content" tabIndex={0}>
                {detail.content}
              </pre>
              {detail.contentTruncated === true ? <p className="gx-muted">{`Content truncated at ${formatKiB(CONTENT_MAX_BYTES)}`}</p> : null}
            </section>
          ) : null}

          {detail.temporal !== undefined ? (
            <section aria-labelledby="gx-insp-temporal">
              <h3 id="gx-insp-temporal" className="gx-panel__subtitle">
                Temporal
              </h3>
              <dl className="gx-props">
                {detail.temporal.validFrom !== undefined ? (
                  <div className="gx-props__row">
                    <dt>Valid from</dt>
                    <dd>{detail.temporal.validFrom}</dd>
                  </div>
                ) : null}
                {detail.temporal.validTo !== undefined ? (
                  <div className="gx-props__row">
                    <dt>Valid to</dt>
                    <dd>{detail.temporal.validTo}</dd>
                  </div>
                ) : null}
                {detail.temporal.createdAt !== undefined ? (
                  <div className="gx-props__row">
                    <dt>Created</dt>
                    <dd>{detail.temporal.createdAt}</dd>
                  </div>
                ) : null}
              </dl>
            </section>
          ) : null}

          {detail.related !== undefined && detail.related.length > 0 ? (
            <section aria-labelledby="gx-insp-related">
              <h3 id="gx-insp-related" className="gx-panel__subtitle">
                Related
              </h3>
              <ul className="gx-plain-list">
                {detail.related.map((r, i) => (
                  <li key={`${i}|${r.nodeId}`}>
                    <button type="button" className="gx-link" onClick={() => props.onNavigate(r.nodeId)}>
                      {r.label}
                    </button>
                  </li>
                ))}
              </ul>
            </section>
          ) : null}
        </>
      ) : null}

      {edge !== null ? (
        <section aria-labelledby="gx-insp-edge" data-testid="inspector-edge">
          <h3 id="gx-insp-edge" className="gx-panel__subtitle">
            Selected edge
          </h3>
          <dl className="gx-props">
            <div className="gx-props__row">
              <dt>Relation</dt>
              <dd>
                <code>{edge.rel}</code>
              </dd>
            </div>
            <div className="gx-props__row">
              <dt>From</dt>
              <dd>
                <code>{edge.source}</code>
              </dd>
            </div>
            <div className="gx-props__row">
              <dt>To</dt>
              <dd>
                <code>{edge.target}</code>
              </dd>
            </div>
            {edge.weight !== undefined ? (
              <div className="gx-props__row">
                <dt>Weight</dt>
                <dd>{formatCount(edge.weight)}</dd>
              </div>
            ) : null}
            {edge.createdAt !== undefined ? (
              <div className="gx-props__row">
                <dt>Created</dt>
                <dd>
                  <time dateTime={edge.createdAt}>{edge.createdAt}</time>
                </dd>
              </div>
            ) : null}
          </dl>
          {edge.props !== undefined && Object.keys(edge.props).length > 0 ? <PropertyList props={edge.props} /> : null}
        </section>
      ) : null}
    </div>
  );
}
