/**
 * NeighborhoodExpander (1fdcd72f AC-UI25 expansion half): depth, direction and relation choices that build the
 * `ExpandOptions` of an expansion. `rels` / `kinds` are sent ONLY when the user changed the relation selection
 * (otherwise the store applies the FilterPanel's hidden sets itself, so the two never disagree); `maxNodes` only
 * after a timeout, when it is halved down to a floor of 50.
 */
import type { NodeDetail, WireNode } from '@adhd/sox-graph-source/wire';
import { useState, type ReactElement } from 'react';
import type { UiError } from '../api/errors';
import { DEFAULT_MAX_NODES } from '../state/limits';
import type { ExpandOptions } from '../state/types';
import { ErrorDetails } from './status/ErrorDetails';

export const MIN_MAX_NODES = 50;

export interface NeighborhoodExpanderProps {
  node: WireNode;
  /** Per-rel counts for the relation picker. */
  degree?: NodeDetail['degree'];
  isMeta: boolean;
  isExpanded: boolean;
  pending: boolean;
  /** Why the node cannot be expanded, if it cannot. */
  blocked?: 'cap' | 'unsupported' | 'leaf';
  defaults: ExpandOptions;
  /** From the FilterPanel; those relations start unchecked. */
  hiddenRels: ReadonlySet<string>;
  error?: UiError;
  onExpand(o: ExpandOptions): void;
  onCollapse(): void;
}

export interface ExpanderChoice {
  depth: 1 | 2 | 3;
  direction: 'in' | 'out' | 'both';
  /** The relations the user ticked; `null` while the selection is untouched. */
  rels: readonly string[] | null;
  maxNodes?: number | undefined;
}

/** Pure: the request options for a choice (exported for the unit test of the parameter building). */
export function buildExpandOptions(choice: ExpanderChoice): ExpandOptions {
  return {
    depth: choice.depth,
    direction: choice.direction,
    ...(choice.rels !== null && choice.rels.length > 0 && { rels: [...choice.rels].sort() }),
    ...(choice.maxNodes !== undefined && { maxNodes: choice.maxNodes }),
  };
}

export function halveMaxNodes(current: number): number {
  return Math.max(MIN_MAX_NODES, Math.floor(current / 2));
}

const BLOCKED_TEXT: Record<NonNullable<NeighborhoodExpanderProps['blocked']>, string> = {
  leaf: 'No more neighbours',
  cap: 'Too many nodes are visible; collapse something first',
  unsupported: 'Not supported by this source',
};

export function NeighborhoodExpander(props: NeighborhoodExpanderProps): ReactElement {
  const { node, degree, isMeta, isExpanded, pending, blocked, defaults, hiddenRels, error } = props;
  const [depth, setDepth] = useState<1 | 2 | 3>(defaults.depth);
  const [direction, setDirection] = useState<'in' | 'out' | 'both'>(defaults.direction);
  const [picked, setPicked] = useState<ReadonlySet<string> | null>(null);
  const [maxNodes, setMaxNodes] = useState<number>(defaults.maxNodes ?? DEFAULT_MAX_NODES);
  const relNames = Object.keys(degree?.byRel ?? {}).sort();
  const checked = (rel: string): boolean => (picked === null ? !hiddenRels.has(rel) : picked.has(rel));
  const noneChecked = picked !== null && picked.size === 0;

  if (isMeta) {
    return (
      <div className="gx-expander" data-testid="neighborhood-expander">
        {isExpanded ? (
          <button type="button" className="gx-button" onClick={props.onCollapse}>
            Collapse community
          </button>
        ) : (
          <button
            type="button"
            className="gx-button"
            disabled={pending || blocked !== undefined}
            aria-busy={pending || undefined}
            onClick={() => props.onExpand({ depth: 1, direction: 'both' })}
          >
            {pending ? 'Expanding' : 'Expand community'}
          </button>
        )}
        {blocked !== undefined ? <p className="gx-muted">{BLOCKED_TEXT[blocked]}</p> : null}
        {error !== undefined ? <ErrorDetails error={error} /> : null}
      </div>
    );
  }

  const choice = (over: Partial<ExpanderChoice> = {}): ExpanderChoice => ({
    depth,
    direction,
    rels: picked === null ? null : [...picked],
    ...over,
  });
  const idBase = `gx-exp-${node.id}`;

  return (
    <div className="gx-expander" data-testid="neighborhood-expander">
      <div className="gx-expander__controls">
        <label htmlFor={`${idBase}-depth`}>Depth</label>
        <select id={`${idBase}-depth`} className="gx-select" value={depth} onChange={(e) => setDepth(Number(e.target.value) as 1 | 2 | 3)}>
          <option value={1}>1</option>
          <option value={2}>2</option>
          <option value={3}>3</option>
        </select>
        <label htmlFor={`${idBase}-dir`}>Direction</label>
        <select id={`${idBase}-dir`} className="gx-select" value={direction} onChange={(e) => setDirection(e.target.value as 'in' | 'out' | 'both')}>
          <option value="both">both</option>
          <option value="out">out</option>
          <option value="in">in</option>
        </select>
      </div>
      {relNames.length > 0 ? (
        <fieldset className="gx-expander__rels">
          <legend>Relations</legend>
          {relNames.map((rel) => {
            const c = degree?.byRel[rel];
            return (
              <label key={rel} className="gx-check">
                <input
                  type="checkbox"
                  checked={checked(rel)}
                  onChange={() => {
                    const next = new Set(picked ?? relNames.filter((r) => !hiddenRels.has(r)));
                    if (next.has(rel)) next.delete(rel);
                    else next.add(rel);
                    setPicked(next);
                  }}
                />
                <span>{rel}</span>
                <span className="gx-count">{c !== undefined ? `in ${c.in} / out ${c.out}` : ''}</span>
              </label>
            );
          })}
        </fieldset>
      ) : null}
      <button
        type="button"
        className="gx-button"
        disabled={pending || blocked !== undefined || noneChecked}
        aria-busy={pending || undefined}
        onClick={() => props.onExpand(buildExpandOptions(choice({ maxNodes: maxNodes === DEFAULT_MAX_NODES ? undefined : maxNodes })))}
      >
        {pending ? 'Expanding' : isExpanded ? 'Expand again' : 'Expand neighbours'}
      </button>
      {blocked !== undefined ? <p className="gx-muted">{BLOCKED_TEXT[blocked]}</p> : null}
      {noneChecked ? <p className="gx-muted">Tick at least one relation</p> : null}
      {error !== undefined ? (
        <ErrorDetails
          error={error}
          onAction={(a) => {
            if (a !== 'smaller-window') return;
            const next = halveMaxNodes(maxNodes);
            setMaxNodes(next);
            props.onExpand(buildExpandOptions(choice({ maxNodes: next })));
          }}
        />
      ) : null}
    </div>
  );
}
