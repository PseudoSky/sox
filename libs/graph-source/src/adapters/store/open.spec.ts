/**
 * Failure mode guarded: the default opener requests a writable store, applies schema / pragmas / init (a write on a
 * foreign database), reads STORE_ADAPTER from the environment, picks the wrong engine, caches a failed lazy load, or
 * hands back an object that can write.
 * Tier: S (fake module loaders record the exact calls; one test goes through the real packages on a sqlite fixture).
 * Gap statement: P/H/X - the Turso branch is only checked at the factory-call level (no Turso database is opened,
 *   OD-1); the sqlite branch is exercised end to end against real files.
 * Cites: item 934c9ec2, AC-G16 (read-only at every layer: readonly open, guarded adapter, closed backend), AC-G76
 *   (lazy, non-literal load with a clear failure naming the specifier), ADR-0013 (typed config, no env toggles).
 * Red run (seeded fault, reverted after the run; unfaulted tree exit 0): open.ts sqlite factory call passes `readonly: false`:
 *   `npx nx test graph-source --args="--reporter=default open.spec"` exit 1, "Tests  1 failed | 7 passed (8)":
 *     AssertionError: expected { …(3) } to match object { …(2) } (readonly:true missing)
 *
 * Light risk map:
 *   AC-G16 -> readonly:true / allowFtsInReadonly:true dropped; init/applySchema/pragmaSet called; a write verb reachable
 *            through the opened store; the db file changing during reads.
 *   AC-G76 -> the loader failure not naming the package; a failure cached forever; engine ignored.
 *   ADR-0013 -> STORE_ADAPTER (or any env) steering the engine.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SqliteAdapterImpl, buildFixture, createGraphBackend, signal } from './fixture-store';
import type { Fixture } from './fixture-store';
import { createDefaultStoreOpener, isStoreEngine, lazyModule } from './open';
import type { StoreModuleLoaders } from './open';
import { createStoreGraphSource } from './store-graph-source';
import type { StoreAdapter } from './store-types';
import type { StoreOpenRequest } from './types';

interface Spy {
  loaders: StoreModuleLoaders;
  factoryCalls: Array<{ factory: 'sqlite' | 'turso'; options: Record<string, unknown> }>;
  concurrencyEngines: string[];
  adapterCalls: string[];
}

/** Loaders whose adapter factories hand back a real sqlite adapter over `dbPath`, recording what was asked and called. */
function spyLoaders(dbPath: string): Spy {
  const spy: Spy = { loaders: undefined as never, factoryCalls: [], concurrencyEngines: [], adapterCalls: [] };
  const wrap = (): StoreAdapter =>
    new Proxy(new SqliteAdapterImpl(dbPath), {
      get(target, prop) {
        const value: unknown = Reflect.get(target, prop, target);
        if (typeof value !== 'function') return value;
        return (...args: unknown[]) => {
          spy.adapterCalls.push(String(prop));
          return (value as (...a: unknown[]) => unknown).apply(target, args);
        };
      },
    }) as StoreAdapter;
  spy.loaders = {
    storeAdapter: async () =>
      ({
        resolveConcurrencyMode: (engine: string) => {
          spy.concurrencyEngines.push(engine);
          return 'single-writer';
        },
        createSqliteAdapter: (options: Record<string, unknown>) => {
          spy.factoryCalls.push({ factory: 'sqlite', options });
          return wrap();
        },
        createTursoAdapter: (options: Record<string, unknown>) => {
          spy.factoryCalls.push({ factory: 'turso', options });
          return wrap();
        },
      }) as never,
    graphStore: async () => ({ createGraphBackend }) as never,
  };
  return spy;
}

const request = (dbPath: string, engine: 'sqlite' | 'turso'): StoreOpenRequest => ({ dbPath, engine, readonly: true, allowFtsInReadonly: true });

describe('934c9ec2 AC-G16: the default opener never asks for, or performs, a write', () => {
  let fx: Fixture;
  beforeEach(async () => {
    fx = await buildFixture({});
  });
  afterEach(() => fx.dispose());

  it.each([
    ['sqlite', 'sqlite'],
    ['turso', 'turso'],
  ] as const)('engine %s: one factory call, readonly:true, the engine is the only difference', async (engine, factory) => {
    const spy = spyLoaders(fx.dbPath);
    const opened = await createDefaultStoreOpener(spy.loaders)(request(fx.dbPath, engine));
    try {
      expect(spy.factoryCalls).toHaveLength(1);
      const call = spy.factoryCalls[0];
      expect(call?.factory).toBe(factory);
      expect(call?.options).toMatchObject({ dbPath: fx.dbPath, readonly: true });
      if (factory === 'turso') expect(call?.options['allowFtsInReadonly']).toBe(true);
      expect(spy.concurrencyEngines).toEqual([engine]);
    } finally {
      await opened.close();
    }
  });

  it('opening and reading never calls init, applySchema, pragmaSet, ensureFtsIndex or any write verb on the adapter', async () => {
    const spy = spyLoaders(fx.dbPath);
    const source = createStoreGraphSource({ id: 's', label: 'S', dbPath: fx.dbPath, engine: 'sqlite', idleReleaseMs: 60_000, queryTimeoutMs: 30_000, opener: createDefaultStoreOpener(spy.loaders) });
    try {
      await source.overview({ limit: 10, signal: signal() });
      await source.neighbourhood('n000', { depth: 2, direction: 'both', maxNodes: 30, maxPerNode: 5, signal: signal() });
      await source.search({ text: 'quokka', limit: 3, signal: signal() });
      expect(spy.adapterCalls.length).toBeGreaterThan(0);
      const forbidden = ['init', 'exec', 'executeRun', 'executeMany', 'transaction', 'pragmaSet', 'ensureFtsIndex', 'unwrap'];
      expect(spy.adapterCalls.filter((c) => forbidden.includes(c))).toEqual([]);
    } finally {
      await source.close();
    }
  });

  it('ignores STORE_ADAPTER: the typed engine decides', async () => {
    const before = process.env['STORE_ADAPTER'];
    process.env['STORE_ADAPTER'] = 'turso';
    try {
      const spy = spyLoaders(fx.dbPath);
      const opened = await createDefaultStoreOpener(spy.loaders)(request(fx.dbPath, 'sqlite'));
      await opened.close();
      expect(spy.factoryCalls.map((c) => c.factory)).toEqual(['sqlite']);
    } finally {
      if (before === undefined) delete process.env['STORE_ADAPTER'];
      else process.env['STORE_ADAPTER'] = before;
    }
  });

  it('through the REAL packages on a sqlite file: reads work, every write route is refused, the file is byte-identical', async () => {
    const digest = (): string => createHash('sha256').update(readFileSync(fx.dbPath)).digest('hex');
    const before = digest();
    const opened = await createDefaultStoreOpener()(request(fx.dbPath, 'sqlite'));
    try {
      expect((await opened.backend.getNodeByUid('n042'))?.uid).toBe('n042');
      expect(Object.keys(opened.backend).sort()).toEqual(['capabilities', 'countBy', 'getEdges', 'getNodeByUid', 'getNodesByIds', 'queryNodes', 'searchNodes']);
      await expect(opened.reader.all("DELETE FROM node WHERE uid = 'n042'")).rejects.toMatchObject({ code: 'E_INTERNAL' });
      await expect(opened.reader.all('SELECT 1; DROP TABLE node')).rejects.toMatchObject({ code: 'E_INTERNAL' });
      expect((opened.backend as unknown as Record<string, unknown>)['writeNode']).toBeUndefined();
    } finally {
      await opened.close();
    }
    expect(digest()).toBe(before);
    expect(await fx.withWriter(async (a) => (await a.executeGet<{ n: number }>("SELECT COUNT(*) AS n FROM node WHERE uid = 'n042'"))?.n)).toBe(1);
  });
});

describe('934c9ec2 AC-G76: the lazy loader fails clearly and does not cache the failure', () => {
  it('a missing package is E_SOURCE_UNAVAILABLE naming the specifier, and the next call retries', async () => {
    const load = lazyModule<unknown>('@adhd/definitely-not-installed-934c9ec2');
    const failure = await load().then(
      () => undefined,
      (e: { code?: string; message?: string }) => e,
    );
    expect(failure?.code).toBe('E_SOURCE_UNAVAILABLE');
    expect(failure?.message).toContain('@adhd/definitely-not-installed-934c9ec2');
    const retry = load();
    expect(load()).toBe(retry); // concurrent callers share one in-flight attempt
    await expect(retry).rejects.toMatchObject({ code: 'E_SOURCE_UNAVAILABLE' });
    const again = load();
    expect(again).not.toBe(retry); // the settled failure was not memoized: a new attempt is made
    await expect(again).rejects.toMatchObject({ code: 'E_SOURCE_UNAVAILABLE' });
  });

  it('a successful load is memoized', async () => {
    const load = lazyModule<unknown>('node:path');
    expect(load()).toBe(load());
  });

  it('isStoreEngine accepts exactly the engines the adapter table knows', () => {
    expect(['turso', 'sqlite', 'postgres', '', undefined, 3, 'toString', '__proto__'].map(isStoreEngine)).toEqual([true, true, false, false, false, false, false, false]);
  });
});
