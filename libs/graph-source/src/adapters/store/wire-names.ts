/**
 * Wire spelling of node ids, kinds and relation names (API-CONTRACT.md B0a, AC-G88).
 *
 * List parameters travel comma-joined and edge ids join their parts with `|`, so a `,` inside a value is
 * unrepresentable and `|`/`&` must not appear in an id. The adapter therefore never emits a raw value containing one
 * of `% , | &`: it percent-encodes exactly those four characters. The encoding is injective (the `%` itself is
 * encoded), so an incoming wire value maps back to exactly one stored value and no lookup table is needed.
 */
const ENCODED = /[%,|&]/g;
const DECODED = /%(25|2C|7C|26)/g;

/** Stored value -> wire value. Identity for values without `% , | &` (every `crypto.randomUUID()` uid). */
export function encodeWireName(raw: string): string {
  return raw.replace(ENCODED, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`);
}

/** Wire value -> stored value; the exact inverse of `encodeWireName`. Sequences it never emits are left untouched. */
export function decodeWireName(wire: string): string {
  return wire.replace(DECODED, (_m, hex: string) => String.fromCharCode(parseInt(hex, 16)));
}

/** True when `value` is already a legal wire spelling (contains none of `, | &`). */
export function isWireSafe(value: string): boolean {
  return !/[,|&]/.test(value);
}

/** Edge ids are opaque to clients; this one is stable across rowid rebuilds because it is built from uids and the rel. */
export function wireEdgeId(srcUid: string, rel: string, dstUid: string): string {
  return `${encodeWireName(srcUid)}|${encodeWireName(rel)}|${encodeWireName(dstUid)}`;
}
