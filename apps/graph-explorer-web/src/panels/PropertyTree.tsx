/**
 * Renders a `PropValue` as completely as is safe: scalars as text, arrays as ordered lists, objects as nested
 * definition lists. A property bag is server data of unknown shape, so nesting depth and the entries listed per level
 * are capped (`PROPERTY_MAX_DEPTH`, `PROPERTY_MAX_ITEMS`); whatever is cut is announced with a visible "… truncated" marker.
 */
import type { PropValue } from '@adhd/sox-graph-source/wire';
import type { ReactElement } from 'react';

export const PROPERTY_MAX_DEPTH = 6;
export const PROPERTY_MAX_ITEMS = 100;

function Truncated(props: { omitted?: number }): ReactElement {
  return <span className="gx-null gx-truncated">{props.omitted === undefined ? '… truncated' : `… truncated (${props.omitted} more)`}</span>;
}

export function PropertyValue(props: { value: PropValue; depth?: number }): ReactElement {
  const v = props.value;
  const depth = props.depth ?? 0;
  if (v === null) return <span className="gx-null">null</span>;
  if (Array.isArray(v)) {
    if (v.length === 0) return <span className="gx-null">[]</span>;
    if (depth >= PROPERTY_MAX_DEPTH) return <Truncated />;
    const shown = v.slice(0, PROPERTY_MAX_ITEMS);
    return (
      <>
        <ol className="gx-prop-list">
          {shown.map((item, i) => (
            <li key={i}>
              <PropertyValue value={item} depth={depth + 1} />
            </li>
          ))}
        </ol>
        {v.length > shown.length ? <Truncated omitted={v.length - shown.length} /> : null}
      </>
    );
  }
  if (typeof v === 'object') {
    if (depth >= PROPERTY_MAX_DEPTH) return <Truncated />;
    return <PropertyList props={v} depth={depth + 1} />;
  }
  return <span className="gx-prop-text">{String(v)}</span>;
}

export function PropertyList(props: { props: Readonly<Record<string, PropValue>>; depth?: number }): ReactElement {
  const depth = props.depth ?? 0;
  const entries = Object.entries(props.props);
  if (entries.length === 0) return <span className="gx-null">{'{}'}</span>;
  const shown = entries.slice(0, PROPERTY_MAX_ITEMS);
  return (
    <>
      <dl className="gx-props">
        {shown.map(([key, value]) => (
          <div key={key} className="gx-props__row" data-prop={key}>
            <dt>{key}</dt>
            <dd>
              <PropertyValue value={value} depth={depth} />
            </dd>
          </div>
        ))}
      </dl>
      {entries.length > shown.length ? <Truncated omitted={entries.length - shown.length} /> : null}
    </>
  );
}
