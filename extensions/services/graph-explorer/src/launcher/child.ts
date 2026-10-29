/**
 * The apigen child: how it is spawned (AC-G85) and with what environment. The child is `apigen-cli serve` run as a plain
 * child of the launcher (`detached:false`, so it stays in the launcher's process group; SPIKE-apigen.md (c)). The
 * supervisor, not the launcher, makes the launcher a group leader.
 */
import { spawn } from 'node:child_process';
import { dirname } from 'node:path';
import type { LauncherConfig } from './config';

/**
 * Node's default request-head limit is 16 KiB, which refuses 200 ids of 40 characters per side with 431 (SPIKE-apigen.md
 * (c)/(f)). 64 KiB leaves room for the full 200-per-side `getEdgesBetween` budget plus `rels`. Used for the child
 * (`--max-http-header-size`) and for the launcher's own listener (`maxHeaderSize`).
 */
export const MAX_HEADER_SIZE = 65_536;

export interface ChildPaths {
  /** Absolute path of the pinned `@adhd/apigen-cli` entry (a minified bundle with no programmatic API). */
  readonly cliBin: string;
  /** Absolute path of `client.ts`: the `--source` value AND the `reapBySource` token (they must be the same string). */
  readonly clientTs: string;
  /** Working directory: the extension root, so tsx finds the runtime `tsconfig.json` (`paths: {}`). */
  readonly cwd: string;
}

/** Values the spawned process needs that cannot come from the environment (AC-G36 forbids reading it). */
export interface HostValues {
  readonly path: string;
  readonly home: string;
  readonly tmpdir: string;
}

/** The argument vector after the executable: `<cli bin> serve --source <client.ts> --port <port>`. */
export function childArgs(paths: ChildPaths, frontPort: number): string[] {
  return [paths.cliBin, 'serve', '--source', paths.clientTs, '--port', String(frontPort)];
}

/**
 * The whole environment of the child, built from named values only (never `process.env`, never spread from it):
 * the raised head limit, the three config values `client.ts` reads (`SOX_CONFIG_*`, re-serialised from the validated
 * config) and the three host values a store/CLI flavor needs. Anything else is deliberately absent.
 */
export function childEnv(config: LauncherConfig, host: HostValues): Record<string, string> {
  return {
    NODE_OPTIONS: `--max-http-header-size=${MAX_HEADER_SIZE}`,
    SOX_CONFIG_SOURCES: config.sourcesJson,
    SOX_CONFIG_IDLE_RELEASE_MS: String(config.idleReleaseMs),
    SOX_CONFIG_QUERY_TIMEOUT_MS: String(config.queryTimeoutMs),
    PATH: host.path,
    HOME: host.home,
    TMPDIR: host.tmpdir,
  };
}

/** The slice of `ChildProcess` the launcher uses (so a spawn double is a small object, not a full ChildProcess). */
export interface ChildLike {
  readonly pid?: number | undefined;
  kill(signal?: NodeJS.Signals): boolean;
  once(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
  once(event: 'error', listener: (error: Error) => void): unknown;
}

export interface SpawnOptionsLike {
  readonly shell: false;
  readonly detached: false;
  readonly stdio: ['ignore', 'inherit', 'inherit'];
  readonly cwd: string;
  readonly env: Record<string, string>;
}

export type SpawnLike = (command: string, args: string[], options: SpawnOptionsLike) => ChildLike;

export const realSpawn: SpawnLike = (command, args, options) => spawn(command, args, options);

export function spawnApigen(spawnFn: SpawnLike, paths: ChildPaths, frontPort: number, env: Record<string, string>): ChildLike {
  return spawnFn(process.execPath, childArgs(paths, frontPort), {
    shell: false,
    detached: false,
    stdio: ['ignore', 'inherit', 'inherit'],
    cwd: paths.cwd,
    env,
  });
}

/** Extension root for a `client.ts` at `<root>/src/client.ts`. */
export function extensionRootOf(clientTs: string): string {
  return dirname(dirname(clientTs));
}
