/**
 * Failure mode guarded: the id codec stops being reversible or lets an unsafe character through (a comma in an emitted id
 * breaks comma-joined list parameters; a quote in a query literal breaks out of it), the search needle admits characters the
 * query builder does not expect, or the model helpers mis-clip multibyte content / mis-handle odd property values.
 * Tier: S (pure functions).
 * Gap statement: property-style coverage is a fixed sample of hostile strings, not generated; the sample is chosen from the
 * character classes `ids.ts` names.
 * Cites: item 9b35237c, AC-G22 (validated identifiers only), AC-G89 (no comma emitted).
 * Red runs: RED-8 and RED-9 in the adapter.spec.ts header.
 *
 * Light risk map:
 *   AC-G22 -> an unsafe character accepted by toRawId/toIdentifier/toSearchNeedle; a literal not escaped by cypherString.
 *   AC-G89 -> encodeWire output containing ','; decode(encode(x)) != x.
 */
import { describe, expect, it } from 'vitest';
import { cypherList, cypherString, decodeWire, encodeWire, toIdentifier, toRawId, toSearchNeedle } from './ids';
import { clipUtf8, colorKeyOf, importanceOf, kindStyle, toPropValue } from './model';

const HOSTILE = ['a,b', 'a|b', 'a&b', "a'b", 'a"b', 'a;b', 'a\\b', 'a%b', 'a%2Cb', 'tab\there', 'line\nbreak', 'ünï ⛔ メモ', '`EdgeRel | (string & {})`', ''];

describe('9b35237c AC-G89: encodeWire / decodeWire', () => {
  it.each(HOSTILE)('9b35237c AC-G89: %j round-trips and the wire form has no comma, pipe, quote, semicolon, backslash or control character', (raw) => {
    const wire = encodeWire(raw);
    expect(wire).not.toMatch(/[,|&'";\\\u0000-\u001f\u007f]/);
    expect(decodeWire(wire)).toBe(raw);
  });

  it('9b35237c AC-G89: encoding is deterministic and distinguishes a literal %2C from a comma', () => {
    expect(encodeWire('a,b')).toBe('a%2Cb');
    expect(encodeWire('a%2Cb')).toBe('a%252Cb');
    expect(encodeWire('a,b')).not.toBe(encodeWire('a%2Cb'));
  });
});

describe('9b35237c AC-G22: toRawId / toIdentifier / toSearchNeedle / cypherString', () => {
  it('9b35237c AC-G22: toRawId accepts canonical wire ids and returns the decoded raw id', () => {
    expect(toRawId('Function:src/a.ts:run')).toBe('Function:src/a.ts:run');
    expect(toRawId('Section:x%2Cy')).toBe('Section:x,y');
    expect(toRawId('Section:`EdgeRel` is é')).toBe('Section:`EdgeRel` is é');
  });

  it.each([
    ['empty', ''],
    ['not a string', 42],
    ['over the length bound', 'x'.repeat(1025)],
    ['a raw comma', 'a,b'],
    ['a raw quote', 'a"b'],
    ['a malformed escape', 'a%2'],
    ['a non-canonical escape (lower case)', 'a%2c'],
    ['an escape that encodes a safe character', 'a%41'],
    ['a decoded control character', 'a%01b'],
  ])('9b35237c AC-G22: toRawId rejects %s', (_why, value) => {
    expect(() => toRawId(value)).toThrowError(expect.objectContaining({ code: 'E_BAD_REQUEST' }));
  });

  it('9b35237c AC-G22: toIdentifier accepts bare identifiers (and the decoded form of an escaped one)', () => {
    expect(toIdentifier('CALLS', 'rel')).toBe('CALLS');
    expect(toIdentifier('_x9', 'kind')).toBe('_x9');
    expect(toIdentifier('A'.repeat(64), 'kind')).toHaveLength(64);
  });

  it.each(['', '1abc', 'a-b', 'a b', 'a%2Cb', 'a,b', 'A'.repeat(65), "a'b", 'a;b'])('9b35237c AC-G22: toIdentifier rejects %j', (value) => {
    expect(() => toIdentifier(value, 'rel')).toThrowError(expect.objectContaining({ code: 'E_BAD_REQUEST' }));
  });

  it('9b35237c AC-G22: toIdentifier rejects a non-string', () => {
    expect(() => toIdentifier(undefined, 'kind')).toThrowError(expect.objectContaining({ code: 'E_BAD_REQUEST' }));
  });

  it('9b35237c AC-G22: toSearchNeedle trims and lower-cases, and rejects short, long and out-of-class text', () => {
    expect(toSearchNeedle('  PathEscape ')).toBe('pathescape');
    expect(toSearchNeedle('Café メモ')).toBe('café メモ');
    for (const bad of ['a', 'x'.repeat(101), 'a"b', "a'b", 'a;b', 'a\\b', 'a|b', 'a&b', 'a,b', 'a`b', 'a\nb', '%41%41']) {
      expect(() => toSearchNeedle(bad), bad).toThrowError(expect.objectContaining({ code: 'E_BAD_REQUEST' }));
    }
    expect(() => toSearchNeedle(7)).toThrowError(expect.objectContaining({ code: 'E_BAD_REQUEST' }));
  });

  it('9b35237c AC-G22: cypherString escapes backslash, quote and line breaks so the literal cannot be closed early', () => {
    expect(cypherString('a"b\\c\nd\re\tf')).toBe('"a\\"b\\\\c\\nd\\re\\tf"');
    expect(cypherString('plain')).toBe('"plain"');
    expect(cypherList(['a', 'b"c'])).toBe('["a", "b\\"c"]');
    expect(cypherList([])).toBe('[]');
  });
});

describe('9b35237c AC-G89/AC-G24: model helpers', () => {
  it('9b35237c AC-G24: clipUtf8 never splits a multibyte character and reports the clip', () => {
    expect(clipUtf8('abc', 10)).toEqual({ text: 'abc', clipped: false });
    const r = clipUtf8('aé⛔メ', 5); // 1 + 2 + 3 = 6 bytes: the third character does not fit in 5
    expect(r).toEqual({ text: 'aé', clipped: true });
    expect(Buffer.byteLength(r.text, 'utf8')).toBeLessThanOrEqual(5);
    expect(clipUtf8('😀😀', 4)).toEqual({ text: '😀', clipped: true }); // a surrogate pair stays whole
    expect(clipUtf8('abc', 0)).toEqual({ text: '', clipped: true });
  });

  it('9b35237c AC-G24: toPropValue keeps JSON values and drops anything the wire cannot carry', () => {
    expect(toPropValue('s')).toBe('s');
    expect(toPropValue(3)).toBe(3);
    expect(toPropValue(true)).toBe(true);
    expect(toPropValue(null)).toBeNull();
    expect(toPropValue([1, 'a', [null]])).toEqual([1, 'a', [null]]);
    expect(toPropValue({ a: { b: [1] } })).toEqual({ a: { b: [1] } });
    expect(toPropValue(Number.NaN)).toBeUndefined();
    expect(toPropValue(Number.POSITIVE_INFINITY)).toBeUndefined();
    expect(toPropValue([1, Number.NaN])).toBeUndefined();
    expect(toPropValue({ a: Number.NaN })).toBeUndefined();
    expect(toPropValue(undefined)).toBeUndefined();
    expect(toPropValue(() => 1)).toBeUndefined();
  });

  it('9b35237c AC-G24: importanceOf is 0 at degree 0, monotonic, and saturates at 1', () => {
    expect(importanceOf(0)).toBe(0);
    expect(importanceOf(-5)).toBe(0);
    expect(importanceOf(10)).toBeGreaterThan(importanceOf(1));
    expect(importanceOf(999)).toBeLessThan(1 + 1e-9);
    expect(importanceOf(1_000_000)).toBe(1);
  });

  it('9b35237c AC-G24: colorKeyOf is stable and within the 12-slot palette; community kind gets a diamond sized by memberCount', () => {
    for (const n of ['Function', 'Class', 'File', 'Weird%2CKind', '']) {
      const k = colorKeyOf(n);
      expect(k).toBe(colorKeyOf(n));
      expect(k).toBeGreaterThanOrEqual(0);
      expect(k).toBeLessThan(12);
    }
    expect(kindStyle('community')).toMatchObject({ shape: 'diamond', sizeBy: 'memberCount' });
    expect(kindStyle('Function')).toMatchObject({ shape: 'circle', sizeBy: 'degree' });
  });
});
