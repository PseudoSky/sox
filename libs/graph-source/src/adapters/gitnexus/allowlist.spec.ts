/**
 * Failure mode guarded: a write, schema or session clause reaches `gitnexus cypher` (index corruption), or the guard
 * over-blocks the data the adapter legitimately sends (an id such as `Function:src/createUser.ts:drop`).
 * Tier: S (pure function, no I/O).
 * Gap statement: lexical check only - it does not parse Cypher, so a dialect-specific write spelling outside the forbidden
 * list would pass; the list is deliberately wider than the nine named in the item and the runner re-applies it to every
 * query actually spawned (adapter.spec.ts proves the spawn is skipped on a rejection).
 * Cites: item 9b35237c, AC-G23 (read-only allowlist rejects CREATE|MERGE|DELETE|SET|DROP|COPY|CALL|LOAD|ALTER, >= 8 cases).
 * Red runs: RED-1 in the adapter.spec.ts header (assertReadOnlyCypher returns early) fails 32 tests, including every rejection case here.
 *
 * Light risk map:
 *   AC-G23 -> each forbidden keyword accepted (nine named + extras); keyword hidden by case, newline or a leading clause;
 *             separators/comments/backticks/open quotes that smuggle a second statement; keywords inside a literal rejected
 *             (over-block) which would break real ids.
 */
import { describe, expect, it } from 'vitest';
import { assertReadOnlyCypher } from './allowlist';
import { Q } from './queries';

const rejected = (q: string): void => {
  expect(() => assertReadOnlyCypher(q)).toThrowError(expect.objectContaining({ code: 'E_BAD_REQUEST' }));
};

describe('9b35237c AC-G23: assertReadOnlyCypher', () => {
  it.each([
    ['CREATE', 'MATCH (n) CREATE (m:Foo {id: "x"}) RETURN m'],
    ['MERGE', 'MATCH (n) MERGE (m:Foo {id: "x"}) RETURN m'],
    ['DELETE', 'MATCH (n) DELETE n'],
    ['SET', 'MATCH (n) SET n.name = "x" RETURN n'],
    ['DROP', 'MATCH (n) DROP TABLE Function'],
    ['COPY', 'MATCH (n) COPY Function FROM "x.csv"'],
    ['CALL', 'MATCH (n) CALL db.schema() RETURN n'],
    ['LOAD', 'MATCH (n) LOAD FROM "x.csv" RETURN n'],
    ['ALTER', 'MATCH (n) ALTER TABLE Function DROP x'],
    ['DETACH', 'MATCH (n) DETACH DELETE n'],
    ['INSTALL', 'RETURN 1 INSTALL httpfs'],
  ])('9b35237c AC-G23: rejects %s', (_kw, q) => rejected(q));

  it('9b35237c AC-G23: rejects case variants and keywords on a later line', () => {
    rejected('MATCH (n)\nWHERE n.id = "a"\ndelete n');
    rejected('match (n) Set n.x = 1');
    rejected('MATCH (n)\t\tMeRgE (m:Foo)');
  });

  it.each([
    ['a second statement', 'MATCH (n) RETURN n; MATCH (m) RETURN m'],
    ['a line comment', 'MATCH (n) RETURN n // CREATE'],
    ['a block comment', 'MATCH (n) /* x */ RETURN n'],
    ['a backtick identifier', 'MATCH (n:`Foo`) RETURN n'],
    ['an unterminated literal', 'MATCH (n) WHERE n.id = "abc RETURN n'],
    ['a literal that swallows the rest then hides a write', "MATCH (n) WHERE n.id = 'a' DELETE n"],
    ['an empty query', '   '],
    ['a leading write clause', 'CREATE (n:Foo)'],
    ['a leading unknown clause', 'FOO (n) RETURN n'],
  ])('9b35237c AC-G23: rejects %s', (_why, q) => rejected(q));

  it('9b35237c AC-G23: the injection payload the id validator also refuses is rejected here too', () => {
    rejected(`MATCH (n) WHERE n.id = "x"; MATCH (m) DELETE m`);
  });

  it('9b35237c AC-G23: a forbidden word inside a string literal is data, not a clause', () => {
    expect(() => assertReadOnlyCypher('MATCH (n) WHERE n.id = "Function:src/createUser.ts:drop" RETURN n')).not.toThrow();
    expect(() => assertReadOnlyCypher(`MATCH (n) WHERE n.name = 'DELETE; /* x */ // y' RETURN n`)).not.toThrow();
    expect(() => assertReadOnlyCypher('MATCH (n) WHERE n.id = "a\\"b DELETE" RETURN n')).not.toThrow();
  });

  it('9b35237c AC-G23: every query builder the adapter owns passes the allowlist', () => {
    const ids = ['a', 'b'];
    const queries = [
      Q.kindCounts(),
      Q.relCounts(),
      Q.nodes(ids),
      Q.kindOf('a'),
      Q.nodeBag('a'),
      Q.outDegree(ids),
      Q.inDegree(ids),
      Q.incidentEdges(ids, 'both', ['CALLS'], 10),
      Q.edgesBetween(ids, ids, ['CALLS'], 10),
      Q.induced(ids, 10),
      Q.communities(),
      Q.communityEdges(ids),
      Q.memberIds('c'),
      Q.communityOf(ids),
      Q.communityOne('c'),
      Q.list('Function', 'a', 10),
      Q.search('abc', ['Function'], [2, 'a'], 10),
      Q.topByDegree(['Function'], [3, 'a'], 10),
    ];
    for (const q of queries) expect(() => assertReadOnlyCypher(q), q).not.toThrow();
  });
});
