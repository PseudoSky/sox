/**
 * The default `StoreOpener`: a soft-readonly `store-adapter` open (ARCHITECTURE.md D4/D5, OD-1).
 *
 * Soft because Turso's readonly connect keeps a writable native handle guarded at the application level and still
 * takes a lease; this is why the source opens lazily and releases on idle. The wiring to the real memory/backlog
 * stores is gated on the owner's OD-1 decision and is NOT done here.
 *
 * ADR-0019: `@adhd/sox-store-adapter` and `@adhd/sox-graph-store` are reached ONLY through the cached, non-literal
 * dynamic imports below, on the first open. Loading this module, constructing a source, or running `info()` loads
 * neither package nor any driver behind them.
 * ADR-0013: the engine is typed config (`StoreOpenRequest.engine`); nothing here reads the environment (this is why
 * `createStoreAdapter`, which reads `STORE_ADAPTER` and calls `init()`, is not used).
 */
import { createGraphSourceError } from '../../contract/errors';
import { createOpenedStore } from './read-only';
import type { GraphStoreApi, StoreAdapter, StoreAdapterApi } from './store-types';
import type { OpenedStore, StoreEngine, StoreOpenRequest, StoreOpener } from './types';

const STORE_ADAPTER_SPECIFIER = '@adhd/sox-store-adapter';
const GRAPH_STORE_SPECIFIER = '@adhd/sox-graph-store';

/** Overridable in tests; the production loaders resolve the real packages lazily. */
export interface StoreModuleLoaders {
  storeAdapter(): Promise<StoreAdapterApi>;
  graphStore(): Promise<GraphStoreApi>;
}

/** Exported for specs; production code reaches it only through `DEFAULT_LOADERS`. */
export function lazyModule<T>(specifier: string): () => Promise<T> {
  let cached: Promise<T> | undefined;
  return () => {
    if (cached === undefined) {
      // The specifier is held in a variable on purpose: a literal import() could be hoisted by a bundler (ADR-0019 D2).
      cached = import(specifier)
        .then((mod: unknown) => {
          if (typeof mod !== 'object' || mod === null) throw createGraphSourceError('E_SOURCE_UNAVAILABLE', `'${specifier}' did not load as a module namespace`);
          return mod as T;
        })
        .catch((cause: unknown) => {
          cached = undefined; // do not cache the failure: the package may be installed before the next attempt
          throw createGraphSourceError('E_SOURCE_UNAVAILABLE', `cannot load '${specifier}', which the graph-store source needs`, {
            cause,
            hint: `Install '${specifier}' next to @adhd/sox-graph-source, or inject a StoreOpener that does not need it.`,
          });
        });
    }
    return cached;
  };
}

type AdapterFactory = (
  api: StoreAdapterApi,
  request: StoreOpenRequest,
  concurrencyMode: ReturnType<StoreAdapterApi['resolveConcurrencyMode']>,
) => StoreAdapter | Promise<StoreAdapter>;

/**
 * Engine -> how to instantiate its adapter. A table keyed by the typed `engine` option: the engine is only ever an
 * adapter INSTANTIATION option here, never a branch on backend behaviour (no-storage-backend-leak, ADR-0013).
 */
const ADAPTERS: Record<StoreEngine, AdapterFactory> = {
  sqlite: (api, request, concurrencyMode) => api.createSqliteAdapter({ dbPath: request.dbPath, readonly: request.readonly, concurrencyMode }),
  turso: (api, request, concurrencyMode) =>
    api.createTursoAdapter({ dbPath: request.dbPath, readonly: request.readonly, allowFtsInReadonly: request.allowFtsInReadonly, concurrencyMode }),
};

/** True for a value the typed `engine` config accepts. */
export function isStoreEngine(value: unknown): value is StoreEngine {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(ADAPTERS, value);
}

export const DEFAULT_LOADERS: StoreModuleLoaders = {
  storeAdapter: lazyModule<StoreAdapterApi>(STORE_ADAPTER_SPECIFIER),
  graphStore: lazyModule<GraphStoreApi>(GRAPH_STORE_SPECIFIER),
};

export function createDefaultStoreOpener(loaders: StoreModuleLoaders = DEFAULT_LOADERS): StoreOpener {
  return async (request: StoreOpenRequest): Promise<OpenedStore> => {
    const [adapters, graph] = await Promise.all([loaders.storeAdapter(), loaders.graphStore()]);
    const concurrencyMode = adapters.resolveConcurrencyMode(request.engine);
    const adapter = await ADAPTERS[request.engine](adapters, request, concurrencyMode);
    return createOpenedStore(adapter, (guarded) => graph.createGraphBackend(guarded));
  };
}
