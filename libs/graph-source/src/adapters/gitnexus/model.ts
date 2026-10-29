/**
 * Pure row -> wire conversions for the GitNexus adapter. Nothing here talks to a process.
 */
import type { Row } from './parse';
import { optNum, optStr, str } from './parse';
import { encodeWire } from './ids';
import { COMMUNITY_KIND } from '../../window';
import type { PropValue, StyleHint, WireEdge, WireNode } from '../../contract/wire';

export const LABEL_MAX = 120;
export const CONTENT_MAX_BYTES = 64 * 1024;
/** Ids per `IN [...]` list in one query (keeps argv far below any OS limit: 400 x ~100 B = 40 KB). */
export const ID_CHUNK = 400;
/** Rows one incident-edge query may return before the window is flagged truncated. */
export const EDGE_ROW_CAP = 20000;

export function chunk<T>(items: readonly T[], size: number = ID_CHUNK): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

export const wireId = (raw: string): string => encodeWire(raw);

/** `importance` (0..1): log-scaled degree, so the canvas can size by it; 1000 neighbours saturates. */
export function importanceOf(degree: number): number {
  return Math.min(1, Math.log10(1 + Math.max(0, degree)) / 3);
}

function truncateLabel(text: string): string {
  const chars = [...text];
  return chars.length <= LABEL_MAX ? text : `${chars.slice(0, LABEL_MAX - 1).join('')}…`;
}

/** Short display text: the symbol name, else the file name, else the tail of the id. */
export function labelOf(row: Row, rawId: string): string {
  const name = optStr(row, 'nm');
  if (name !== undefined) return truncateLabel(name.replace(/\s+/g, ' ').trim());
  const fp = optStr(row, 'fp');
  if (fp !== undefined) return truncateLabel(fp.slice(fp.lastIndexOf('/') + 1));
  return truncateLabel(rawId.slice(rawId.lastIndexOf(':') + 1));
}

/** The display subset a node carries in `props`: where it lives. */
export function displayProps(row: Row): Record<string, PropValue> | undefined {
  const props: Record<string, PropValue> = {};
  const fp = optStr(row, 'fp');
  if (fp !== undefined) props['filePath'] = fp;
  const sl = optNum(row, 'sl');
  if (sl !== undefined) props['startLine'] = sl;
  return Object.keys(props).length === 0 ? undefined : props;
}

export interface NodeFacts {
  raw: string;
  node: WireNode;
}

/** A WireNode from a `Q.nodes`/`Q.list`/`Q.search` row; `degree` is attached by the caller when it is known. */
export function nodeFromRow(row: Row, degree?: number): NodeFacts {
  const raw = str(row, 'id');
  const node: WireNode = { id: wireId(raw), kind: encodeWire(str(row, 'k')), label: labelOf(row, raw) };
  const cid = optStr(row, 'cid');
  if (cid !== undefined) node.communityId = wireId(cid);
  const props = displayProps(row);
  if (props !== undefined) node.props = props;
  if (degree !== undefined) {
    node.degree = degree;
    node.importance = importanceOf(degree);
  }
  return { raw, node };
}

/** Edge identity is (source, rel, target), all wire-safe, so the `|` separators are unambiguous. */
export function edgeFrom(rawSource: string, rawRel: string, rawTarget: string): WireEdge {
  const source = wireId(rawSource);
  const target = wireId(rawTarget);
  const rel = encodeWire(rawRel);
  return { id: `${source}|${rel}|${target}`, source, target, rel };
}

/** Palette slot 0..11, stable for a name (FNV-1a), so a kind keeps its colour across restarts and sources. */
export function colorKeyOf(name: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < name.length; i += 1) {
    hash ^= name.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash % 12;
}

export function kindStyle(kind: string): StyleHint {
  return kind === COMMUNITY_KIND ? { colorKey: colorKeyOf(kind), shape: 'diamond', sizeBy: 'memberCount' } : { colorKey: colorKeyOf(kind), shape: 'circle', sizeBy: 'degree' };
}

/** Largest prefix of `text` whose UTF-8 encoding fits `maxBytes`, never splitting a code point. */
export function clipUtf8(text: string, maxBytes: number): { text: string; clipped: boolean } {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return { text, clipped: false };
  let bytes = 0;
  let end = 0;
  for (const ch of text) {
    const next = bytes + Buffer.byteLength(ch, 'utf8');
    if (next > maxBytes) break;
    bytes = next;
    end += ch.length;
  }
  return { text: text.slice(0, end), clipped: true };
}

/** A JSON-compatible property value, or undefined for anything the wire cannot carry. */
export function toPropValue(value: unknown): PropValue | undefined {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (Array.isArray(value)) {
    const items = value.map(toPropValue);
    return items.every((v) => v !== undefined) ? (items as PropValue[]) : undefined;
  }
  if (typeof value === 'object') {
    // Built from entries: `out['__proto__'] = ...` on an object would set the prototype and drop the key.
    const entries: Array<[string, PropValue]> = [];
    for (const [k, v] of Object.entries(value)) {
      const pv = toPropValue(v);
      if (pv === undefined) return undefined;
      entries.push([k, pv]);
    }
    return Object.fromEntries(entries);
  }
  return undefined;
}
