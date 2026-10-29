/**
 * Identifier hygiene for the GitNexus adapter (API-CONTRACT.md B0a, AC-G22, AC-G89).
 *
 * Three rules, all enforced here so no other module concatenates raw text into a query:
 *  1. Every id, kind and rel that LEAVES the adapter is wire-safe: characters that would break a comma-joined list
 *     (`,`), a `|`/`&`-delimited composite, a query literal (`'`, `"`, `;`, `\`) or a line (control characters) are
 *     percent-encoded, `%` first, so the mapping is injective and reversible.
 *  2. Every id, kind and rel that ENTERS the adapter must be in canonical wire form (`encodeWire(decodeWire(x)) === x`),
 *     so a hand-written `'; MATCH ...` payload is `E_BAD_REQUEST` before any query is built.
 *  3. A query only ever contains a decoded id as an escaped double-quoted literal built by `cypherString`, and kinds/rels
 *     only as validated bare identifiers.
 */
import { createGraphSourceError } from '../../contract/errors';

const UNSAFE = /[%,|&'";\\\u0000-\u001f\u007f]/g;
const RAW_UNSAFE_ON_WIRE = /[,|&'";\\\u0000-\u001f\u007f]/;
const BAD_PERCENT = /%(?![0-9A-F]{2})/;
const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

/** Longest id accepted from a caller. Real ids top out well under 1 KiB; the bound keeps one query's argv small. */
export const MAX_ID_LENGTH = 1024;

const hex = (code: number): string => `%${code.toString(16).toUpperCase().padStart(2, '0')}`;

/** Raw string from the index -> wire-safe string (no `,` `|` `&` quote `;` backslash or control character). */
export function encodeWire(raw: string): string {
  return raw.replace(UNSAFE, (ch) => hex(ch.charCodeAt(0)));
}

/** Inverse of `encodeWire` for canonical input. Callers validate with `assertWireId` first. */
export function decodeWire(wire: string): string {
  return wire.replace(/%([0-9A-F]{2})/g, (_m, h: string) => String.fromCharCode(parseInt(h, 16)));
}

function badId(what: string, reason: string): never {
  throw createGraphSourceError('E_BAD_REQUEST', `invalid ${what}: ${reason}`, {
    hint: 'Ids are opaque values previously returned by this source; do not construct them.',
  });
}

/** Validates a caller-supplied node id and returns the RAW id used in queries. */
export function toRawId(wire: unknown, what = 'node id'): string {
  if (typeof wire !== 'string' || wire.length === 0) return badId(what, 'must be a non-empty string');
  if (wire.length > MAX_ID_LENGTH) return badId(what, `longer than ${MAX_ID_LENGTH} characters`);
  if (RAW_UNSAFE_ON_WIRE.test(wire)) return badId(what, 'contains a character that is never valid on the wire');
  if (BAD_PERCENT.test(wire)) return badId(what, 'malformed percent escape');
  const raw = decodeWire(wire);
  if (encodeWire(raw) !== wire) return badId(what, 'not in canonical form');
  // Control characters other than \n \r \t have no literal escape in the query dialect; no real id carries one.
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(raw)) return badId(what, 'contains a control character');
  return raw;
}

/** A node kind (table label) or relationship type, bare-identifier only; returns the RAW name. */
export function toIdentifier(wire: unknown, what: 'kind' | 'rel'): string {
  if (typeof wire !== 'string') return badId(what, 'must be a string');
  const raw = RAW_UNSAFE_ON_WIRE.test(wire) || BAD_PERCENT.test(wire) ? undefined : decodeWire(wire);
  if (raw === undefined || !IDENTIFIER.test(raw)) {
    return badId(what, `'${wire.slice(0, 40)}' is not an identifier (letters, digits, underscore; max 64)`);
  }
  return raw;
}

/** A quoted, escaped query literal for a RAW string. Only `toRawId`/search-validated text may reach it. */
export function cypherString(raw: string): string {
  const escaped = raw.replace(/[\\"\n\r\t]/g, (ch) => (ch === '\\' ? '\\\\' : ch === '"' ? '\\"' : ch === '\n' ? '\\n' : ch === '\r' ? '\\r' : '\\t'));
  return `"${escaped}"`;
}

export function cypherList(values: readonly string[]): string {
  return `[${values.map(cypherString).join(', ')}]`;
}

const SEARCH_TEXT = /^[\p{L}\p{N} _.:#/@$+=~()<>{}[\]-]{2,100}$/u;

/** Free-text search needle: lower-cased (the query compares `lower(name)`), restricted to a safe character class. */
export function toSearchNeedle(text: unknown): string {
  if (typeof text !== 'string') return badId('search text', 'must be a string');
  const trimmed = text.trim();
  if (!SEARCH_TEXT.test(trimmed)) {
    return badId('search text', 'must be 2-100 characters of letters, digits, spaces and . : # / @ $ + = ~ ( ) < > { } [ ] _ -');
  }
  return trimmed.toLowerCase();
}

// ---------- cursor positions (the `after` tuple of a keyset cursor is caller-controlled text and numbers) ----------
const NO_LITERAL_ESCAPE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

function badCursor(reason: string): never {
  throw createGraphSourceError('E_BAD_REQUEST', `invalid cursor: ${reason}`, { hint: 'Restart from the first page (omit the cursor).' });
}

function cursorId(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) return badCursor('position is not an id');
  if (value.length > MAX_ID_LENGTH) return badCursor(`position id is longer than ${MAX_ID_LENGTH} characters`);
  if (NO_LITERAL_ESCAPE.test(value)) return badCursor('position id contains a control character');
  return value;
}

/** The `after` tuple `[rawId]` of an id-ordered cursor, validated before it can reach a query. Ids here are RAW (as stored in the index). */
export function cursorAfterId(after: ReadonlyArray<string | number>): string {
  if (after.length !== 1) return badCursor('position has the wrong shape');
  return cursorId(after[0]);
}

/** The `after` tuple `[count, rawId]` of a count-ranked cursor: `count` an integer in `0..max`, `rawId` as `cursorAfterId`. */
export function cursorAfterCountId(after: ReadonlyArray<string | number>, max = Number.MAX_SAFE_INTEGER): readonly [number, string] {
  if (after.length !== 2) return badCursor('position has the wrong shape');
  const count = after[0];
  if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0 || count > max) return badCursor('position rank is not a valid count');
  return [count, cursorId(after[1])];
}
