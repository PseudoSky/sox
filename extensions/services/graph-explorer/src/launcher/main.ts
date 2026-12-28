/**
 * Service entrypoint: the only place the launcher touches the process (signals, exit, the host environment, the real
 * `spawn`/`listenGuarded`/`reapBySource`). Composition lives in `bootstrap.ts`; everything else takes injected dependencies.
 *
 * `SOX_CONFIG_*` is the single sanctioned input channel (ADR-0013 D5, AC-G36): each key is read by name below and nothing
 * else is read from the process environment. The child gets an explicit env object (`child.ts`), never this process's.
 */
import http from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { initTelemetry, log } from '@adhd/sox-telemetry';
import { buildLauncher } from './bootstrap';
import { realSpawn } from './child';
import { probeFrontHealth } from './front';
import { DEFAULT_TIMING, productionBind } from './launcher';
import type { Launcher } from './launcher';
import { cliBinOf } from './paths';
import { derivedPath, pickLoopbackPort } from './platform';
import { reapApigen } from './reap';

export async function main(): Promise<Launcher> {
  initTelemetry({ service: 'graph-explorer', role: 'live-service' });
  let launcher: Launcher;
  const resolveCli = (): string => require.resolve('@adhd/apigen-cli/package.json');
  try {
    launcher = buildLauncher(
      {
        SOX_CONFIG_PORT: process.env['SOX_CONFIG_PORT'],
        SOX_CONFIG_IDLE_RELEASE_MS: process.env['SOX_CONFIG_IDLE_RELEASE_MS'],
        SOX_CONFIG_QUERY_TIMEOUT_MS: process.env['SOX_CONFIG_QUERY_TIMEOUT_MS'],
        SOX_CONFIG_SOURCES: process.env['SOX_CONFIG_SOURCES'],
        SOX_CONFIG_STOP_TIMEOUT_MS: process.env['SOX_CONFIG_STOP_TIMEOUT_MS'],
      },
      {
        moduleDir: __dirname,
        resolveCli,
        host: { path: derivedPath(), home: homedir(), tmpdir: tmpdir() },
        spawn: realSpawn,
        bind: productionBind,
        reap: (clientTs) => reapApigen({ cliBin: cliBinOf(resolveCli), clientTs }, { graceMs: 1_000, killWaitMs: 1_000 }),
        pickPort: pickLoopbackPort,
        createServer: (options, handler) => http.createServer(options, handler),
        probe: probeFrontHealth,
        exit: (code) => process.exit(code),
        timing: DEFAULT_TIMING,
      },
    );
  } catch (error) {
    // A startup error exits non-zero before anything is bound or spawned; the supervisor surfaces it (crash-loop cap).
    log.error('graph-explorer.launcher.startup_error', { error: String(error) });
    return process.exit(1);
  }
  const stop = (signal: string): void => {
    log.info('graph-explorer.launcher.signal', { signal });
    launcher.stop().catch((error: unknown) => {
      log.error('graph-explorer.launcher.stop_failed', { error: String(error) });
      process.exit(1);
    });
  };
  process.on('SIGTERM', () => stop('SIGTERM'));
  process.on('SIGINT', () => stop('SIGINT'));
  process.on('SIGHUP', () => stop('SIGHUP'));
  await launcher.start();
  return launcher;
}
