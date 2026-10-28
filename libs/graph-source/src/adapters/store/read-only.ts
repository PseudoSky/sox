/**
 * Read-only enforcement for the store adapter (ARCHITECTURE.md D5 layer 3, AC-G16).
 *
 * Defence in depth under the `readonly: true` open: the adapter handed to graph-store is wrapped so that every
 * mutating adapter verb throws, and SQL that is not a read is refused even when it arrives through `executeAll` /
 * `executeGet` (an `INSERT ... RETURNING`). Only TYPES come from store-adapter / graph-store (ADR-0019).
 */
import { createGraphSourceError } from '../../contract/errors';
import type { GraphBackend, StoreAdapter } from './store-types';
import type { OpenedStore, ReadBackend, StoreReader } from './types';

/** Adapter members that mutate, hand out the raw driver handle, or create schema. Every one throws. */
const BLOCKED_ADAPTER_MEMBERS: ReadonlySet<string> = new Set(['executeRun', 'exec', 'executeMany', 'transaction', 'pragmaSet', 'ensureFtsIndex', 'init', 'unwrap']);

/** A leading write verb, optionally behind comments, or a CTE that ends in a write. */
const WRITE_STATEMENT = /^\s*(?:(?:--[^\n]*\n|\/\*[\s\S]*?\*\/)\s*)*(?:(?:INSERT|UPDATE|DELETE|REPLACE|CREATE|DROP|ALTER|ATTACH|DETACH|VACUUM|REINDEX|ANALYZE|BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE)\b|PRAGMA\b[^;]*=)/i;
const CTE_WRITE = /^\s*WITH\b[\s\S]*\b(?:INSERT|UPDATE|DELETE)\b/i;

const BLOCKED_HINT = 'This adapter never writes; a write call indicates a bug in the caller.';
const blockedMessage = (what: string): string => `graph-store sources are read-only: ${what} was refused`;

function writeBlocked(what: string): never {
  throw createGraphSourceError('E_INTERNAL', blockedMessage(what), { hint: BLOCKED_HINT });
}

/** The asynchronous twin of `writeBlocked`: adapter verbs are promise-returning, so a refusal is a rejection. */
function writeRefused(what: string): Promise<never> {
  return Promise.reject(createGraphSourceError('E_INTERNAL', blockedMessage(what), { hint: BLOCKED_HINT }));
}

/** Throws unless `sql` reads. Used on every statement that reaches the guarded adapter. */
export function assertReadStatement(sql: string): void {
  if (WRITE_STATEMENT.test(sql) || CTE_WRITE.test(sql)) writeBlocked(`statement '${sql.trim().slice(0, 60)}'`);
}

/** A single SELECT with no statement separator: the only shape `StoreReader` accepts. */
function assertSingleSelect(sql: string): void {
  const body = sql.trim().replace(/;\s*$/, '');
  if (!/^SELECT\b/i.test(body) || body.includes(';')) writeBlocked(`reader statement '${body.slice(0, 60)}' (only a single SELECT is allowed)`);
}

/**
 * Wraps `adapter` so no write can pass through it. Reads, `ftsSearch`/`ftsCount`, `pragmaGet`, `capabilities`,
 * `config` and `close` pass unchanged; the members in `BLOCKED_ADAPTER_MEMBERS` throw a `GraphSourceError`.
 */
export function guardReadOnlyAdapter(adapter: StoreAdapter): StoreAdapter {
  return new Proxy(adapter, {
    get(target, prop): unknown {
      if (typeof prop === 'string' && BLOCKED_ADAPTER_MEMBERS.has(prop)) {
        // `unwrap` is synchronous (it hands out the raw driver), so it throws; every other verb returns a promise.
        return prop === 'unwrap' ? (): never => writeBlocked(`adapter.${prop}()`) : (): Promise<never> => writeRefused(`adapter.${prop}()`);
      }
      if (prop === 'executeAll' || prop === 'executeGet') {
        return (sql: string, args?: unknown[]): Promise<unknown> => {
          try {
            assertReadStatement(sql);
          } catch (refusal) {
            return Promise.reject(refusal);
          }
          return prop === 'executeAll' ? target.executeAll(sql, args) : target.executeGet(sql, args);
        };
      }
      const value: unknown = Reflect.get(target, prop, target);
      return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
    },
  });
}

function pickReadBackend(full: GraphBackend): ReadBackend {
  return {
    capabilities: full.capabilities,
    getNodeByUid: (uid) => full.getNodeByUid(uid),
    getNodesByIds: (ids, opts) => full.getNodesByIds(ids, opts),
    queryNodes: (filter) => full.queryNodes(filter),
    searchNodes: (query, opts) => full.searchNodes(query, opts),
    countBy: (field, filter) => full.countBy(field, filter),
    getEdges: (query) => full.getEdges(query),
  };
}

/**
 * The one place an adapter becomes an `OpenedStore`: guard it, build graph-store on the guarded adapter, expose the
 * read half. Used by the default opener and by tests (with a spy adapter), so both exercise identical wiring.
 * `schema` is never applied and `init()` is never called: opening must not write.
 */
export function createOpenedStore(
  adapter: StoreAdapter,
  createGraphBackend: (adapter: StoreAdapter) => GraphBackend,
): OpenedStore {
  const guarded = guardReadOnlyAdapter(adapter);
  const backend = pickReadBackend(createGraphBackend(guarded));
  const reader: StoreReader = {
    async all<T extends object>(sql: string, params: readonly (string | number)[] = []): Promise<T[]> {
      assertSingleSelect(sql);
      const result = await guarded.executeAll<T>(sql, [...params]);
      return result.rows;
    },
  };
  return { backend, reader, close: () => adapter.close() };
}
