/**
 * Failure mode guarded: the fake CLI that conformance and adapter specs run against drifts from the real gitnexus output
 * format, so those specs pass against a format the real tool never prints.
 * Tier: S (byte comparison against stdout recorded from gitnexus 1.6.5, ./recorded).
 * Gap statement: the fake reproduces the envelope, not Cypher semantics; the decision record's live run covers semantics.
 * Cites: item 9b35237c, AC-G25 (conformance against recorded-output fixtures).
 * Red runs: RED-4 in adapter.spec.ts header (renderRows header separator changed) fails the byte-identity cases.
 *
 * Light risk map:
 *   AC-G25 -> renderRows/renderCliJson differ from real output by one byte (separator, indent, trailing newline, null cell).
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { renderCliJson, renderRows } from './fake-gitnexus';

const recorded = (name: string): string => readFileSync(join(__dirname, 'recorded', name), 'utf8');
const cellsOf = (name: string): Array<Record<string, unknown>> => {
  const doc = JSON.parse(recorded(name)) as { markdown: string };
  return doc.markdown
    .split('\n')
    .slice(2)
    .map((line) => ({ r: JSON.parse(line.slice(2, -2)) as unknown }));
};

describe('9b35237c AC-G25: the fake reproduces recorded gitnexus 1.6.5 stdout byte for byte', () => {
  it.each(['rows-with-pipes.stdout', 'rows-unicode.stdout', 'rows-null-field.stdout'])('9b35237c AC-G25: renderRows reproduces %s', (name) => {
    expect(renderRows(cellsOf(name))).toBe(recorded(name));
  });

  it('9b35237c AC-G25: zero rows render as the bare "[]" line', () => {
    expect(renderRows([])).toBe(recorded('zero-rows.stdout'));
  });

  it('9b35237c AC-G25: a multi-column table renders with the plain-cell format', () => {
    expect(
      renderRows([
        { id: 'comm_0', label: 'Scripts' },
        { id: 'comm_1', label: 'Scripts' },
        { id: 'comm_10', label: 'Dispatch-optimizer' },
      ]),
    ).toBe(recorded('multi-column-plain.stdout'));
  });

  it('9b35237c AC-G25: error payloads render as the recorded pretty JSON', () => {
    expect(renderCliJson({ error: 'Binder exception: Cannot find property nonexistentprop for n.' })).toBe(recorded('binder-error.stdout'));
  });
});
