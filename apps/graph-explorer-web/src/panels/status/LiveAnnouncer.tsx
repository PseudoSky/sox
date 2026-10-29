/**
 * LiveAnnouncer (UI-SPEC section 6; 1fdcd72f AC-UI33): two permanently mounted live regions (polite, assertive) whose
 * text is swapped, so assistive technology announces each change. It renders the store's `announcements`; the 5 s
 * throttle for polite messages is the store action's (`announce`), not this component's.
 *
 * The text sits in a child keyed by the announcement id: two identical consecutive messages ("Selected Bravo" twice)
 * would otherwise leave the DOM untouched and the second would be silent.
 */
import type { ReactElement } from 'react';

export interface LiveAnnouncement {
  id: string;
  text: string;
  politeness: 'polite' | 'assertive';
}

export interface LiveAnnouncerProps {
  announcements: readonly LiveAnnouncement[];
}

function latest(list: readonly LiveAnnouncement[], politeness: LiveAnnouncement['politeness']): LiveAnnouncement | undefined {
  for (let i = list.length - 1; i >= 0; i--) {
    const a = list[i];
    if (a !== undefined && a.politeness === politeness) return a;
  }
  return undefined;
}

export function LiveAnnouncer(props: LiveAnnouncerProps): ReactElement {
  const polite = latest(props.announcements, 'polite');
  const assertive = latest(props.announcements, 'assertive');
  return (
    <div className="gx-visually-hidden" data-testid="live-announcer">
      <div role="status" aria-live="polite" aria-atomic="true" data-testid="announcer-polite" data-announcement-id={polite?.id}>
        {polite !== undefined ? <span key={polite.id}>{polite.text}</span> : null}
      </div>
      <div role="alert" aria-live="assertive" aria-atomic="true" data-testid="announcer-assertive" data-announcement-id={assertive?.id}>
        {assertive !== undefined ? <span key={assertive.id}>{assertive.text}</span> : null}
      </div>
    </div>
  );
}
