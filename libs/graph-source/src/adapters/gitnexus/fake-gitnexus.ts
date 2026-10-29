/**
 * A faithful stand-in for the `gitnexus` CLI, for unit and conformance specs (AC-G25, AC-G80).
 *
 * It replaces `child_process.spawn`: given the argv the adapter really builds, it answers from an in-memory code graph and
 * prints exactly what gitnexus 1.6.5 prints (pretty-printed `{markdown,row_count}`, a bare `[]` for zero rows, `{"error"}`
 * for dialect errors, a stack trace on stderr with exit 1 for an unknown repo) into the file descriptor the runner hands it.
 * The formatting is checked byte-for-byte against output recorded from the real CLI (./recorded, see fake-gitnexus.spec.ts).
 *
 * Queries are recognised by SIGNATURE, not by hand-written patterns: every builder in `queries.ts` is run once per
 * optional-clause variant with dummy arguments, and a query is answered by the handler whose signature it matches after
 * string literals and lists are normalised. A builder change therefore either keeps matching (and is exercised) or makes
 * the fake reject the query loudly: it can never silently answer a query it does not understand.
 */
import { EventEmitter } from 'node:events';
import { writeSync } from 'node:fs';
import { assertReadOnlyCypher } from './allowlist';
import { Q } from './queries';

export interface FakeNode {
  id: string;
  kind: string;
  name?: string;
  filePath?: string;
  startLine?: number;
  content?: string;
  /** Community ids; MEMBER_OF rows are derived from this. */
  communities?: string[];
}
export interface FakeEdge {
  s: string;
  t: string;
  d: string;
}
export interface FakeCommunity {
  id: string;
  label: string;
}
export interface FakeGraph {
  nodes: FakeNode[];
  communities: FakeCommunity[];
  /** Raw relationship rows: may contain parallel duplicates and self-loops, like the real index. */
  edges: FakeEdge[];
}

type Arg = string | string[];
type Rows = Array<Record<string, unknown>>;
type Handler = (args: Arg[], nums: number[]) => Rows;

const LITERAL = String.raw`"(?:[^"\\]|\\.)*"`;
const ARG_RE = new RegExp(String.raw`\[(${LITERAL}(?:, ${LITERAL})*)\]|(${LITERAL})`, 'g');

function unescape(literal: string): string {
  return literal.slice(1, -1).replace(/\\(.)/g, (_m, c: string) => (c === 'n' ? '\n' : c === 'r' ? '\r' : c === 't' ? '\t' : c));
}

/** Literals the builders always emit in the same place: part of the shape, not parameters. */
const CONSTANT_LITERALS = /(<> |type: |= )"(?:Community|MEMBER_OF)"|"~"/g;

function split(rawQuery: string): { signature: string; args: Arg[]; nums: number[] } {
  const args: Arg[] = [];
  const query = rawQuery.replace(CONSTANT_LITERALS, (m) => m.replace(/"/g, "'"));
  let signature = query.replace(ARG_RE, (_m, list: string | undefined, one: string | undefined) => {
    if (list !== undefined) {
      args.push([...list.matchAll(new RegExp(LITERAL, 'g'))].map((m) => unescape(m[0])));
      return '[L]';
    }
    args.push(unescape(one as string));
    return '§';
  });
  const nums: number[] = [];
  signature = signature.replace(/\b(LIMIT|sc <|sc =|deg <|deg =) (-?\d+)/g, (_m, head: string, n: string) => {
    nums.push(Number(n));
    return `${head} N`;
  });
  return { signature, args, nums };
}

const asList = (a: Arg | undefined): string[] => (Array.isArray(a) ? a : a === undefined ? [] : [a]);
const asStr = (a: Arg | undefined): string => (typeof a === 'string' ? a : (a?.[0] ?? ''));
const byCode = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

export interface FakeBehaviour {
  /** Milliseconds before the process "exits" (default 0). */
  delayMs?: number;
  /** Never exits on its own; only `kill()` ends it. */
  hang?: boolean;
  /** Emit a spawn `error` with this errno code instead of running. */
  spawnError?: string;
  /** Exit with this code and this stderr, writing nothing to stdout. */
  fail?: { code: number; stderr: string };
  /** Print this stdout verbatim instead of answering. */
  stdout?: string;
}

class FakeChild extends EventEmitter {
  readonly stderr = new EventEmitter();
  killed: string | undefined;
  constructor(private readonly onKill: () => void) {
    super();
  }
  kill(signal: string = 'SIGTERM'): boolean {
    if (this.killed !== undefined) return false;
    this.killed = signal;
    this.onKill();
    return true;
  }
}

export interface SpawnRecord {
  command: string;
  args: readonly string[];
  options: { shell?: unknown; stdio?: unknown };
  child: FakeChild;
}

export class FakeGitNexus {
  /** Every spawn, in order. */
  readonly spawns: SpawnRecord[] = [];
  /** Queries actually answered (the conformance `queryCount`). */
  get queries(): string[] {
    return this.spawns.map((s) => s.args[3] ?? '');
  }
  graph: FakeGraph;
  private readonly handlers = new Map<string, Handler>();
  private readonly nextBehaviours: FakeBehaviour[] = [];

  constructor(
    graph: FakeGraph,
    private readonly repo: string = 'fixture',
  ) {
    this.graph = graph;
    this.registerHandlers();
  }

  /** The next spawn(s) misbehave as described, then the fake answers normally again. */
  queueBehaviour(...b: FakeBehaviour[]): void {
    this.nextBehaviours.push(...b);
  }

  /** Throws if any query it was sent could write (the allowlist re-applied to what really reached the process). */
  assertNoWrites(): void {
    for (const q of this.queries) assertReadOnlyCypher(q);
  }

  /** `child_process.spawn`-compatible. */
  readonly spawn = (command: string, args: readonly string[], options: { stdio?: unknown; shell?: unknown } = {}): FakeChild => {
    let resolveExit: (() => void) | undefined;
    const child = new FakeChild(() => {
      resolveExit?.();
    });
    this.spawns.push({ command, args, options, child });
    const behaviour = this.nextBehaviours.shift() ?? {};
    const stdio = options.stdio as unknown[];
    const fd = stdio?.[1];

    if (behaviour.spawnError !== undefined) {
      const err = { name: 'Error', message: `spawn ${command} ${behaviour.spawnError}`, code: behaviour.spawnError }; // errno-shaped, as node emits
      setImmediate(() => child.emit('error', err));
      return child;
    }
    let exitCode = 0;
    let stderr = '';
    if (behaviour.fail !== undefined) {
      exitCode = behaviour.fail.code;
      stderr = behaviour.fail.stderr;
    } else if (!behaviour.hang) {
      const out: { stdout: string; exitCode?: number; stderr?: string } = behaviour.stdout !== undefined ? { stdout: behaviour.stdout } : this.answer(args);
      if (out.exitCode !== undefined) {
        exitCode = out.exitCode;
        stderr = out.stderr ?? '';
      } else if (typeof fd === 'number') writeSync(fd, out.stdout);
    }
    const finish = (code: number | null, signal: string | null): void => {
      if (stderr !== '') child.stderr.emit('data', Buffer.from(stderr, 'utf8'));
      child.emit('close', code, signal);
    };
    if (behaviour.hang) {
      resolveExit = () => setImmediate(() => finish(null, child.killed ?? 'SIGKILL'));
    } else {
      const timer = setTimeout(() => finish(exitCode, null), behaviour.delayMs ?? 0);
      resolveExit = () => {
        clearTimeout(timer);
        setImmediate(() => finish(null, child.killed ?? 'SIGKILL'));
      };
    }
    return child;
  };

  // ---------- the CLI surface ----------
  private answer(args: readonly string[]): { stdout: string; exitCode?: number; stderr?: string } {
    const [verb, flag, repo, query] = args;
    if (verb !== 'cypher' || flag !== '-r' || query === undefined || args.length !== 4) {
      return { stdout: '', exitCode: 1, stderr: `Error: unexpected arguments ${JSON.stringify(args)}\n` };
    }
    if (repo !== this.repo) {
      return {
        stdout: '',
        exitCode: 1,
        stderr: `Error: Repository "${repo}" not found. Available: ${this.repo}\n    at LocalBackend.resolveRepo (file:///opt/node/lib/node_modules/gitnexus/dist/mcp/local/local-backend.js:327:19)\n`,
      };
    }
    return { stdout: this.run(query) };
  }

  private run(query: string): string {
    const { signature, args, nums } = split(query);
    const handler = this.handlers.get(signature);
    if (handler === undefined) return renderCliJson({ error: `Parser exception: the fake gitnexus does not know this query shape: ${signature.slice(0, 160)}` });
    // every adapter query returns a single column `r` holding a map literal
    return renderRows(handler(args, nums).map((row) => ({ r: row })));
  }

  // ---------- the graph, as the queries see it ----------
  private nodeById(): Map<string, FakeNode> {
    return new Map(this.graph.nodes.map((n) => [n.id, n]));
  }
  private communityIds(): Set<string> {
    return new Set(this.graph.communities.map((c) => c.id));
  }
  /** E: distinct (s, t, d), no MEMBER_OF, no self-loop, both ends ordinary nodes. */
  private edgeSet(): FakeEdge[] {
    const nodes = this.nodeById();
    const seen = new Set<string>();
    const out: FakeEdge[] = [];
    for (const e of this.graph.edges) {
      if (e.t === 'MEMBER_OF' || e.s === e.d || !nodes.has(e.s) || !nodes.has(e.d)) continue;
      const key = `${e.s}\u0000${e.t}\u0000${e.d}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(e);
    }
    return out.sort((a, b) => byCode(a.s, b.s) || byCode(a.t, b.t) || byCode(a.d, b.d));
  }
  private memberships(): Array<{ m: string; c: string }> {
    return this.graph.nodes.flatMap((n) => (n.communities ?? []).map((c) => ({ m: n.id, c })));
  }
  private cidOf(id: string): string | null {
    const cs = this.nodeById().get(id)?.communities ?? [];
    return cs.length === 0 ? null : ([...cs].sort(byCode)[0] as string);
  }
  private nodeRow(n: FakeNode): Record<string, unknown> {
    return { id: n.id, k: n.kind, nm: n.name ?? null, fp: n.filePath ?? null, sl: n.startLine ?? null, cid: this.cidOf(n.id) };
  }
  private degreeOf(id: string): number {
    const pairs = new Set<string>();
    for (const e of this.edgeSet()) {
      if (e.s === id) pairs.add(`${e.t}\u0000${e.d}`);
      if (e.d === id) pairs.add(`${e.t}\u0000${e.s}`);
    }
    return pairs.size;
  }
  private kindOfId(id: string): string | undefined {
    if (this.communityIds().has(id)) return 'Community';
    return this.nodeById().get(id)?.kind;
  }

  private register(sample: string, handler: Handler): void {
    this.handlers.set(split(sample).signature, handler);
  }

  private registerHandlers(): void {
    const r = (sample: string, handler: Handler): void => this.register(sample, handler);

    r(Q.kindCounts(), () => {
      const counts = new Map<string, number>();
      for (const n of this.graph.nodes) counts.set(n.kind, (counts.get(n.kind) ?? 0) + 1);
      return [...counts].sort(([a], [b]) => byCode(a, b)).map(([k, c]) => ({ k, c }));
    });
    r(Q.relCounts(), () => {
      const counts = new Map<string, number>();
      for (const e of this.edgeSet()) counts.set(e.t, (counts.get(e.t) ?? 0) + 1);
      return [...counts].sort(([a], [b]) => byCode(a, b)).map(([t, c]) => ({ t, c }));
    });
    r(Q.nodes(['a']), (args) => {
      const want = new Set(asList(args[0]));
      return this.graph.nodes.filter((n) => want.has(n.id)).sort((a, b) => byCode(a.id, b.id)).map((n) => this.nodeRow(n));
    });
    r(Q.kindOf('a'), (args) => {
      const k = this.kindOfId(asStr(args[0]));
      return k === undefined ? [] : [{ id: asStr(args[0]), k }];
    });
    r(Q.nodeBag('a'), (args) => {
      const n = this.nodeById().get(asStr(args[0]));
      if (n === undefined) return [];
      const bag = { id: n.id, name: n.name ?? null, filePath: n.filePath ?? null, content: n.content ?? null, startLine: n.startLine ?? null, endLine: null, isExported: null, description: null, label: null, _id: { offset: 1, table: 2 }, _label: n.kind };
      return [{ k: n.kind, cid: this.cidOf(n.id), bag }];
    });
    r(Q.outDegree(['a']), (args) => this.degreeRows(asList(args[0]), 'out'));
    r(Q.inDegree(['a']), (args) => this.degreeRows(asList(args[0]), 'in'));
    for (const direction of ['in', 'out', 'both'] as const) {
      for (const withRels of [false, true]) {
        r(Q.incidentEdges(['a'], direction, withRels ? ['R'] : undefined, 1), (args, nums) => {
          const ids = new Set(asList(args[0]));
          const rels = withRels ? new Set(asList(args[direction === 'both' ? 2 : 1])) : undefined;
          const nodes = this.nodeById();
          return this.edgeSet()
            .filter((e) => (rels === undefined || rels.has(e.t)) && (direction === 'out' ? ids.has(e.s) : direction === 'in' ? ids.has(e.d) : ids.has(e.s) || ids.has(e.d)))
            .slice(0, nums[0])
            .map((e) => ({ s: e.s, sk: nodes.get(e.s)?.kind, t: e.t, d: e.d, dk: nodes.get(e.d)?.kind }));
        });
      }
    }
    for (const withRels of [false, true]) {
      r(Q.edgesBetween(['a'], ['b'], withRels ? ['R'] : undefined, 1), (args, nums) => {
        const a = new Set(asList(args[0]));
        const b = new Set(asList(args[1]));
        // The builder repeats both id lists (a, b, b, a) for the two directions; the rel list is the fifth.
        const rels = withRels ? new Set(asList(args[4])) : undefined;
        return this.edgeSet()
          .filter((e) => (rels === undefined || rels.has(e.t)) && ((a.has(e.s) && b.has(e.d)) || (b.has(e.s) && a.has(e.d))))
          .slice(0, nums[0])
          .map((e) => ({ s: e.s, t: e.t, d: e.d }));
      });
    }
    r(Q.induced(['a'], 1), (args, nums) => {
      const ids = new Set(asList(args[0]));
      return this.edgeSet().filter((e) => ids.has(e.s) && ids.has(e.d)).slice(0, nums[0]).map((e) => ({ s: e.s, t: e.t, d: e.d }));
    });
    r(Q.communities(), () => {
      const out: Rows = [];
      const nodes = this.nodeById();
      const groups = new Map<string, Map<string, Set<string>>>();
      for (const { m, c } of this.memberships()) {
        const kinds = groups.get(c) ?? new Map<string, Set<string>>();
        const k = nodes.get(m)?.kind as string;
        (kinds.get(k) ?? kinds.set(k, new Set()).get(k))?.add(m);
        groups.set(c, kinds);
      }
      for (const c of [...this.graph.communities].sort((a, b) => byCode(a.id, b.id))) {
        for (const [k, members] of [...(groups.get(c.id) ?? new Map())].sort(([a], [b]) => byCode(a, b))) out.push({ id: c.id, hl: c.label, lb: c.label, k, n: (members as Set<string>).size });
      }
      return out;
    });
    r(Q.communityEdges(['a']), (args) => {
      const ids = new Set(asList(args[0]));
      const member = new Map(this.memberships().map(({ m, c }) => [m, c]));
      const buckets = new Map<string, number>();
      for (const e of this.edgeSet()) {
        const c1 = member.get(e.s);
        const c2 = member.get(e.d);
        if (c1 === undefined || c2 === undefined || c1 === c2 || !ids.has(c1) || !ids.has(c2)) continue;
        const key = `${c1}\u0000${c2}\u0000${e.t}`;
        buckets.set(key, (buckets.get(key) ?? 0) + 1);
      }
      return [...buckets]
        .map(([key, n]) => {
          const [s, d, t] = key.split('\u0000') as [string, string, string];
          return { s, d, t, n };
        })
        .sort((a, b) => byCode(a.s, b.s) || byCode(a.d, b.d) || byCode(a.t, b.t));
    });
    r(Q.memberIds('a'), (args) => {
      const c = asStr(args[0]);
      return this.memberships().filter((x) => x.c === c).map((x) => ({ id: x.m })).sort((a, b) => byCode(a.id, b.id));
    });
    r(Q.communityOf(['a']), (args) => {
      const want = new Set(asList(args[0]));
      return this.graph.nodes.filter((n) => want.has(n.id) && this.cidOf(n.id) !== null).map((n) => ({ id: n.id, cid: this.cidOf(n.id) })).sort((a, b) => byCode(a.id, b.id));
    });
    r(Q.communityOne('a'), (args) => {
      const c = this.graph.communities.find((x) => x.id === asStr(args[0]));
      if (c === undefined) return [];
      const nodes = this.nodeById();
      const kinds = new Map<string, Set<string>>();
      for (const { m, c: cc } of this.memberships()) if (cc === c.id) (kinds.get(nodes.get(m)?.kind as string) ?? kinds.set(nodes.get(m)?.kind as string, new Set()).get(nodes.get(m)?.kind as string))?.add(m);
      if (kinds.size === 0) return [{ id: c.id, hl: c.label, lb: c.label, k: null, n: 0 }];
      return [...kinds].sort(([a], [b]) => byCode(a, b)).map(([k, set]) => ({ id: c.id, hl: c.label, lb: c.label, k, n: set.size }));
    });
    for (const withKind of [false, true]) {
      for (const withAfter of [false, true]) {
        r(Q.list(withKind ? 'K' : undefined, withAfter ? 'x' : undefined, 1), (args, nums) => {
          let i = 0;
          const kind = withKind ? asStr(args[i++]) : undefined;
          const after = withAfter ? asStr(args[i++]) : undefined;
          return this.graph.nodes
            .filter((n) => (kind === undefined || n.kind === kind) && (after === undefined || n.id > after))
            .sort((a, b) => byCode(a.id, b.id))
            .slice(0, nums[0])
            .map((n) => this.nodeRow(n));
        });
        r(Q.search('x', withKind ? ['K'] : undefined, withAfter ? [1, 'x'] : undefined, 1), (args, nums) => {
          const needle = asStr(args[0]);
          const kinds = withKind ? new Set(asList(args[1])) : undefined;
          // The needle literal appears three times in the query (CONTAINS, =, STARTS WITH), so the keyset id is the LAST literal.
          const after = withAfter ? { sc: nums[0] as number, id: asStr(args[args.length - 1]) } : undefined;
          const limit = nums[nums.length - 1] as number;
          return this.graph.nodes
            .filter((n) => (n.name ?? '').toLowerCase().includes(needle) && (kinds === undefined || kinds.has(n.kind)))
            .map((n) => ({ n, sc: n.name?.toLowerCase() === needle ? 3 : n.name?.toLowerCase().startsWith(needle) ? 2 : 1 }))
            .filter((x) => after === undefined || x.sc < after.sc || (x.sc === after.sc && x.n.id > after.id))
            .sort((a, b) => b.sc - a.sc || byCode(a.n.id, b.n.id))
            .slice(0, limit)
            .map((x) => ({ ...this.nodeRow(x.n), sc: x.sc }));
        });
        r(Q.topByDegree(withKind ? ['K'] : undefined, withAfter ? [1, 'x'] : undefined, 1), (args, nums) => {
          const kinds = withKind ? new Set(asList(args[0])) : undefined;
          const after = withAfter ? { deg: nums[0] as number, id: asStr(args[withKind ? 1 : 0]) } : undefined;
          const limit = nums[nums.length - 1] as number;
          return this.graph.nodes
            .filter((n) => kinds === undefined || kinds.has(n.kind))
            .map((n) => ({ id: n.id, deg: this.degreeOf(n.id) }))
            .filter((x) => x.deg > 0)
            .filter((x) => after === undefined || x.deg < after.deg || (x.deg === after.deg && x.id > after.id))
            .sort((a, b) => b.deg - a.deg || byCode(a.id, b.id))
            .slice(0, limit);
        });
      }
    }
  }

  private degreeRows(ids: string[], side: 'in' | 'out'): Rows {
    const want = new Set(ids);
    const groups = new Map<string, Set<string>>();
    for (const e of this.edgeSet()) {
      const self = side === 'out' ? e.s : e.d;
      if (!want.has(self)) continue;
      const key = `${self}\u0000${e.t}`;
      (groups.get(key) ?? groups.set(key, new Set()).get(key))?.add(side === 'out' ? e.d : e.s);
    }
    return [...groups]
      .map(([key, set]) => {
        const [id, t] = key.split('\u0000') as [string, string];
        return { id, t, c: set.size };
      })
      .sort((a, b) => byCode(a.id, b.id) || byCode(a.t, b.t));
  }
}

// ---------- gitnexus 1.6.5 output, reproduced ----------
/** `LocalBackend.formatCypherAsMarkdown` + `cli/tool.js output()`: pretty JSON, a bare `[]` for no rows. */
export function renderRows(rows: Rows): string {
  if (rows.length === 0) return '[]\n';
  const keys = Object.keys(rows[0] as object);
  const header = `| ${keys.join(' | ')} |`;
  const separator = `| ${keys.map(() => '---').join(' | ')} |`;
  const body = rows.map((row) => `| ${keys.map((k) => cell(row[k])).join(' | ')} |`);
  return renderCliJson({ markdown: [header, separator, ...body].join('\n'), row_count: rows.length });
}

function cell(v: unknown): string {
  if (v === null || v === undefined) return '';
  return typeof v === 'object' ? JSON.stringify(v) : String(v);
}

export function renderCliJson(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

// ---------- fixtures ----------
const KINDS = ['Class', 'Function', 'File'] as const;
const RELS = ['CALLS', 'DEFINES', 'IMPORTS'] as const;
const pad = (n: number): string => String(n).padStart(3, '0');

export interface ConformanceGraphOptions {
  communities: boolean;
}

/**
 * 200 nodes over three kinds, three rels, six communities (unless disabled) and one hub (n000), shaped like a code graph and
 * seeded with the awkward cases a real index has: ids with a comma and a pipe, unicode names, parallel duplicate rows, a
 * self-loop, a node in no community. Deterministic (fixed LCG), no clock, no randomness.
 */
export function buildConformanceGraph(options: ConformanceGraphOptions): { graph: FakeGraph; expect: { nodeCount: number; edgeCount: number; knownNodeId: string; knownHubId: string; hubDegree: number; searchTerm: string; searchHitId: string } } {
  const COUNT = 200;
  const COMMUNITIES = 6;
  const ids: string[] = [];
  const nodes: FakeNode[] = [];
  for (let i = 0; i < COUNT; i += 1) {
    const kind = KINDS[i % 3] as string;
    let id = `${kind}:src/m${i % 7}.ts:sym${pad(i)}`;
    if (i === 17) id = `${kind}:src/odd,name.ts:sym${pad(i)}`; // comma
    if (i === 18) id = `${kind}:src/pipe|name.ts:sym${pad(i)}`; // pipe
    ids.push(id);
    const community = Math.floor((i * COMMUNITIES) / COUNT);
    nodes.push({
      id,
      kind,
      name: i === 42 ? 'Quokka field notes 042' : i === 43 ? 'Café メモ 043' : `sym${pad(i)}`,
      filePath: `src/m${i % 7}.ts`,
      startLine: i + 1,
      content: `// body of ${id}\nexport const v${i} = ${i};\n`,
      ...(options.communities && i !== 199 ? { communities: [`comm_${community}`] } : {}),
    });
  }
  let state = 12345;
  const next = (n: number): number => {
    state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff;
    return state % n;
  };
  const edges: FakeEdge[] = [];
  const add = (a: number, b: number, rel: number): void => {
    edges.push({ s: ids[a] as string, t: RELS[rel % 3] as string, d: ids[b] as string });
  };
  for (let k = 1; k < COUNT; k += 1) {
    if (k % 3 === 0) add(0, k, 0);
    if (k % 7 === 0) add(k, 0, 1);
  }
  for (let i = 1; i < COUNT; i += 1) {
    const block = Math.floor((i * COMMUNITIES) / COUNT);
    const lo = Math.ceil((block * COUNT) / COMMUNITIES);
    const hi = Math.ceil(((block + 1) * COUNT) / COMMUNITIES);
    add(i, lo + next(hi - lo), i);
    add(i, next(COUNT), i + 1);
    if (i % 5 === 0) add(i, next(COUNT), i + 2);
  }
  edges.push({ s: ids[5] as string, t: 'CALLS', d: ids[5] as string }); // self-loop
  edges.push(...edges.slice(0, 25)); // parallel duplicate rows
  const graph: FakeGraph = { nodes, communities: options.communities ? Array.from({ length: COMMUNITIES }, (_, k) => ({ id: `comm_${k}`, label: `Cluster ${k}` })) : [], edges };

  // expectations are recounted here, independently of the fake's own evaluation
  const distinct = new Map<string, FakeEdge>();
  for (const e of edges) if (e.s !== e.d) distinct.set(`${e.s}|${e.t}|${e.d}`, e);
  const hub = ids[0] as string;
  const hubDegree = [...distinct.values()].filter((e) => e.s === hub || e.d === hub).length;
  return {
    graph,
    expect: { nodeCount: COUNT, edgeCount: distinct.size, knownNodeId: ids[10] as string, knownHubId: hub, hubDegree, searchTerm: 'quokka', searchHitId: ids[42] as string },
  };
}
