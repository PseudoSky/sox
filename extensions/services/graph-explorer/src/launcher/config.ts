/**
 * Launcher configuration (G-5, AC-G72). Parsed from the host-injected `SOX_CONFIG_*` values (ADR-0013 D5) that the
 * caller hands in as a plain object: this module never reads the process environment itself.
 *
 * The launcher keeps its own small parser (it must not import `../runtime`, which pulls the graph-source contract and,
 * through the lazily built registry, the store chain into a process that must never open a store). The two parsers are
 * held together by a differential test (`launcher-config.spec.ts`): every input accepted by one is accepted by the other.
 */

/** The `SOX_CONFIG_*` keys the launcher consumes - the whole of its environment surface (AC-G36). */
export type LauncherEnv = Readonly<Partial<Record<LauncherEnvKey, string | undefined>>>;
export type LauncherEnvKey =
  | 'SOX_CONFIG_PORT'
  | 'SOX_CONFIG_IDLE_RELEASE_MS'
  | 'SOX_CONFIG_QUERY_TIMEOUT_MS'
  | 'SOX_CONFIG_SOURCES'
  | 'SOX_CONFIG_STOP_TIMEOUT_MS';

/** Closed flavor table, a copy of `BUILTIN_FLAVORS`' keys in `../runtime` (drift-tested): an unknown flavor is a startup error. */
export const KNOWN_FLAVORS: readonly string[] = ['graph-store', 'gitnexus'];

export const DEFAULT_PORT = 3199;
export const DEFAULT_IDLE_RELEASE_MS = 30_000;
export const DEFAULT_QUERY_TIMEOUT_MS = 10_000;
/** Matches `lifecycle.stop_timeout_ms` in extension.json and the host's own final fallback. */
export const DEFAULT_STOP_TIMEOUT_MS = 5_000;

export class LauncherConfigError extends Error {
  override readonly name = 'LauncherConfigError';
}

export interface LauncherConfig {
  /** The loopback port the launcher listens on. */
  readonly port: number;
  readonly idleReleaseMs: number;
  readonly queryTimeoutMs: number;
  /** The supervisor's SIGTERM grace; the child's SIGKILL is armed a safety margin before it (spec 8.1a). */
  readonly stopTimeoutMs: number;
  /** The validated `sources` array re-serialised, forwarded to the apigen child as `SOX_CONFIG_SOURCES`. */
  readonly sourcesJson: string;
}

function positiveInt(raw: string | undefined, fallback: number, key: string, max = Number.MAX_SAFE_INTEGER): number {
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0 || n > max) {
    throw new LauncherConfigError(`config ${key} must be a positive integer${max === Number.MAX_SAFE_INTEGER ? '' : ` <= ${max}`}, got '${raw}'`);
  }
  return n;
}

function parseSources(raw: string | undefined): unknown[] {
  if (raw === undefined || raw === '') return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (cause) {
    throw new LauncherConfigError('config sources is not valid JSON', { cause });
  }
  if (!Array.isArray(parsed)) throw new LauncherConfigError('config sources must be a JSON array');
  const seen = new Set<string>();
  parsed.forEach((entry: unknown, i: number) => {
    if (typeof entry !== 'object' || entry === null) throw new LauncherConfigError(`config sources[${i}] must be an object`);
    const { id, flavor } = entry as Record<string, unknown>;
    if (typeof id !== 'string' || id === '') throw new LauncherConfigError(`config sources[${i}].id must be a non-empty string`);
    if (typeof flavor !== 'string' || flavor === '') throw new LauncherConfigError(`config sources[${i}].flavor must be a non-empty string`);
    if (!KNOWN_FLAVORS.includes(flavor)) throw new LauncherConfigError(`unknown source flavor '${flavor}' for source '${id}'`);
    if (seen.has(id)) throw new LauncherConfigError(`config sources has duplicate id '${id}'`);
    seen.add(id);
  });
  return parsed;
}

export function readLauncherConfig(env: LauncherEnv): LauncherConfig {
  return {
    port: positiveInt(env.SOX_CONFIG_PORT, DEFAULT_PORT, 'port', 65_535),
    idleReleaseMs: positiveInt(env.SOX_CONFIG_IDLE_RELEASE_MS, DEFAULT_IDLE_RELEASE_MS, 'idle_release_ms'),
    queryTimeoutMs: positiveInt(env.SOX_CONFIG_QUERY_TIMEOUT_MS, DEFAULT_QUERY_TIMEOUT_MS, 'query_timeout_ms'),
    stopTimeoutMs: positiveInt(env.SOX_CONFIG_STOP_TIMEOUT_MS, DEFAULT_STOP_TIMEOUT_MS, 'stop_timeout_ms'),
    sourcesJson: JSON.stringify(parseSources(env.SOX_CONFIG_SOURCES)),
  };
}
