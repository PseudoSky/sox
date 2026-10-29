/** Renders a `PropValue` completely: scalars as text, arrays as ordered lists, objects as nested definition lists. */
import type { PropValue } from '@adhd/sox-graph-source/wire';
import type { ReactElement } from 'react';

export function PropertyValue(props: { value: PropValue }): ReactElement {
  const v = props.value;
  if (v === null) return <span className="gx-null">null</span>;
  if (Array.isArray(v)) {
    if (v.length === 0) return <span className="gx-null">[]</span>;
    return (
      <ol className="gx-prop-list">
        {v.map((item, i) => (
          <li key={i}>
            <PropertyValue value={item} />
          </li>
        ))}
      </ol>
    );
  }
  if (typeof v === 'object') {
    return <PropertyList props={v} />;
  }
  return <span className="gx-prop-text">{String(v)}</span>;
}

export function PropertyList(props: { props: Readonly<Record<string, PropValue>> }): ReactElement {
  const entries = Object.entries(props.props);
  if (entries.length === 0) return <span className="gx-null">{'{}'}</span>;
  return (
    <dl className="gx-props">
      {entries.map(([key, value]) => (
        <div key={key} className="gx-props__row" data-prop={key}>
          <dt>{key}</dt>
          <dd>
            <PropertyValue value={value} />
          </dd>
        </div>
      ))}
    </dl>
  );
}
