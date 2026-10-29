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

/**
 * The only adapter methods graph-store may call on a read-only source. Every other method (`executeRun`, `exec`,
 * `transaction`, `unwrap`, `backupTo`, and any verb the adapter grows later) is refused, so a new verb fails closed.
 */
const PERMITTED_ADAPTER_METHODS: ReadonlySet<string> = new Set(['executeAll', 'executeGet', 'ftsSearch', 'ftsCount', 'pragmaGet', 'close', 'constructor']);
/** Refused even when the adapter at hand does not define them, so a caller probing `adapter.init?.()` still fails closed. */
const REFUSED_WHEN_ABSENT: ReadonlySet<string> = new Set(['init', 'unwrap', 'backupTo']);

/** A leading write verb, optionally behind comments, or a CTE that ends in a write. */
const WRITE_STATEMENT = /^\s*(?:(?:--[^\n]*\n|\/\*[\s\S]*?\*\/)\s*)*(?:(?:INSERT|UPDATE|DELETE|REPLACE|CREATE|DROP|ALTER|ATTACH|DETACH|VACUUM|REINDEX|ANALYZE|BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE)\b|PRAGMA\b[^;]*=)/i;
const CTE_WRITE = /^\s*WITH\b[\s\S]*\b(?:INSERT|UPDATE|DELETE)\b/i;
/** `PRAGMA [schema.]name` at the head of a statement (after comments). */
const PRAGMA_HEAD = /^\s*(?:(?:--[^\n]*\n|\/\*[\s\S]*?\*\/)\s*)*PRAGMA\s+(?:\w+\s*\.\s*)?(\w+)/i;
/** Pragmas whose call form `name(arg)` only inspects. Any other call form (`journal_mode(WAL)`) sets state. */
const READ_PRAGMA_CALLS: ReadonlySet<string> = new Set([
  'table_info', 'table_xinfo', 'table_list', 'index_list', 'index_info', 'index_xinfo', 'foreign_key_list', 'foreign_key_check', 'integrity_check', 'quick_check',
]);
/** Loads native code into the connection; refused anywhere in a statement. */
const EXTENSION_LOAD = /\bload_extension\s*\(/i;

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
  if (WRITE_STATEMENT.test(sql) || CTE_WRITE.test(sql) || EXTENSION_LOAD.test(sql) || isPragmaCallWrite(sql)) writeBlocked(`statement '${sql.trim().slice(0, 60)}'`);
}

function isPragmaCallWrite(sql: string): boolean {
  const name = PRAGMA_HEAD.exec(sql)?.[1]?.toLowerCase();
  return name !== undefined && sql.includes('(') && !READ_PRAGMA_CALLS.has(name);
}

/** A single SELECT with no statement separator: the only shape `StoreReader` accepts. */
function assertSingleSelect(sql: string): void {
  const body = sql.trim().replace(/;\s*$/, '');
  if (!/^SELECT\b/i.test(body) || body.includes(';') || EXTENSION_LOAD.test(body)) writeBlocked(`reader statement '${body.slice(0, 60)}' (only a single SELECT is allowed)`);
}

/**
 * Wraps `adapter` so no write can pass through it. Reads, `ftsSearch`/`ftsCount`, `pragmaGet`, `capabilities`,
 * `config` and `close` pass unchanged; every other method (`PERMITTED_ADAPTER_METHODS` is the whole allowlist) is
 * refused with a `GraphSourceError`.
 */
export function guardReadOnlyAdapter(adapter: StoreAdapter): StoreAdapter {
  return new Proxy(adapter, {
    get(target, prop): unknown {
      const member: unknown = Reflect.get(target, prop, target);
      if (typeof prop === 'string' && (typeof member === 'function' || REFUSED_WHEN_ABSENT.has(prop)) && !PERMITTED_ADAPTER_METHODS.has(prop)) {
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
      return typeof member === 'function' ? (member as (...a: unknown[]) => unknown).bind(target) : member;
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
