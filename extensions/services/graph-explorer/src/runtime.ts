/**
 * Runtime support for `client.ts` (G-1b). `client.ts` is the file `apigen-cli serve` extracts and serves, so it may
 * export ONLY the nine operations of API-CONTRACT.md B0 (every other export would become an operation). Everything
 * else - config parsing, the lazily built source registry, parameter validation, the error projection - lives here.
 *
 * Nothing here runs at import time: the registry is built on the first operation call, from the host-injected
 * `SOX_CONFIG_*` values (ADR-0013 D5; no behaviour is switched by env).
 */
import {
  HARD_MAX_NODES,
  HARD_MAX_PAGE,
  MAX_IDS_PER_EDGE_QUERY,
} from '@adhd/sox-graph-source/wire';
import type { GraphSource, GraphSourceFactoryConfig } from '@adhd/sox-graph-source';
import { createGraphSourceError, isGraphSourceError, toApiErrorBody } from '@adhd/sox-graph-source';
import type { ApiErrorBody, GraphWindow, SourceInfo } from '@adhd/sox-graph-source/wire';

// ---------------------------------------------------------------------------------------------------------------
// Config (typed; extension.json `config_schema` = { port, idle_release_ms, query_timeout_ms, sources[] })
// ---------------------------------------------------------------------------------------------------------------

export interface SourceConfig {
  id: string;
  label: string;
  flavor: string;
  /** `graph-store` flavor: absolute path of the database file. */
  dbPath?: string;
  /** `gitnexus` flavor: repo name for `gitnexus cypher -r <repo>`. */
  repo?: string;
}

export interface RuntimeConfig {
  idleReleaseMs: number;
  queryTimeoutMs: number;
  sources: SourceConfig[];
}

export const DEFAULT_IDLE_RELEASE_MS = 30_000;
export const DEFAULT_QUERY_TIMEOUT_MS = 10_000;

export const MAX_SEARCH_LIMIT = 50;
export const MIN_QUERY_LENGTH = 2;

function positiveInt(raw: string | undefined, fallback: number, key: string): number {
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) {
    throw createGraphSourceError('E_BAD_REQUEST', `config ${key} must be a positive integer, got '${raw}'`);
  }
  return n;
}

function parseSources(raw: string | undefined): SourceConfig[] {
  if (raw === undefined || raw === '') return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (cause) {
    throw createGraphSourceError('E_BAD_REQUEST', 'config sources is not valid JSON', { cause });
  }
  if (!Array.isArray(parsed)) throw createGraphSourceError('E_BAD_REQUEST', 'config sources must be a JSON array');
  const seen = new Set<string>();
  return parsed.map((entry: unknown, i: number): SourceConfig => {
    if (typeof entry !== 'object' || entry === null) {
      throw createGraphSourceError('E_BAD_REQUEST', `config sources[${i}] must be an object`);
    }
    const e = entry as Record<string, unknown>;
    const id = e['id'];
    const flavor = e['flavor'];
    if (typeof id !== 'string' || id === '') throw createGraphSourceError('E_BAD_REQUEST', `config sources[${i}].id must be a non-empty string`);
    if (typeof flavor !== 'string' || flavor === '') throw createGraphSourceError('E_BAD_REQUEST', `config sources[${i}].flavor must be a non-empty string`);
    if (seen.has(id)) throw createGraphSourceError('E_BAD_REQUEST', `config sources has duplicate id '${id}'`);
    seen.add(id);
    const out: SourceConfig = { id, flavor, label: typeof e['label'] === 'string' ? e['label'] : id };
    if (typeof e['dbPath'] === 'string') out.dbPath = e['dbPath'];
    if (typeof e['repo'] === 'string') out.repo = e['repo'];
    return out;
  });
}

/** Reads the host-injected `SOX_CONFIG_*` values (the only env channel; ADR-0013 D5). */
export function readConfig(env: Readonly<Record<string, string | undefined>> = process.env): RuntimeConfig {
  return {
    idleReleaseMs: positiveInt(env['SOX_CONFIG_IDLE_RELEASE_MS'], DEFAULT_IDLE_RELEASE_MS, 'idle_release_ms'),
    queryTimeoutMs: positiveInt(env['SOX_CONFIG_QUERY_TIMEOUT_MS'], DEFAULT_QUERY_TIMEOUT_MS, 'query_timeout_ms'),
    sources: parseSources(env['SOX_CONFIG_SOURCES']),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Flavors and the lazily built registry
// ---------------------------------------------------------------------------------------------------------------

export type FlavorBuilder = (source: SourceConfig, shared: GraphSourceFactoryConfig) => Promise<GraphSource>;

/**
 * Closed flavor table (API-CONTRACT.md B: unknown flavor => startup error). Adapters are imported lazily so a service
 * configured with only one flavor never loads the other's native chain (ADR-0019, AC-G76).
 */
// The adapter entries are reached through NON-LITERAL specifiers on purpose: Nx's `@nx/enforce-module-boundaries`
// records a literal dynamic import as a project-level *dynamic dependency* of `@adhd/sox-graph-source` and then rejects
// this project's own, correct STATIC imports of the same package ("Static imports of lazy-loaded libraries are
// forbidden"). The entries are typed through the structural shapes below instead of `typeof import(...)`.
const STORE_ENTRY = '@adhd/sox-graph-source/store';
const GITNEXUS_ENTRY = '@adhd/sox-graph-source/gitnexus';
type SharedOptions = Parameters<FlavorBuilder>[1];
interface StoreEntry {
  createStoreGraphSource(options: SharedOptions & { dbPath: string }): ReturnType<FlavorBuilder>;
}
interface GitNexusEntry {
  createGitNexusGraphSource(options: SharedOptions & { repo: string }): ReturnType<FlavorBuilder>;
}

export const BUILTIN_FLAVORS: Readonly<Record<string, FlavorBuilder>> = {
  'graph-store': async (source, shared) => {
    if (source.dbPath === undefined) throw createGraphSourceError('E_BAD_REQUEST', `source '${source.id}' (graph-store) needs dbPath`);
    const { createStoreGraphSource } = (await import(STORE_ENTRY)) as StoreEntry;
    return createStoreGraphSource({ ...shared, dbPath: source.dbPath });
  },
  gitnexus: async (source, shared) => {
    if (source.repo === undefined) throw createGraphSourceError('E_BAD_REQUEST', `source '${source.id}' (gitnexus) needs repo`);
    const { createGitNexusGraphSource } = (await import(GITNEXUS_ENTRY)) as GitNexusEntry;
    return createGitNexusGraphSource({ ...shared, repo: source.repo });
  },
};

export interface Registry {
  readonly config: RuntimeConfig;
  /** Source ids in configuration order. */
  ids(): readonly string[];
  /** The source for `id`; `E_NOT_FOUND` if unknown. Builds it on first use. */
  get(id: string): Promise<GraphSource>;
  /** Every source, built. */
  all(): Promise<GraphSource[]>;
}

export interface RegistryOptions {
  config: RuntimeConfig;
  flavors?: Readonly<Record<string, FlavorBuilder>>;
}

export function createRegistry(options: RegistryOptions): Registry {
  const flavors = options.flavors ?? BUILTIN_FLAVORS;
  const { config } = options;
  for (const s of config.sources) {
    if (flavors[s.flavor] === undefined) {
      throw createGraphSourceError('E_BAD_REQUEST', `unknown source flavor '${s.flavor}' for source '${s.id}'`);
    }
  }
  const built = new Map<string, Promise<GraphSource>>();
  const byId = new Map(config.sources.map((s) => [s.id, s] as const));
  const get = (id: string): Promise<GraphSource> => {
    const cfg = byId.get(id);
    if (cfg === undefined) return Promise.reject(createGraphSourceError('E_NOT_FOUND', `unknown source '${id}'`, { hint: 'GET list-sources shows the configured source ids' }));
    let p = built.get(id);
    if (p === undefined) {
      const builder = flavors[cfg.flavor] as FlavorBuilder;
      p = builder(cfg, { id: cfg.id, label: cfg.label, idleReleaseMs: config.idleReleaseMs, queryTimeoutMs: config.queryTimeoutMs });
      built.set(id, p);
      // A failed build is not cached: the next call retries (a stub or a transiently missing store must not poison the process).
      p.catch(() => built.delete(id));
    }
    return p;
  };
  return {
    config,
    ids: () => config.sources.map((s) => s.id),
    get,
    all: () => Promise.all(config.sources.map((s) => get(s.id))),
  };
}

let current: Promise<Registry> | undefined;
let override: (() => Promise<Registry>) | undefined;

/** Lazily built, process-wide registry. A failed build is not cached. */
export function registry(): Promise<Registry> {
  if (current === undefined) {
    const p = (override ?? (async () => createRegistry({ config: readConfig() })))();
    current = p;
    p.catch(() => {
      if (current === p) current = undefined;
    });
  }
  return current;
}

/**
 * Replaces how the process-wide registry is built (tests and the e2e served-client fixture inject fake flavors
 * through here; production never calls it). Resets any registry already built.
 */
export function configureRegistry(factory: (() => Promise<Registry>) | undefined): void {
  override = factory;
  current = undefined;
}

// ---------------------------------------------------------------------------------------------------------------
// Error projection: a structural apigen `ApiError` (name 'ApiError', canonical code, toJSON()). Duck-typed on
// purpose - the apigen packages bundle private copies of their error class, so `instanceof` never holds across them
// (apigen-base-errors `isApiError`). The body is exactly `toApiErrorBody`'s `{code, message, details}`.
// ---------------------------------------------------------------------------------------------------------------

class GraphApiError extends Error {
  override readonly name = 'ApiError';
  readonly code: ApiErrorBody['code'];
  readonly details: ApiErrorBody['details'];

  constructor(body: ApiErrorBody) {
    super(body.message);
    this.code = body.code;
    this.details = body.details;
  }

  toJSON(): ApiErrorBody {
    return this.details === undefined
      ? { code: this.code, message: this.message }
      : { code: this.code, message: this.message, details: this.details };
  }
}

export function toApiError(error: unknown, sourceId?: string): Error {
  return new GraphApiError(toApiErrorBody(error, sourceId));
}

/** `SourceInfo` for a source that could not answer: the list stays whole and the UI shows it as unavailable. */
export function unavailableInfo(cfg: SourceConfig, error: unknown): SourceInfo {
  const body = toApiErrorBody(error, cfg.id);
  return {
    id: cfg.id,
    label: cfg.label,
    flavor: cfg.flavor,
    readOnly: true,
    health: { state: 'unavailable', code: body.details?.domainCode ?? 'E_INTERNAL', message: body.message },
    watermark: null,
    capabilities: { search: false, communities: false, temporal: false },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Operation runner + parameter validation
// ---------------------------------------------------------------------------------------------------------------

/**
 * Runs `fn` with the source and a per-call abort signal that fires after `queryTimeoutMs`. Every failure leaves as a
 * structural ApiError carrying the domain code, `retryable` and `sourceId` in `details`.
 */
export async function withSource<T>(sourceId: string, fn: (source: GraphSource, signal: AbortSignal) => Promise<T>): Promise<T> {
  try {
    requireString(sourceId, 'sourceId');
    const reg = await registry();
    const source = await reg.get(sourceId);
    const signal = AbortSignal.timeout(reg.config.queryTimeoutMs);
    try {
      return await fn(source, signal);
    } catch (error) {
      if (signal.aborted && !isGraphSourceError(error)) {
        throw createGraphSourceError('E_SOURCE_TIMEOUT', `query exceeded ${reg.config.queryTimeoutMs} ms`, { cause: error, hint: 'retry with a smaller window' });
      }
      throw error;
    }
  } catch (error) {
    throw toApiError(error, sourceId);
  }
}

/** apigen renders every optional parameter as `T | null`; an absent query parameter arrives as `undefined`. */
export function present<T>(value: T | null | undefined): value is T {
  return value !== undefined && value !== null;
}

export function badRequest(message: string): never {
  throw createGraphSourceError('E_BAD_REQUEST', message);
}

export function requireString(value: unknown, name: string): string {
  if (typeof value !== 'string' || value === '') badRequest(`${name} is required`);
  return value;
}

/**
 * A positive integer; above `max` it is clamped (page sizes are silently capped, as API-CONTRACT.md B0 states
 * "limit <= 500"). Defaults live as literals in `client.ts`, where apigen documents them.
 */
export function intParam(value: number | null | undefined, name: string, max: number): number {
  if (value === undefined || value === null || !Number.isInteger(value) || value < 1) badRequest(`${name} must be a positive integer`);
  return Math.min(value, max);
}

/**
 * List parameters travel as ONE comma-joined string: apigen 0.2.14 projects any operation with an array parameter
 * to POST (`isPrimitiveOnlyInputSchema`), and the contract allows only GET (SPIKE-apigen.md). Values therefore
 * cannot contain a comma (a comma always separates). `undefined`, `null` and the empty string mean "not given".
 */
export const LIST_SEPARATOR = ',';

export function stringList(value: string | null | undefined, name: string): readonly string[] | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string') return badRequest(`${name} must be a comma-separated string`);
  const items = value.split(LIST_SEPARATOR);
  if (items.some((item) => item === '')) badRequest(`${name} must not contain empty items`);
  return items;
}

export function idList(value: string | null | undefined, name: string): readonly string[] {
  const list = stringList(value, name);
  if (list === undefined) return [];
  if (list.length > MAX_IDS_PER_EDGE_QUERY) badRequest(`${name} has ${list.length} ids; at most ${MAX_IDS_PER_EDGE_QUERY} per side`);
  return list;
}

/** Applies the server-side `maxNodes` clamp and reports it (`GraphWindow.clamped`, API-CONTRACT.md B0 semantics). */
export function clampMaxNodes(requested: number): { applied: number; requested: number } {
  if (!Number.isInteger(requested) || requested < 1) badRequest('maxNodes must be a positive integer');
  return { applied: Math.min(requested, HARD_MAX_NODES), requested };
}

export function reportClamp(window: GraphWindow, clamp: { applied: number; requested: number }): GraphWindow {
  if (clamp.requested <= clamp.applied) return window;
  return { ...window, truncated: true, clamped: { requestedMaxNodes: clamp.requested, appliedMaxNodes: clamp.applied } };
}

export const LIMITS = { HARD_MAX_NODES, HARD_MAX_PAGE } as const;
