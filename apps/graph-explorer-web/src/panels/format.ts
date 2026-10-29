/** Small pure formatters shared by the panels. Nothing here reads a clock; callers inject `now` where they need one. */
import { formatCount } from '../state/selectors';

export { formatCount };

const pad2 = (n: number): string => String(n).padStart(2, '0');

/** Local wall-clock time as `HH:MM:SS` (UI-SPEC-states section 6: "Updated 14:02:11"). */
export function formatClock(epochMs: number): string {
  const d = new Date(epochMs);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

/** An ISO timestamp is shown as the server sent it, so the text never depends on the viewer's time zone. */
export function isPast(iso: string, nowMs: number): boolean {
  const t = Date.parse(iso);
  return Number.isFinite(t) && t < nowMs;
}

/** "validateUser, entity, 13 connections" (the canvas keyboard layer and the table announce nodes this way). */
export function describeNode(n: { label: string; kind: string; degree?: number }): string {
  const connections = n.degree === undefined ? '' : `, ${formatCount(n.degree)} ${n.degree === 1 ? 'connection' : 'connections'}`;
  return `${n.label}, ${n.kind}${connections}`;
}
