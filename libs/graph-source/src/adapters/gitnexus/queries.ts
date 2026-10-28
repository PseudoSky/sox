/**
 * Query builders: the ONLY place Cypher text is assembled (AC-G22).
 *
 * Rules every builder follows:
 *  - callers pass RAW ids/identifiers that already went through `toRawId`/`toIdentifier`/`toSearchNeedle`; text reaches a
 *    query only through `cypherString`/`cypherList` (escaped literals) or as a validated bare identifier;
 *  - every query returns ONE column named `r` holding a map literal, which `parseCliOutput` recovers exactly;
 *  - lists are batched with `IN [...]`, never one query per node, because one `gitnexus cypher` call costs ~0.7 s;
 *  - the edge set E is defined once (`EDGE_OK`): no MEMBER_OF, no Community endpoint, no self-loop; parallel rows are
 *    collapsed with DISTINCT/`count(DISTINCT ...)` on (source, type, target);
 *  - aggregates are computed in a `WITH` and only then wrapped in the map literal (the dialect cannot aggregate inside one).
 */
import { cypherList, cypherString } from './ids';

/** Label of the community table and the relationship type that carries membership. */
export const COMMUNITY_TABLE = 'Community';
export const MEMBERSHIP_REL = 'MEMBER_OF';

const MEMBER_OF_EDGE = `[:CodeRelation {type: "${MEMBERSHIP_REL}"}]`;
const notCommunity = (v: string): string => `label(${v}) <> "${COMMUNITY_TABLE}"`;
/** Membership of the edge set E for a (s)-[r]->(d) pattern. */
const edgeOk = (s: string, r: string, d: string): string =>
  `${r}.type <> "${MEMBERSHIP_REL}" AND ${s}.id <> ${d}.id AND ${notCommunity(s)} AND ${notCommunity(d)}`;
const tripleKey = (s: string, r: string, d: string): string => `concat(concat(concat(concat(${s}.id, "~"), ${r}.type), "~"), ${d}.id)`;
const relFilter = (r: string, rels: readonly string[] | undefined): string => (rels === undefined ? '' : ` AND ${r}.type IN ${cypherList(rels)}`);
const kindFilter = (v: string, kinds: readonly string[] | undefined): string => (kinds === undefined ? '' : ` AND label(${v}) IN ${cypherList(kinds)}`);

const nodeFields = (n: string): string => `id: ${n}.id, k: label(${n}), nm: ${n}.name, fp: ${n}.filePath, sl: ${n}.startLine`;

export const Q = {
  kindCounts: (): string => `MATCH (n) WHERE ${notCommunity('n')} WITH label(n) AS k, count(n) AS c RETURN {k: k, c: c} AS r ORDER BY k`,

  relCounts: (): string =>
    `MATCH (s)-[r:CodeRelation]->(d) WHERE ${edgeOk('s', 'r', 'd')} WITH r.type AS t, count(DISTINCT ${tripleKey('s', 'r', 'd')}) AS c RETURN {t: t, c: c} AS r ORDER BY t`,

  /** Nodes by raw id with their lowest community id; Community rows are excluded (they are meta-nodes). */
  nodes: (ids: readonly string[]): string =>
    `MATCH (n) WHERE n.id IN ${cypherList(ids)} AND ${notCommunity('n')} OPTIONAL MATCH (n)-${MEMBER_OF_EDGE}->(c:${COMMUNITY_TABLE}) WITH n, min(c.id) AS cid RETURN {${nodeFields('n')}, cid: cid} AS r ORDER BY n.id`,

  /** Any node by raw id, kind only (existence + community check). */
  kindOf: (id: string): string => `MATCH (n) WHERE n.id = ${cypherString(id)} RETURN {id: n.id, k: label(n)} AS r`,

  /** Kind, lowest community and full property bag of one non-community node. */
  nodeBag: (id: string): string =>
    `MATCH (n) WHERE n.id = ${cypherString(id)} AND ${notCommunity('n')} OPTIONAL MATCH (n)-${MEMBER_OF_EDGE}->(c:${COMMUNITY_TABLE}) WITH n, min(c.id) AS cid RETURN {k: label(n), cid: cid, bag: n} AS r`,

  /** Per (node, rel) distinct out-neighbour counts. */
  outDegree: (ids: readonly string[]): string =>
    `MATCH (s)-[r:CodeRelation]->(d) WHERE s.id IN ${cypherList(ids)} AND ${edgeOk('s', 'r', 'd')} WITH s.id AS id, r.type AS t, count(DISTINCT d.id) AS c RETURN {id: id, t: t, c: c} AS r ORDER BY id, t`,
  inDegree: (ids: readonly string[]): string =>
    `MATCH (s)-[r:CodeRelation]->(d) WHERE d.id IN ${cypherList(ids)} AND ${edgeOk('s', 'r', 'd')} WITH d.id AS id, r.type AS t, count(DISTINCT s.id) AS c RETURN {id: id, t: t, c: c} AS r ORDER BY id, t`,

  /**
   * Distinct edges incident to `ids` (direction-aware), with the kind of both endpoints so a caller can apply a `kinds`
   * filter and count hidden neighbours without loading them. `limit` rows at most.
   */
  incidentEdges: (ids: readonly string[], direction: 'in' | 'out' | 'both', rels: readonly string[] | undefined, limit: number): string => {
    const list = cypherList(ids);
    const anchor = direction === 'out' ? `s.id IN ${list}` : direction === 'in' ? `d.id IN ${list}` : `(s.id IN ${list} OR d.id IN ${list})`;
    return `MATCH (s)-[r:CodeRelation]->(d) WHERE ${anchor} AND ${edgeOk('s', 'r', 'd')}${relFilter('r', rels)} WITH DISTINCT s.id AS s, label(s) AS sk, r.type AS t, d.id AS d, label(d) AS dk RETURN {s: s, sk: sk, t: t, d: d, dk: dk} AS r ORDER BY s, t, d LIMIT ${limit}`;
  },

  /** Distinct edges with one end in `a` and the other in `b` (either direction). */
  edgesBetween: (a: readonly string[], b: readonly string[], rels: readonly string[] | undefined, limit: number): string => {
    const la = cypherList(a);
    const lb = cypherList(b);
    return `MATCH (s)-[r:CodeRelation]->(d) WHERE ((s.id IN ${la} AND d.id IN ${lb}) OR (s.id IN ${lb} AND d.id IN ${la})) AND ${edgeOk('s', 'r', 'd')}${relFilter('r', rels)} WITH DISTINCT s.id AS s, r.type AS t, d.id AS d RETURN {s: s, t: t, d: d} AS r ORDER BY s, t, d LIMIT ${limit}`;
  },

  /** Edges with BOTH ends in `ids` (induced subgraph of a window). */
  induced: (ids: readonly string[], limit: number): string => {
    const list = cypherList(ids);
    return `MATCH (s)-[r:CodeRelation]->(d) WHERE s.id IN ${list} AND d.id IN ${list} AND ${edgeOk('s', 'r', 'd')} WITH DISTINCT s.id AS s, r.type AS t, d.id AS d RETURN {s: s, t: t, d: d} AS r ORDER BY s, t, d LIMIT ${limit}`;
  },

  /** Every (community, member kind) with its distinct member count. */
  communities: (): string =>
    `MATCH (m)-${MEMBER_OF_EDGE}->(c:${COMMUNITY_TABLE}) WHERE ${notCommunity('m')} WITH c.id AS id, c.heuristicLabel AS hl, c.label AS lb, label(m) AS k, count(DISTINCT m.id) AS n RETURN {id: id, hl: hl, lb: lb, k: k, n: n} AS r ORDER BY id, k`,

  /** Aggregated inter-community edges among `ids`: one row per (source community, target community, rel). */
  communityEdges: (ids: readonly string[]): string => {
    const list = cypherList(ids);
    return `MATCH (a)-${MEMBER_OF_EDGE}->(c1:${COMMUNITY_TABLE}), (a)-[r:CodeRelation]->(b), (b)-${MEMBER_OF_EDGE}->(c2:${COMMUNITY_TABLE}) WHERE c1.id IN ${list} AND c2.id IN ${list} AND c1.id <> c2.id AND ${edgeOk('a', 'r', 'b')} WITH c1.id AS s, c2.id AS d, r.type AS t, count(DISTINCT ${tripleKey('a', 'r', 'b')}) AS n RETURN {s: s, d: d, t: t, n: n} AS r ORDER BY s, d, t`;
  },

  /** Member ids of one community, raw order. */
  memberIds: (communityId: string): string =>
    `MATCH (m)-${MEMBER_OF_EDGE}->(c:${COMMUNITY_TABLE}) WHERE c.id = ${cypherString(communityId)} AND ${notCommunity('m')} WITH DISTINCT m.id AS id RETURN {id: id} AS r ORDER BY id`,

  /** Lowest-id community of each listed node (a node outside every community yields no row). */
  communityOf: (ids: readonly string[]): string =>
    `MATCH (m)-${MEMBER_OF_EDGE}->(c:${COMMUNITY_TABLE}) WHERE m.id IN ${cypherList(ids)} WITH m.id AS id, min(c.id) AS cid RETURN {id: id, cid: cid} AS r ORDER BY id`,

  /** Label and member kinds of one community (meta-node detail). */
  communityOne: (communityId: string): string =>
    `MATCH (c:${COMMUNITY_TABLE}) WHERE c.id = ${cypherString(communityId)} OPTIONAL MATCH (m)-${MEMBER_OF_EDGE}->(c) WHERE m IS NULL OR ${notCommunity('m')} WITH c, label(m) AS k, count(DISTINCT m.id) AS n RETURN {id: c.id, hl: c.heuristicLabel, lb: c.label, k: k, n: n} AS r ORDER BY k`,

  /** Keyset page of non-community nodes ordered by raw id, with lowest community. `after` is a RAW id. */
  list: (kind: string | undefined, after: string | undefined, limit: number): string => {
    const kindClause = kind === undefined ? '' : ` AND label(n) = ${cypherString(kind)}`;
    const afterClause = after === undefined ? '' : ` AND n.id > ${cypherString(after)}`;
    return `MATCH (n) WHERE ${notCommunity('n')}${kindClause}${afterClause} WITH n ORDER BY n.id LIMIT ${limit} OPTIONAL MATCH (n)-${MEMBER_OF_EDGE}->(c:${COMMUNITY_TABLE}) WITH n, min(c.id) AS cid RETURN {${nodeFields('n')}, cid: cid} AS r ORDER BY n.id`;
  },

  /**
   * Name search ranked exact(3) > prefix(2) > contains(1), then id; keyset on (score desc, id asc).
   * `needle` is already lower-cased; `after` is [score, rawId].
   */
  search: (needle: string, kinds: readonly string[] | undefined, after: readonly [number, string] | undefined, limit: number): string => {
    const lit = cypherString(needle);
    const afterClause = after === undefined ? '' : ` WHERE (sc < ${after[0]}) OR (sc = ${after[0]} AND n.id > ${cypherString(after[1])})`;
    return `MATCH (n) WHERE ${notCommunity('n')} AND lower(n.name) CONTAINS ${lit}${kindFilter('n', kinds)} WITH n, CASE WHEN lower(n.name) = ${lit} THEN 3 WHEN lower(n.name) STARTS WITH ${lit} THEN 2 ELSE 1 END AS sc${afterClause} WITH n, sc ORDER BY sc DESC, n.id LIMIT ${limit} OPTIONAL MATCH (n)-${MEMBER_OF_EDGE}->(c:${COMMUNITY_TABLE}) WITH n, sc, min(c.id) AS cid RETURN {${nodeFields('n')}, cid: cid, sc: sc} AS r ORDER BY sc DESC, n.id`;
  },

  /**
   * No-community overview: nodes ranked by distinct (rel, neighbour) count then id; keyset on (degree desc, id asc).
   * Counts both directions in one undirected pass, so it is a ranking key only; the window's `degree` comes from `degrees`.
   */
  topByDegree: (kinds: readonly string[] | undefined, after: readonly [number, string] | undefined, limit: number): string => {
    const afterClause = after === undefined ? '' : ` WHERE (deg < ${after[0]}) OR (deg = ${after[0]} AND id > ${cypherString(after[1])})`;
    return `MATCH (s)-[r:CodeRelation]-(d) WHERE ${edgeOk('s', 'r', 'd')}${kindFilter('s', kinds)} WITH s.id AS id, count(DISTINCT concat(concat(r.type, "~"), d.id)) AS deg${afterClause} WITH id, deg ORDER BY deg DESC, id LIMIT ${limit} RETURN {id: id, deg: deg} AS r ORDER BY deg DESC, id`;
  },
};
