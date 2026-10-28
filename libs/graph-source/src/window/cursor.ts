/**
 * Opaque keyset cursors (API-CONTRACT.md A `Cursor`): `base64url(JSON{v,k,after}) + '.' + check`.
 * The check word makes a hand-edited or truncated cursor fail loudly with `E_BAD_REQUEST` instead of silently
 * restarting a page or skipping rows. It is tamper-EVIDENCE for accidents and client bugs, not authentication
 * (the API is loopback-only and read-only; there is nothing to forge access to).
 */
import { createGraphSourceError } from '../contract/errors';
import type { Cursor } from '../contract/wire';

/** A keyset position: the sort tuple of the last row served (numbers and strings only, so JSON round-trips exactly). */
export type SortKey = ReadonlyArray<string | number>;

export interface CursorPayload {
  /** Scopes the cursor to one operation (`'overview'`, `'members:<id>'`, `'list:<kind>'` ...). */
  kind: string;
  after: SortKey;
}

const CURSOR_VERSION = 1;

/** FNV-1a 32-bit over UTF-16 code units, hex. Pure JS so this module stays browser-safe. */
function checkWord(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

function toBase64Url(text: string): string {
  return Buffer.from(text, 'utf8').toString('base64url');
}

/** `undefined` when `text` is not base64url (Buffer would silently skip illegal characters). */
function fromBase64Url(text: string): string | undefined {
  return /^[A-Za-z0-9_-]*$/.test(text) ? Buffer.from(text, 'base64url').toString('utf8') : undefined;
}

export function encodeCursor(payload: CursorPayload): Cursor {
  const body = toBase64Url(JSON.stringify({ v: CURSOR_VERSION, k: payload.kind, a: payload.after }));
  return `${body}.${checkWord(body)}`;
}

function bad(reason: string): never {
  throw createGraphSourceError('E_BAD_REQUEST', `invalid cursor: ${reason}`, { hint: 'Restart from the first page (omit the cursor).' });
}

function isSortKey(value: unknown): value is SortKey {
  return Array.isArray(value) && value.every((v) => typeof v === 'string' || (typeof v === 'number' && Number.isFinite(v)));
}

/** Decode and validate. Any malformed, tampered, foreign-version or wrong-`kind` cursor is `E_BAD_REQUEST`. */
export function decodeCursor(cursor: Cursor, expectedKind: string): CursorPayload {
  const dot = cursor.lastIndexOf('.');
  if (dot < 1) return bad('malformed');
  const body = cursor.slice(0, dot);
  if (checkWord(body) !== cursor.slice(dot + 1)) return bad('checksum mismatch');
  const json = fromBase64Url(body);
  if (json === undefined) return bad('not base64url');
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch (cause) {
    throw createGraphSourceError('E_BAD_REQUEST', 'invalid cursor: undecodable', { cause, hint: 'Restart from the first page (omit the cursor).' });
  }
  if (typeof parsed !== 'object' || parsed === null) return bad('malformed');
  const record = parsed as { v?: unknown; k?: unknown; a?: unknown };
  if (record.v !== CURSOR_VERSION) return bad('unsupported version');
  if (typeof record.k !== 'string' || !isSortKey(record.a)) return bad('malformed');
  if (record.k !== expectedKind) return bad(`issued for '${record.k}', not '${expectedKind}'`);
  return { kind: record.k, after: record.a };
}

/** Lexicographic comparison of two sort tuples (numbers numerically, strings by code unit). */
export function compareSortKeys(a: SortKey, b: SortKey): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i += 1) {
    const x = a[i] as string | number;
    const y = b[i] as string | number;
    if (x === y) continue;
    if (typeof x === 'number' && typeof y === 'number') return x < y ? -1 : 1;
    return String(x) < String(y) ? -1 : 1;
  }
  return a.length - b.length;
}

export interface PageOptions<T> {
  kind: string;
  limit: number;
  cursor?: Cursor | undefined;
  /** Ascending sort tuple; MUST be unique per item (end it with the id) and consistent with the order of `items`. */
  key: (item: T) => SortKey;
}

export interface Page<T> {
  items: T[];
  next?: Cursor;
}

/**
 * Keyset-page an already-sorted list. The cursor stores the LAST SERVED item's key, so each item is served exactly once
 * even if rows are inserted or removed between pages (offset cursors cannot promise that).
 * `items` must be sorted ascending by `key` with unique keys (end the tuple with the id); that is the caller's contract.
 */
export function paginate<T>(items: readonly T[], options: PageOptions<T>): Page<T> {
  const { kind, limit, key } = options;
  const after = options.cursor === undefined ? undefined : decodeCursor(options.cursor, kind).after;
  let start = 0;
  if (after !== undefined) {
    // binary search: first index whose key is strictly greater than `after`
    let lo = 0;
    let hi = items.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (compareSortKeys(key(items[mid] as T), after) > 0) hi = mid;
      else lo = mid + 1;
    }
    start = lo;
  }
  const slice = items.slice(start, start + limit);
  const last = slice[slice.length - 1];
  const more = start + limit < items.length;
  return more && last !== undefined ? { items: slice, next: encodeCursor({ kind, after: key(last) }) } : { items: slice };
}
