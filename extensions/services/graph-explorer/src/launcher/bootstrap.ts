/**
 * Composition of a launcher from the five `SOX_CONFIG_*` values and the platform. `main.ts` is the only caller that
 * passes the real platform (and the only file that reads the process environment); a spec passes doubles.
 * A startup error (bad config, unknown flavor, `client.ts` missing) throws here, before anything is bound or spawned.
 */
import type { RequestListener, Server, ServerOptions } from 'node:http';
import type { HostValues, SpawnLike } from './child';
import { readLauncherConfig } from './config';
import type { LauncherEnv } from './config';
import { createLauncher } from './launcher';
import type { Launcher, LauncherTiming } from './launcher';
import type { ProbeFront } from './front';
import { resolvePaths } from './paths';
import type { ListenOutcome } from '@adhd/sox-listen-guard';

export interface Platform {
  /** Directory of the running launcher module (`__dirname`). */
  readonly moduleDir: string;
  readonly resolveCli: () => string;
  readonly host: HostValues;
  readonly spawn: SpawnLike;
  readonly bind: (server: Server, port: number) => Promise<ListenOutcome>;
  readonly reap: (token: string) => Promise<unknown>;
  readonly pickPort: () => Promise<number>;
  readonly createServer: (options: ServerOptions, handler: RequestListener) => Server;
  readonly probe: ProbeFront;
  readonly exit: (code: number) => void;
  readonly timing: LauncherTiming;
}

export function buildLauncher(env: LauncherEnv, platform: Platform): Launcher {
  const config = readLauncherConfig(env);
  const paths = resolvePaths(platform.moduleDir, platform.resolveCli);
  return createLauncher(config, {
    paths,
    host: platform.host,
    spawn: platform.spawn,
    bind: platform.bind,
    reap: platform.reap,
    pickPort: platform.pickPort,
    createServer: platform.createServer,
    probe: platform.probe,
    exit: platform.exit,
    timing: platform.timing,
  });
}
