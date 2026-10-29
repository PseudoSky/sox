/**
 * Legend (1fdcd72f AC-UI27): kinds and relations rendered from the SAME `StyleBook` the canvas uses, so a legend
 * entry's slot and shape are the node's. Entries that are absent from the current window are shown muted with a text
 * note (not by dimming alone).
 */
import type { KindInfo, RelInfo } from '@adhd/sox-graph-source/wire';
import type { ReactElement } from 'react';
import { ShapeIcon } from './ShapeIcon';
import type { StyleBook } from './style-book';

export interface LegendProps {
  kinds: readonly KindInfo[];
  rels: readonly RelInfo[];
  styleBook: StyleBook;
  theme: 'light' | 'dark';
  presentKinds: ReadonlySet<string>;
  presentRels: ReadonlySet<string>;
  loading?: boolean;
}

export function Legend(props: LegendProps): ReactElement | null {
  const { kinds, rels, styleBook, theme, presentKinds, presentRels } = props;
  if (props.loading === true) {
    return (
      <div className="gx-legend" data-testid="legend" aria-busy="true">
        <span className="gx-skeleton" aria-hidden="true" />
      </div>
    );
  }
  if (kinds.length === 0 && rels.length === 0) return null;
  return (
    <section className="gx-legend" data-testid="legend" data-theme-name={theme} aria-labelledby="gx-legend-title">
      <h2 id="gx-legend-title" className="gx-panel__title">
        Legend
      </h2>
      <ul className="gx-legend__list" aria-label="Node kinds">
        {kinds.map((k) => {
          const s = styleBook.node(k.kind);
          const present = presentKinds.has(k.kind);
          return (
            <li key={k.kind} className={present ? 'gx-legend__item' : 'gx-legend__item gx-legend__item--absent'} data-kind={k.kind} data-present={present}>
              <ShapeIcon colorSlot={s.colorSlot} shape={s.shape} />
              <span>{k.kind}</span>
              <span className="gx-visually-hidden">{`, ${s.shape}`}</span>
              {present ? null : <span className="gx-legend__note"> (not in view)</span>}
            </li>
          );
        })}
      </ul>
      <ul className="gx-legend__list" aria-label="Relations">
        {rels.map((r) => {
          const s = styleBook.rel(r.rel);
          const present = presentRels.has(r.rel);
          return (
            <li key={r.rel} className={present ? 'gx-legend__item' : 'gx-legend__item gx-legend__item--absent'} data-rel={r.rel} data-present={present}>
              <span
                className={s.dashed ? 'gx-legend__edge gx-legend__edge--dashed' : 'gx-legend__edge'}
                style={{ borderTopColor: `var(--gx-slot-${s.colorSlot})` }}
                aria-hidden="true"
                data-slot={s.colorSlot}
              />
              <span>{r.rel}</span>
              {s.dashed ? <span className="gx-visually-hidden">, dashed</span> : null}
              {present ? null : <span className="gx-legend__note"> (not in view)</span>}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
