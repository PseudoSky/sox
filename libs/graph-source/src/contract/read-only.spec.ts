/**
 * Failure mode guarded: the GraphSource contract silently gains a write-shaped member, or a method that
 * takes a client-controlled free-form query string, turning a read-only explorer into an injection or
 * mutation surface.
 * Tier: S (static source scan + compile-time assertions; no process, no store).
 * Gap statement: P/H/X - none; a type is the property under test, so nothing below tier S can observe it.
 * Cites: item 404cb35a, AC-G6 (type-level half is enforced by `nx typecheck graph-source`, which compiles this
 * file; the runtime half scans the contract source so a new member cannot hide behind a stale list).
 * Red run (before implementation): see header of errors.spec.ts - module './graph-source' did not exist.
 *
 * Light risk map:
 *   AC-G6 -> a `write|put|delete|update|create|invalidate|set*` member appears / a `string` query field appears.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { GraphSource, NeighbourhoodQuery } from './graph-source';

// ---------- type-level half ----------
type Forbidden = `write${string}` | `put${string}` | `delete${string}` | `update${string}` | `create${string}` | `invalidate${string}` | `set${string}`;
/** true when no member name (case-insensitively) starts with a mutating verb. */
type NoMutatingMembers<T> = Extract<Lowercase<keyof T & string>, Forbidden> extends never ? true : false;

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
type Expect<T extends true> = T;

type AnyMethod = (...args: never[]) => unknown;
type MethodNames<T> = { [K in keyof T]: T[K] extends AnyMethod ? K : never }[keyof T];
/** Free-form string fields of one parameter (a literal union like 'in'|'out' is enum-like, not free-form): a bare `string` param is 'positional'; an object param contributes its `string` fields. */
type StringFields<P> = P extends AbortSignal
  ? never
  : P extends string
    ? (string extends P ? 'positional' : never)
    : P extends readonly unknown[]
      ? never
      : P extends object
        ? { [K in keyof P]-?: string extends NonNullable<P[K]> ? K : never }[keyof P] & string
        : never;
type StringFieldsOfMethod<T, M extends MethodNames<T>> = T[M] extends (...args: infer A) => unknown ? StringFields<A[number]> : never;
type StringFieldTable<T> = { [M in MethodNames<T>]: StringFieldsOfMethod<T, M> };

/** The only string-typed inputs the contract may have. `text` is the single free-form string (search only). */
interface ExpectedStringFields {
  info: never;
  schema: never;
  overview: 'cursor';
  node: 'positional';
  neighbourhood: 'positional' | 'cursor';
  communityMembers: 'positional' | 'cursor';
  edgesBetween: never;
  listNodes: 'kind' | 'cursor';
  search: 'text' | 'cursor';
  watermark: never;
  close: never;
}

export type GraphSourceIsReadOnly = Expect<NoMutatingMembers<GraphSource>>;
export type GraphSourceStringFieldsAreExact = Expect<Equal<StringFieldTable<GraphSource>, ExpectedStringFields>>;
export type NeighbourhoodQueryHasNoFreeText = Expect<Equal<StringFields<NeighbourhoodQuery>, 'cursor'>>;

// negative controls: the assertions above must be capable of failing
interface WithWrite extends GraphSource {
  writeNode(): Promise<void>;
}
interface WithCypher {
  search(q: { text: string; cypher: string; signal: AbortSignal }): Promise<void>;
}
// @ts-expect-error a write-shaped member must break NoMutatingMembers
export type CatchesWrite = Expect<NoMutatingMembers<WithWrite>>;
// @ts-expect-error an extra free-form string field must break the exact-table comparison
export type CatchesCypher = Expect<Equal<StringFieldTable<WithCypher>, { search: 'text' }>>;

// ---------- runtime half ----------
const contractSource = readFileSync(join(__dirname, 'graph-source.ts'), 'utf8');

function interfaceBody(name: string): string {
  const start = contractSource.indexOf(`export interface ${name}`);
  if (start < 0) throw new Error(`interface ${name} not found in graph-source.ts`);
  let depth = 0;
  let i = contractSource.indexOf('{', start);
  const begin = i;
  for (; i < contractSource.length; i += 1) {
    const ch = contractSource[i];
    if (ch === '{') depth += 1;
    if (ch === '}') {
      depth -= 1;
      if (depth === 0) return contractSource.slice(begin, i + 1);
    }
  }
  throw new Error(`unterminated interface ${name}`);
}

/** Names declared directly on the interface (depth 1): `name(` methods and `name:` properties. */
function topLevelMembers(body: string): string[] {
  const names: string[] = [];
  let depth = 0;
  let line = '';
  const flush = (): void => {
    const m = /^\s*(?:readonly\s+)?([A-Za-z_]\w*)\s*[(:?]/.exec(line);
    if (m && m[1] !== undefined) names.push(m[1]);
    line = '';
  };
  for (const ch of body) {
    if (ch === '{' || ch === '(') depth += 1;
    if (ch === '}' || ch === ')') depth -= 1;
    if (ch === '\n' && depth === 1) flush();
    else if (depth >= 1 || ch === '\n') line += ch;
  }
  return names;
}

describe('404cb35a AC-G6: GraphSource is read-only by construction', () => {
  const body = interfaceBody('GraphSource');
  const members = topLevelMembers(body);

  it('404cb35a AC-G6: the scan finds the full expected member set (guards the scanner itself)', () => {
    expect(members.sort()).toEqual(
      ['close', 'communityMembers', 'edgesBetween', 'flavor', 'id', 'info', 'listNodes', 'neighbourhood', 'node', 'overview', 'schema', 'search', 'watermark'].sort(),
    );
  });

  it('404cb35a AC-G6: no member name starts with write|put|delete|update|create|invalidate|set', () => {
    const offenders = members.filter((m) => /^(write|put|delete|update|create|invalidate|set)/i.test(m));
    expect(offenders).toEqual([]);
  });

  it('404cb35a AC-G6: bare `string` typed fields are limited to text, kind and the id/flavor properties', () => {
    const all = body + interfaceBody('NeighbourhoodQuery');
    const bare = [...all.matchAll(/\b(\w+)\??:\s*string\b(?!\s*\[)/g)].map((m) => m[1]);
    expect(new Set(bare)).toEqual(new Set(['id', 'flavor', 'text', 'kind']));
  });

  it('404cb35a AC-G6: the scanner detects a seeded write member (teeth)', () => {
    const seeded = `${body.slice(0, -1)}  writeNode(): Promise<void>;\n}`;
    const found = topLevelMembers(seeded).filter((m) => /^(write|put|delete|update|create|invalidate|set)/i.test(m));
    expect(found).toEqual(['writeNode']);
  });
});
