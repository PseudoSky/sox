/**
 * Failure mode guarded: gitnexus output is mis-parsed - a `|` inside a value splits a cell, a `null` cell becomes a value,
 * unicode is mangled, a zero-row result is mistaken for an error, a truncated or foreign document is silently read as
 * "no rows" - so windows come back wrong (or empty) without any error.
 * Tier: S (real stdout/stderr captured from gitnexus 1.6.5 in ./recorded, see DECISION-OD3-gitnexus-transport.md).
 * Gap statement: P/X - fixtures are one version's output; a gitnexus release that changes the envelope is caught only by the
 * fake-gitnexus.spec.ts byte-identity test against these same files and by the live run in the decision record.
 * Cites: item 9b35237c, AC-G24 (parser >= 8 unit cases: escaped pipes, empty cells, unicode, 0-row tables), AC-G25
 *        (recorded-output fixtures).
 * Red runs: RED-2/RED-3 in adapter.spec.ts header (parser seeded faults) fail the cases named there.
 *
 * Light risk map:
 *   AC-G24 -> pipe-in-value splits the row; null cell dropped/renamed; unicode corrupted; "[]" read as error; row_count
 *             mismatch (truncation) accepted; non-JSON/foreign stdout accepted; error payload not mapped to a code.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { mapProcessFailure, mapQueryError, num, optNum, optStr, parseCliOutput, str } from './parse';

const recorded = (name: string): string => readFileSync(join(__dirname, 'recorded', name), 'utf8');
const envelope = (markdown: string, rowCount: number): string => JSON.stringify({ markdown, row_count: rowCount });
const throwsCode = (fn: () => unknown, code: string): void => {
  expect(fn).toThrowError(expect.objectContaining({ code }));
};

describe('9b35237c AC-G24: parseCliOutput on recorded gitnexus 1.6.5 output', () => {
  it('9b35237c AC-G24: rows whose values contain unescaped pipes and backticks stay whole', () => {
    const rows = parseCliOutput(recorded('rows-with-pipes.stdout'));
    expect(rows).toHaveLength(2);
    const first = rows[0] as Record<string, unknown>;
    expect(String(first['id'])).toContain('`EdgeRel` widens via `EdgeRel | (string & {})`');
    expect(Object.keys(first)).toEqual(expect.arrayContaining(['id', 'k', 'nm']));
  });

  it('9b35237c AC-G24: unicode (arrows, emoji, CJK) round-trips unchanged', () => {
    const rows = parseCliOutput(recorded('rows-unicode.stdout'));
    expect(rows).toHaveLength(3);
    expect(String((rows[0] as Record<string, unknown>)['nm'])).toContain('⛔ AGENT CONSTRAINT —');
  });

  it('9b35237c AC-G24: a null field is preserved as null, not dropped, not "null"', () => {
    const rows = parseCliOutput(recorded('rows-null-field.stdout'));
    expect(rows).toHaveLength(2);
    expect(rows[0]).toEqual({ id: 'comm_0', d: null, sc: 4, co: 1 });
    expect('d' in (rows[0] as object)).toBe(true);
  });

  it('9b35237c AC-G24: backslash-escaped pipes, backslashes and embedded newlines inside a value round-trip (the JSON cell carries them)', () => {
    const cell = JSON.stringify({ nm: 'a\\|b \\\\ c\nd | e', id: 'x' });
    const rows = parseCliOutput(envelope(`| r |\n| --- |\n| ${cell} |`, 1));
    expect(rows).toEqual([{ nm: 'a\\|b \\\\ c\nd | e', id: 'x' }]);
  });

  it('9b35237c AC-G24: a 0-row result (`[]`) is an empty array, not an error', () => {
    expect(parseCliOutput(recorded('zero-rows.stdout'))).toEqual([]);
  });

  it('9b35237c AC-G24: a binder error payload maps to E_INTERNAL (the adapter built a bad query)', () => {
    throwsCode(() => parseCliOutput(recorded('binder-error.stdout')), 'E_INTERNAL');
  });

  it('9b35237c AC-G24: a parser error payload maps to E_INTERNAL and keeps the dialect message', () => {
    expect(() => parseCliOutput(recorded('parser-error.stdout'))).toThrowError(/Parser exception: extraneous input 'THIS'/);
  });

  it('9b35237c AC-G24: a multi-column plain table (not the adapter\'s one-column shape) is refused, never half-read', () => {
    throwsCode(() => parseCliOutput(recorded('multi-column-plain.stdout')), 'E_INTERNAL');
  });
});

describe('9b35237c AC-G24: parseCliOutput on malformed documents', () => {
  it.each([
    ['empty stdout', ''],
    ['whitespace only', '  \n'],
    ['plain text', 'hello'],
    ['a truncated document (pipe cut at 64 KiB)', recorded('rows-with-pipes.stdout').slice(0, 300)],
    ['a JSON scalar', '42'],
    ['a non-empty raw array', '[{"r":1}]'],
    ['an object without a table', '{"foo":1}'],
    ['a one-column table under a foreign header whose cells happen to be JSON objects', envelope('| x |\n| --- |\n| {"a":1} |', 1)],
    ['a one-column table with a foreign separator', envelope('| r |\n| :-- |\n| {"a":1} |', 1)],
    ['a header that is not the one-column shape', envelope('| a | b |\n| --- | --- |\n| 1 | 2 |', 1)],
    ['a row_count that disagrees with the data lines', envelope('| r |\n| --- |\n| {"a":1} |', 2)],
    ['a data line that is not a table row', envelope('| r |\n| --- |\nnope', 1)],
    ['a data cell that is not JSON', envelope('| r |\n| --- |\n| {oops |', 1)],
    ['a data cell that is not an object', envelope('| r |\n| --- |\n| [1,2] |', 1)],
  ])('9b35237c AC-G24: %s is E_INTERNAL, never an empty result', (_why, stdout) => {
    throwsCode(() => parseCliOutput(stdout), 'E_INTERNAL');
  });

  it('9b35237c AC-G24: tolerates a BOM and log lines ahead of the document', () => {
    const doc = recorded('rows-null-field.stdout');
    expect(parseCliOutput(`﻿${doc}`)).toHaveLength(2);
    expect(parseCliOutput(`opening index\n${doc}`)).toHaveLength(2);
  });

  it('9b35237c AC-G24: a multibyte character split across two reads decodes once the bytes are joined', () => {
    // The runner reads the whole file as one UTF-8 string, so a split can never reach the parser; this pins that the
    // joined buffer (what a pipe reader would hold) parses to the same row as the single read.
    const bytes = Buffer.from(envelope('| r |\n| --- |\n| {"nm":"メモ ⛔"} |', 1), 'utf8');
    const cut = bytes.indexOf(0xe2) + 1; // inside the 3-byte ⛔
    const joined = Buffer.concat([bytes.subarray(0, cut), bytes.subarray(cut)]).toString('utf8');
    expect(parseCliOutput(joined)).toEqual([{ nm: 'メモ ⛔' }]);
    expect(Buffer.from(bytes.subarray(0, cut)).toString('utf8')).toContain('�'); // the hazard a per-chunk decode has
  });
});

describe('9b35237c AC-G24: error and failure mapping', () => {
  it.each([
    ['database is locked by another process', 'E_SOURCE_BUSY'],
    ['Lock file in use', 'E_SOURCE_BUSY'],
    ['index not ready', 'E_SOURCE_UNAVAILABLE'],
    ['corrupted WAL', 'E_SOURCE_UNAVAILABLE'],
    ['Binder exception: Cannot find property', 'E_INTERNAL'],
  ])('9b35237c AC-G24: query error %j -> %s', (message, code) => {
    expect(mapQueryError(message).code).toBe(code);
  });

  it('9b35237c AC-G24: an unknown repository (recorded stderr, exit 1) is E_SOURCE_UNAVAILABLE naming the repository', () => {
    const e = mapProcessFailure(1, null, recorded('unknown-repo.stderr'));
    expect(e.code).toBe('E_SOURCE_UNAVAILABLE');
    expect(e.message).toContain('does not know this repository');
    expect(e.message).toContain('nosuchrepo');
  });

  it('9b35237c AC-G24: any other non-zero exit and a signal death are E_SOURCE_UNAVAILABLE with the cause', () => {
    expect(mapProcessFailure(2, null, 'Error: boom\n at x').message).toContain('exit code 2');
    expect(mapProcessFailure(2, null, 'Error: boom\n at x').message).toContain('boom');
    expect(mapProcessFailure(null, 'SIGSEGV', '').message).toContain('signal SIGSEGV');
  });

  it('9b35237c AC-G24: typed accessors fail loudly on a missing or mistyped column', () => {
    const row = { a: 'x', n: 3, z: null };
    expect(str(row, 'a')).toBe('x');
    expect(num(row, 'n')).toBe(3);
    expect(optStr(row, 'z')).toBeUndefined();
    expect(optNum(row, 'missing')).toBeUndefined();
    throwsCode(() => str(row, 'n'), 'E_INTERNAL');
    throwsCode(() => num(row, 'a'), 'E_INTERNAL');
    throwsCode(() => str(row, 'missing'), 'E_INTERNAL');
  });
});
