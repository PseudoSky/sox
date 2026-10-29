/**
 * Result parsing for `gitnexus cypher` (AC-G24; transport decision: DECISION-OD3-gitnexus-transport.md).
 *
 * What the CLI actually prints (gitnexus 1.6.5, recorded under ./recorded):
 *   rows        {"markdown": "| r |\n| --- |\n| <cell> |\n...", "row_count": N}   (pretty-printed JSON on stdout, exit 0)
 *   zero rows   []
 *   query error {"error": "Binder exception: ..."}                                (exit 0)
 *   unknown repo  nothing on stdout, a stack trace on stderr                      (exit 1)
 * The markdown formatter does NOT escape `|` and prints a null as an empty cell, so a multi-column table cannot be split
 * reliably. Every query therefore returns exactly ONE column holding a map literal (`RETURN {id: .., k: ..} AS r`): the
 * formatter JSON-stringifies maps, and JSON never contains a raw newline, so each data line is `| <json> |` and the
 * cell is recovered by stripping two characters at each end, whatever it contains (pipes, unicode, nulls).
 */
import { createGraphSourceError } from '../../contract/errors';
import type { GraphSourceError } from '../../contract/errors';

export type Row = Record<string, unknown>;

/** Whole words only: 'block', 'clock' and 'unlock' are not a held lock. */
const BUSY = /\b(?:lock|locked|locking|busy)\b|\bin use\b|\banother process\b/i;

/** Maps the text of a `{"error": ...}` payload onto the closed ErrorCode set. */
export function mapQueryError(message: string): GraphSourceError {
  const text = message.length > 400 ? `${message.slice(0, 400)}...` : message;
  if (BUSY.test(message)) {
    return createGraphSourceError('E_SOURCE_BUSY', `gitnexus index is busy: ${text}`, { hint: 'Retry shortly; an analyze run may hold the index.' });
  }
  if (/not ready|corrupt|\bwal\b|checkpoint/i.test(message)) {
    return createGraphSourceError('E_SOURCE_UNAVAILABLE', `gitnexus index is unavailable: ${text}`, { hint: 'Re-index with `gitnexus analyze`.' });
  }
  // Binder / parser / runtime exceptions mean the adapter built a query the dialect rejects: a defect, not a caller error.
  return createGraphSourceError('E_INTERNAL', `gitnexus rejected the query: ${text}`);
}

/** Maps a non-zero exit (stderr text) onto an ErrorCode. */
export function mapProcessFailure(code: number | null, signal: string | null, stderr: string): GraphSourceError {
  const firstLines = stderr
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => /^(Error|TypeError|RangeError):/.test(l));
  const detail = (firstLines[0] ?? stderr.trim().split('\n')[0] ?? '').slice(0, 300);
  if (/Repository ".*" not found/.test(stderr)) {
    return createGraphSourceError('E_SOURCE_UNAVAILABLE', `gitnexus does not know this repository: ${detail}`, {
      hint: 'Check `gitnexus list` and the source `repo` name; run `gitnexus analyze` in the repository.',
    });
  }
  const how = signal === null ? `exit code ${String(code)}` : `signal ${signal}`;
  return createGraphSourceError('E_SOURCE_UNAVAILABLE', `gitnexus cypher failed (${how})${detail === '' ? '' : `: ${detail}`}`, {
    hint: 'Run the same `gitnexus cypher -r <repo> "RETURN 1"` by hand to see the failure.',
  });
}

/** A JSON object (not null, not an array): the only shape a row cell may have. */
export function isRow(value: unknown): value is Row {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function malformed(why: string, cause?: unknown): never {
  throw createGraphSourceError('E_INTERNAL', `unparseable gitnexus output: ${why}`, cause === undefined ? {} : { cause });
}

function parseEnvelope(stdout: string): unknown {
  const text = stdout.replace(/^﻿/, '').trim();
  if (text === '') return malformed('empty stdout');
  try {
    return JSON.parse(text);
  } catch (firstError) {
    // Tolerate log lines ahead of the JSON document (the CLI prints the document starting at column 0).
    const start = text.search(/^[[{]/m);
    if (start > 0) {
      try {
        return JSON.parse(text.slice(start));
      } catch (secondError) {
        // Both attempts failed: the later error is the cause, the first is named in the message, neither is dropped.
        const first = firstError instanceof Error ? firstError.message : String(firstError);
        return malformed(`stdout is not JSON (whole document: ${first})`, secondError);
      }
    }
    return malformed('stdout is not JSON', firstError);
  }
}

/**
 * Parse stdout of one `gitnexus cypher` call into rows. Throws `GraphSourceError`: a `{"error"}` payload through
 * `mapQueryError`, anything unrecognisable as `E_INTERNAL` (never a silently empty result).
 */
export function parseCliOutput(stdout: string): Row[] {
  const doc = parseEnvelope(stdout);
  if (Array.isArray(doc)) {
    if (doc.length === 0) return [];
    return malformed('expected a markdown table or an empty array, got a non-empty raw array');
  }
  if (typeof doc !== 'object' || doc === null) return malformed('expected a JSON object');
  const env = doc as { markdown?: unknown; row_count?: unknown; error?: unknown };
  if (typeof env.error === 'string') {
    const mapped = mapQueryError(env.error);
    throw createGraphSourceError(mapped.code, mapped.message, mapped.hint === undefined ? {} : { hint: mapped.hint });
  }
  if (typeof env.markdown !== 'string' || typeof env.row_count !== 'number') return malformed('missing markdown/row_count');
  const lines = env.markdown.split('\n');
  const header = lines[0];
  if (header !== '| r |' || lines[1] !== '| --- |') return malformed(`unexpected table header ${JSON.stringify(header ?? '')}`);
  const dataLines = lines.slice(2);
  if (dataLines.length !== env.row_count) return malformed(`row_count ${env.row_count} but ${dataLines.length} data lines`);
  return dataLines.map((line, i): Row => {
    if (!line.startsWith('| ') || !line.endsWith(' |') || line.length < 4) return malformed(`row ${i} is not a table row`);
    let cell: unknown;
    try {
      cell = JSON.parse(line.slice(2, -2));
    } catch (cause) {
      return malformed(`row ${i} is not JSON`, cause);
    }
    if (!isRow(cell)) return malformed(`row ${i} is not an object`);
    return cell;
  });
}

// ---------- typed row accessors (a missing or mistyped column is a defect in a query, never a silent default) ----------
export function str(row: Row, key: string): string {
  const v = row[key];
  if (typeof v !== 'string') return malformed(`column '${key}' is not a string`);
  return v;
}
export function optStr(row: Row, key: string): string | undefined {
  const v = row[key];
  return typeof v === 'string' && v !== '' ? v : undefined;
}
export function num(row: Row, key: string): number {
  const v = row[key];
  if (typeof v !== 'number' || !Number.isFinite(v)) return malformed(`column '${key}' is not a number`);
  return v;
}
export function optNum(row: Row, key: string): number | undefined {
  const v = row[key];
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}
