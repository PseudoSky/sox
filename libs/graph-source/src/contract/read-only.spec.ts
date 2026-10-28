/**
 * Failure mode guarded: the GraphSource contract silently gains a write-shaped member, or a method that
 * takes a client-controlled free-form query string, turning a read-only explorer into an injection or
 * mutation surface.
 * Tier: S (static source scan + compile-time assertions; no process, no store).
 * Gap statement: P/H/X - none; a type is the property under test, so nothing below tier S can observe it.
 * Cites: item 404cb35a, AC-G6 (type-level half is enforced by `nx typecheck graph-source`, which compiles this
 * file; the runtime half scans the contract source so a new member cannot hide behind a stale list).
 * Red runs (assertion-level, seeded faults reverted after each run; unbroken tree exit 0):
 *   (1) `cypher?: string` added to NeighbourhoodQuery in graph-source.ts: `npx nx test graph-source` exit 1,
 *       "Tests  2 failed | 72 passed (74)":
 *         "string-typed fields ... are exactly the known set - AssertionError: expected Set{ 'id: string', ...(6) } to deeply equal Set{ 'id: string', ...(5) }"
 *         "no field is named like a query language ... - AssertionError: expected [ 'cypher' ] to deeply equal []"
 *   (2) the generic-method group removed from `topLevelMembers`: exit 1, "Tests  1 failed | 73 passed (74)":
 *         "the scanner reads generic methods (name<T>(...)) ... - AssertionError: expected [] to deeply equal [ 'writeNode', 'putAll' ]"
 *   (3) a member added to the `GraphSource` interface fails the build gate itself (cases.ts exhaustiveness guard,
 *       TS2322) before any runtime scan runs.
 *   (4) type level: `FreeForm` reverted to `string extends V`: `npx nx typecheck graph-source` nonzero with
 *       "TS2578 Unused '@ts-expect-error'" (CatchesBrandedCypher) and two "TS2344 Type 'false' does not satisfy the constraint 'true'".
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
/**
 * `true` when a string-typed member of V is free-form: bare `string` AND any branded/opaque string (`string & {...}`),
 * which `string extends V` alone would miss. A literal union such as 'in' | 'out' is enum-like, not free-form: the
 * record keyed by a literal has a required key (so `{}` does not extend it), whereas one keyed by `string` or by a
 * branded string is an index signature.
 */
type FreeForm<V> = V extends string ? ({} extends Record<V, 1> ? true : never) : never;
/** Free-form string fields of one parameter: a free-form string param is 'positional'; an object param contributes its free-form string fields. */
type StringFields<P> = P extends AbortSignal
  ? never
  : P extends string
    ? ([FreeForm<P>] extends [never] ? never : 'positional')
    : P extends readonly unknown[]
      ? never
      : P extends object
        ? { [K in keyof P]-?: [FreeForm<NonNullable<P[K]>>] extends [never] ? never : K }[keyof P] & string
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

/** A branded query string: `string extends Cypher` is false, so a bare-`string` check alone would let it through. */
type Cypher = string & { readonly __brand: 'cypher' };
interface WithBrandedCypher {
  search(q: { text: string; cypher: Cypher; signal: AbortSignal }): Promise<void>;
}
// @ts-expect-error a branded free-form string field must also break the exact-table comparison
export type CatchesBrandedCypher = Expect<Equal<StringFieldTable<WithBrandedCypher>, { search: 'text' }>>;
export type BrandedFieldIsFreeForm = Expect<Equal<StringFields<{ cypher: Cypher; limit: number }>, 'cypher'>>;
export type BrandedPositionalIsFreeForm = Expect<Equal<StringFields<Cypher>, 'positional'>>;
export type LiteralUnionIsNotFreeForm = Expect<Equal<StringFields<{ direction: 'in' | 'out' }>, never>>;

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
    // `name(`, `name<T, U extends X<Y>>(`, `name:` and `name?:`; the generic list may nest angle brackets.
    const m = /^\s*(?:readonly\s+)?([A-Za-z_]\w*)\s*(?:<[^()]*>)?\s*[(:?]/.exec(line);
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

/** Names declared as `export type X = string;` in wire.ts: aliases that are still a free-form string on the wire. */
function stringAliases(wireSource: string): string[] {
  return [...wireSource.matchAll(/^export type (\w+)\s*=\s*string\s*;/gm)].map((m) => m[1] as string);
}

/** `name: Type` for every field/param typed bare `string` or as a string alias (arrays and unions are not matched). */
function stringTypedFields(text: string, aliases: readonly string[]): string[] {
  const type = ['string', ...aliases].join('|');
  return [...text.matchAll(new RegExp(`\\b(\\w+)\\??:\\s*(${type})\\b(?!\\s*[\\[|&])`, 'g'))].map((m) => `${m[1]}: ${m[2]}`);
}

/** Fields named like a query language whose type is not an object literal / NeighbourhoodQuery (those `q` params are structured). */
function queryShapedFields(text: string): string[] {
  const named = /\b(q|query|cypher|sql|gql|sparql|expr|expression|where|filter|statement|stmt|command|cmd|script)\??:(?!\s*(?:\{|NeighbourhoodQuery\b))/gi;
  return [...text.matchAll(named)].map((m) => m[1] as string);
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

  it('404cb35a AC-G6: string-typed fields (bare string or a wire alias of string) are exactly the known set', () => {
    const aliases = stringAliases(readFileSync(join(__dirname, 'wire.ts'), 'utf8'));
    expect(aliases).toEqual(expect.arrayContaining(['NodeId', 'Cursor']));
    const all = body + interfaceBody('NeighbourhoodQuery');
    expect(new Set(stringTypedFields(all, aliases))).toEqual(
      new Set(['id: string', 'flavor: string', 'text: string', 'kind: string', 'cursor: Cursor', 'id: NodeId']),
    );
  });

  it('404cb35a AC-G6: no field is named like a query language and typed as anything but an object (cypher/sql/query/q/...)', () => {
    expect(queryShapedFields(body + interfaceBody('NeighbourhoodQuery'))).toEqual([]);
  });

  it('404cb35a AC-G6: the string scans detect a seeded `cypher: Cypher` / `query: string` / `q: Query` / alias-typed field (teeth)', () => {
    const aliases = stringAliases(readFileSync(join(__dirname, 'wire.ts'), 'utf8'));
    expect(queryShapedFields('search(q: { cypher: Cypher; signal: AbortSignal }): X; run(query: string): X; go(q: Query): X;')).toEqual(['cypher', 'query', 'q']);
    expect(queryShapedFields('node(id: NodeId, q: { limit: number }): X; neighbourhood(id: NodeId, q: NeighbourhoodQuery): X;')).toEqual([]);
    expect(stringTypedFields('lookup(ref: SourceId, expr: IsoTime): X;', aliases)).toEqual(['ref: SourceId', 'expr: IsoTime']);
    expect(stringTypedFields('lookup(ids: readonly NodeId[], tags: string[]): X;', aliases)).toEqual([]);
  });

  it('404cb35a AC-G6: the scanner detects a seeded write member (teeth)', () => {
    const seeded = `${body.slice(0, -1)}  writeNode(): Promise<void>;\n}`;
    const found = topLevelMembers(seeded).filter((m) => /^(write|put|delete|update|create|invalidate|set)/i.test(m));
    expect(found).toEqual(['writeNode']);
  });

  it('404cb35a AC-G6: the scanner reads generic methods (name<T>(...)) and detects a seeded generic write member (teeth)', () => {
    const seeded = `${body.slice(0, -1)}  writeNode<T extends Array<string>>(x: T): Promise<void>;\n  putAll<K, V>(m: Map<K, V>): void;\n}`;
    const found = topLevelMembers(seeded).filter((m) => /^(write|put|delete|update|create|invalidate|set)/i.test(m));
    expect(found).toEqual(['writeNode', 'putAll']);
    expect(topLevelMembers('{\n  read<T>(id: string): T;\n}')).toEqual(['read']);
  });
});
