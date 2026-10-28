/**
 * Failure mode guarded: the store source (or anything under it) writes to a graph-store database, opens it writable,
 * or lets a write reach the adapter through a back door (a write verb, an `INSERT ... RETURNING` through executeAll, a
 * multi-statement reader call, a write method on the backend).
 * Tier: S (real sqlite fixture files and the real graph-store backend; a pass-through recorder sits beneath the guard).
 * Gap statement: P/H/X - the Turso engine's soft-readonly open (a writable native handle guarded in the application) is
 *   not exercised; only the application-level guard, which is engine independent, is. Real-store runs are G-11/G-12 (OD-1).
 * Cites: item 934c9ec2, AC-G16 (spy adapter: a full conformance run issues no write statement, opens `readonly:true`,
 *   and a forced write throws), AC-G86 (stores are read-only by construction).
 * Red run (seeded fault, reverted after the run; unfaulted tree exit 0): read-only.ts createOpenedStore passes the raw adapter (`const guarded = adapter`) to graph-store:
 *   `npx nx test graph-source --args="--reporter=default read-only.spec"` exit 1, "Tests  1 failed | 52 passed (53)":
 *     AssertionError: promise resolved "{ rowsAffected: 206, …(1) }" instead of rejecting
 *
 * Light risk map:
 *   AC-G16 -> a write statement or write verb reaching the adapter during a run; `readonly` not requested on open;
 *            the guard letting INSERT/UPDATE/DELETE/PRAGMA x=y/ATTACH/multi-statement through; the backend exposing a writer.
 */
import { afterAll, describe, expect, it } from 'vitest';
import { runGraphSourceConformance } from '../../conformance';
import { isGraphSourceError } from '../../contract/errors';
import { assertReadStatement, createOpenedStore, guardReadOnlyAdapter } from './read-only';
import { SqliteAdapterImpl, SqlRecorder, buildFixture, createGraphBackend, recordingOpener } from './fixture-store';
import type { Fixture } from './fixture-store';
import { createStoreGraphSource } from './index';

const shared = new SqlRecorder();
const fixtures: Fixture[] = [];

runGraphSourceConformance(async () => {
  const fx = await buildFixture({});
  fixtures.push(fx);
  const source = createStoreGraphSource({ id: 'ro', label: 'RO', dbPath: fx.dbPath, engine: 'sqlite', idleReleaseMs: 60_000, queryTimeoutMs: 30_000, opener: recordingOpener(shared) });
  return { source, fixture: fx.expectations, probes: { mutate: fx.mutate }, dispose: () => source.close() };
}, '934c9ec2 AC-G16: conformance run under the recording adapter');

describe('934c9ec2 AC-G16: what the adapter saw during the full conformance run', () => {
  it('934c9ec2 AC-G16: zero INSERT|UPDATE|DELETE|CREATE|DROP|ALTER statements and zero write verbs reached the adapter', () => {
    expect(shared.statements.length).toBeGreaterThan(500); // the run really exercised the store
    expect(shared.writes()).toEqual([]);
    expect(shared.verbs.filter((v) => ['executeRun', 'exec', 'executeMany', 'transaction', 'pragmaSet', 'ensureFtsIndex', 'init'].includes(v))).toEqual([]);
    expect(() => shared.assertNoWrites()).not.toThrow();
  });

  it('934c9ec2 AC-G16: every open requested readonly:true (and FTS-in-readonly), and every opened store was closed', () => {
    expect(shared.opens.length).toBeGreaterThanOrEqual(14);
    for (const open of shared.opens) {
      expect(open.readonly).toBe(true);
      expect(open.allowFtsInReadonly).toBe(true);
    }
    expect(shared.closes).toBe(shared.opens.length);
  });

  afterAll(() => {
    for (const fx of fixtures) fx.dispose();
  });
});

describe('934c9ec2 AC-G16: a forced write throws', () => {
  it('934c9ec2 AC-G16: the opened store has no write method, and its reader refuses anything but a single SELECT', async () => {
    const fx = await buildFixture({});
    try {
      const opened = await recordingOpener()({ dbPath: fx.dbPath, engine: 'sqlite', readonly: true, allowFtsInReadonly: true });
      try {
        const backend = opened.backend as unknown as Record<string, unknown>;
        for (const name of ['writeNode', 'writeEdge', 'writeEdges', 'invalidateNode', 'invalidateEdge', 'transaction', 'applySchema', 'deleteNode']) {
          expect(backend[name], name).toBeUndefined();
        }
        expect(() => (backend['writeNode'] as () => void)()).toThrow(TypeError);
        for (const sql of [
          "INSERT INTO node (uid, kind, content, t_created) VALUES ('x','doc','x','2026-01-01')",
          'DELETE FROM node',
          "UPDATE node SET kind = 'x'",
          'SELECT 1; DROP TABLE node',
          'PRAGMA journal_mode = DELETE',
          "ATTACH DATABASE '/tmp/x.db' AS x",
          'VACUUM',
        ]) {
          const failure = await opened.reader.all(sql).then(
            () => undefined,
            (e: unknown) => e,
          );
          expect(isGraphSourceError(failure), sql).toBe(true);
          expect((failure as { code: string }).code, sql).toBe('E_INTERNAL');
        }
        await expect(opened.reader.all('SELECT COUNT(*) AS n FROM node')).resolves.toEqual([{ n: 206 }]);
      } finally {
        await opened.close();
      }
      const count = await fx.withWriter(async (a) => (await a.executeGet<{ n: number }>('SELECT COUNT(*) AS n FROM node'))?.n);
      expect(count).toBe(206);
    } finally {
      fx.dispose();
    }
  });

  it('934c9ec2 AC-G16: the guarded adapter throws on every mutating member and on a write smuggled through executeAll', async () => {
    const fx = await buildFixture({});
    const raw = new SqliteAdapterImpl(fx.dbPath, { readonly: true });
    const guarded = guardReadOnlyAdapter(raw);
    try {
      const blocked: Array<[string, () => unknown]> = [
        ['executeRun', () => guarded.executeRun("INSERT INTO node (uid, kind, content, t_created) VALUES ('x','doc','x','t')")],
        ['exec', () => guarded.exec('DELETE FROM node')],
        ['executeMany', () => guarded.executeMany([{ sql: 'DELETE FROM node', args: [] }])],
        ['transaction', () => guarded.transaction(async () => 1)],
        ['pragmaSet', () => guarded.pragmaSet('journal_mode', 'DELETE')],
        ['ensureFtsIndex', () => guarded.ensureFtsIndex('node', ['content'])],
        ['init', () => guarded.init?.()],
        ['unwrap', () => (guarded as unknown as { unwrap(): unknown }).unwrap()],
      ];
      for (const [name, call] of blocked) {
        let thrown: unknown;
        try {
          await call();
        } catch (e) {
          thrown = e;
        }
        expect(isGraphSourceError(thrown), name).toBe(true);
        expect((thrown as { code: string }).code, name).toBe('E_INTERNAL');
      }
      await expect(guarded.executeAll("INSERT INTO node (uid, kind, content, t_created) VALUES ('y','doc','y','t') RETURNING *")).rejects.toMatchObject({ code: 'E_INTERNAL' });
      await expect(guarded.executeGet("WITH d AS (SELECT 1) DELETE FROM node")).rejects.toMatchObject({ code: 'E_INTERNAL' });
      const backend = createGraphBackend(guarded, { typePolicy: { validateKind() {}, validateRel() {} } });
      await expect(backend.writeNode('sneaky', {})).rejects.toBeDefined();
      expect((await guarded.executeAll<{ n: number }>('SELECT COUNT(*) AS n FROM node')).rows[0]?.n).toBe(206);
    } finally {
      await raw.close();
      fx.dispose();
    }
  });
});

describe('934c9ec2 AC-G16: assertReadStatement classifies statements', () => {
  const allowed = [
    'SELECT 1',
    '  select * from node where kind = ?',
    '-- leading comment\nSELECT 1',
    '/* block */ SELECT 1',
    "SELECT 'insert into x' AS s",
    'WITH c AS (SELECT 1 AS n) SELECT n FROM c',
    'PRAGMA table_info(node)',
    'EXPLAIN QUERY PLAN SELECT 1',
  ];
  const refused = [
    'INSERT INTO node DEFAULT VALUES',
    ' insert into node default values',
    '-- sneaky\nINSERT INTO node DEFAULT VALUES',
    '/* sneaky */ UPDATE node SET kind = 1',
    'DELETE FROM node',
    'REPLACE INTO node (uid) VALUES (1)',
    'CREATE TABLE t (x)',
    'DROP TABLE node',
    'ALTER TABLE node ADD COLUMN x',
    "ATTACH DATABASE 'x' AS y",
    'DETACH DATABASE y',
    'VACUUM',
    'REINDEX',
    'ANALYZE',
    'BEGIN',
    'COMMIT',
    'PRAGMA journal_mode = WAL',
    'WITH d AS (SELECT 1) DELETE FROM node',
    'WITH d AS (SELECT 1) UPDATE node SET kind = 1',
  ];
  for (const sql of allowed) it(`934c9ec2 AC-G16: allows ${JSON.stringify(sql)}`, () => expect(() => assertReadStatement(sql)).not.toThrow());
  for (const sql of refused) it(`934c9ec2 AC-G16: refuses ${JSON.stringify(sql)}`, () => expect(() => assertReadStatement(sql)).toThrow(/read-only/));
});

describe('934c9ec2 AC-G16: createOpenedStore hands graph-store only the guarded adapter', () => {
  it('the adapter graph-store receives refuses every write verb, and the underlying adapter never sees one', async () => {
    const fx = await buildFixture({});
    const raw = new SqliteAdapterImpl(fx.dbPath);
    const reached: string[] = [];
    const spy = new Proxy(raw, {
      get(target, prop) {
        const value: unknown = Reflect.get(target, prop, target);
        if (typeof value !== 'function') return value;
        return (...args: unknown[]) => {
          reached.push(String(prop));
          return (value as (...a: unknown[]) => unknown).apply(target, args);
        };
      },
    });
    let seenByGraphStore: typeof raw | undefined;
    try {
      const opened = createOpenedStore(spy, (guarded) => {
        seenByGraphStore = guarded as typeof raw;
        return createGraphBackend(guarded, { typePolicy: { validateKind() {}, validateRel() {} } });
      });
      await expect(seenByGraphStore?.executeRun("DELETE FROM node")).rejects.toMatchObject({ code: 'E_INTERNAL' });
      await expect(seenByGraphStore?.exec("DELETE FROM node")).rejects.toMatchObject({ code: 'E_INTERNAL' });
      await expect(seenByGraphStore?.executeAll("DELETE FROM node RETURNING *")).rejects.toMatchObject({ code: 'E_INTERNAL' });
      expect(reached.filter((c) => c !== 'close')).toEqual([]);
      await opened.close();
      expect(reached).toContain('close');
    } finally {
      fx.dispose();
    }
  });
});
