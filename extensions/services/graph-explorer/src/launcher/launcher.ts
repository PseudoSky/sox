/**
 * The launcher (G-5): supervises one `apigen-cli serve` child behind a loopback listener.
 *
 * Startup order is part of the contract (`[inv:singleton]`, SPIKE-apigen.md (c)); each step is a dependency of the next:
 *   1. the listener is bound through `listenGuarded` - this IS the service lock: a launcher that loses it (`already-running`)
 *      exits 0 without reaping or spawning anything, so it can never kill the winner's apigen pair;
 *   2. only then are stale apigen processes of this `client.ts` pre-reaped (`reapBySource`);
 *   3. a free loopback port is picked and the child is spawned;
 *   4. `/_meta/health` reports `not-ready` until the front answers (`[inv:list-never-lies]`: each health request is a live probe).
 *
 * There is no in-process respawn loop: an unexpected child exit marks the service unhealthy (503), reaps what the child
 * left behind and exits non-zero so the supervisor's crash-loop machinery decides about a restart.
 */
import type { RequestListener, Server, ServerOptions } from 'node:http';
import { log } from '@adhd/sox-telemetry';
import { resolveShutdownSafetyNetMs } from '@adhd/sox-host-runtime';
import { listenGuarded } from '@adhd/sox-listen-guard';
import type { ListenOutcome } from '@adhd/sox-listen-guard';
import { MAX_HEADER_SIZE, childEnv, spawnApigen } from './child';
import type { ChildLike, ChildPaths, HostValues, SpawnLike } from './child';
import type { LauncherConfig } from './config';
import { createRequestHandler } from './handler';
import type { ProbeFront } from './front';
import { createStaticServer } from './static';

export interface LauncherTiming {
  /** Gap between readiness probes while the child starts. */
  readonly pollIntervalMs: number;
  /** Startup ceiling: tsx transpile on a loaded host takes several seconds (SPIKE-apigen.md (c): 60 s). */
  readonly startupTimeoutMs: number;
  /** Per-probe timeout. */
  readonly probeTimeoutMs: number;
  /** Cap on a single proxied exchange (the child enforces `query_timeout_ms`; this only catches a hung child). */
  readonly upstreamTimeoutMs: number;
}

export const DEFAULT_TIMING: LauncherTiming = {
  pollIntervalMs: 250,
  startupTimeoutMs: 60_000,
  probeTimeoutMs: 2_000,
  upstreamTimeoutMs: 60_000,
};

export interface LauncherDeps {
  readonly paths: ChildPaths & { readonly webRoot?: string | undefined };
  readonly host: HostValues;
  readonly spawn: SpawnLike;
  /** Binds `server` on loopback `port`; the production binding is `listenGuarded`. */
  readonly bind: (server: Server, port: number) => Promise<ListenOutcome>;
  /** Kills stale apigen processes whose argv carries `token` (`reapBySource` in production). */
  readonly reap: (token: string) => Promise<unknown>;
  readonly pickPort: () => Promise<number>;
  readonly createServer: (options: ServerOptions, handler: RequestListener) => Server;
  readonly probe: ProbeFront;
  readonly exit: (code: number) => void;
  readonly timing: LauncherTiming;
}

export type StartResult =
  | { readonly kind: 'listening'; readonly frontPort: number }
  | { readonly kind: 'already-running' }
  | { readonly kind: 'failed'; readonly reason: string };

export interface Launcher {
  start(): Promise<StartResult>;
  /** Graceful stop (SIGTERM path): close the listener, SIGTERM then SIGKILL the child, reap, exit 0. Idempotent. */
  stop(): Promise<void>;
  /** Resolves true once the front has answered a health probe, false if the launcher failed or stopped first. */
  whenReady(): Promise<boolean>;
  readonly server: Server;
}

export const productionBind = (server: Server, port: number): Promise<ListenOutcome> => listenGuarded(server, { host: '127.0.0.1', port });

export function createLauncher(config: LauncherConfig, deps: LauncherDeps): Launcher {
  let frontPort: number | undefined;
  let child: ChildLike | undefined;
  let failed = false;
  let stopping = false;
  let childExited = false;
  let resolveReady: (ready: boolean) => void = () => undefined;
  const readyPromise = new Promise<boolean>((resolve) => (resolveReady = resolve));
  let stopPromise: Promise<void> | undefined;
  let childExit: Promise<void> | undefined;

  const handler = createRequestHandler({
    port: config.port,
    frontPort: () => frontPort,
    failed: () => failed,
    probe: (p) => deps.probe(p, deps.timing.probeTimeoutMs),
    static: createStaticServer(deps.paths.webRoot),
    upstreamTimeoutMs: deps.timing.upstreamTimeoutMs,
  });
  const server = deps.createServer({ maxHeaderSize: MAX_HEADER_SIZE }, handler);

  const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

  async function reapQuietly(why: string): Promise<void> {
    try {
      await deps.reap(deps.paths.clientTs);
    } catch (error) {
      log.error('graph-explorer.launcher.reap_failed', { why, token: deps.paths.clientTs, error: String(error) });
    }
  }

  function closeListener(): void {
    server.close();
    server.closeAllConnections();
  }

  /** SIGTERM the child, SIGKILL it a safety margin before the supervisor's own grace runs out (spec 8.1a), and wait for it. */
  async function terminateChild(): Promise<void> {
    if (child === undefined || childExited) return;
    child.kill('SIGTERM');
    const killTimer = setTimeout(() => {
      log.warn('graph-explorer.launcher.child_sigkill', { stopTimeoutMs: config.stopTimeoutMs });
      child?.kill('SIGKILL');
    }, resolveShutdownSafetyNetMs(config.stopTimeoutMs));
    try {
      await childExit;
    } finally {
      clearTimeout(killTimer);
    }
  }

  /**
   * A requested stop closes the listener first (nothing new is accepted while the child winds down). A failure keeps it
   * open through the cleanup so `/_meta/health` keeps answering 503 `unhealthy` until the moment of exit.
   */
  async function shutDown(exitCode: number): Promise<void> {
    if (exitCode === 0) closeListener();
    await terminateChild();
    await reapQuietly('shutdown');
    if (exitCode !== 0) closeListener();
    resolveReady(false);
    deps.exit(exitCode);
  }

  function stop(): Promise<void> {
    if (stopPromise === undefined) {
      stopping = true;
      stopPromise = shutDown(0);
    }
    return stopPromise;
  }

  /** Unexpected child exit, spawn error or startup timeout: unhealthy first (so health says 503), then clean up and exit non-zero. */
  function fail(reason: string): Promise<void> {
    if (stopPromise === undefined && !failed) {
      failed = true;
      log.error('graph-explorer.launcher.failed', { reason });
      stopping = true;
      stopPromise = shutDown(1);
    }
    return stopPromise ?? Promise.resolve();
  }

  async function awaitReady(): Promise<void> {
    const deadline = Date.now() + deps.timing.startupTimeoutMs;
    while (!stopping && !failed) {
      const result = await deps.probe(frontPort as number, deps.timing.probeTimeoutMs);
      if (result.ok) {
        log.info('graph-explorer.launcher.ready', { port: config.port, frontPort });
        resolveReady(true);
        return;
      }
      if (Date.now() > deadline) {
        await fail(`the apigen front was not ready within ${deps.timing.startupTimeoutMs} ms: ${result.reason}`);
        return;
      }
      await sleep(deps.timing.pollIntervalMs);
    }
  }

  async function start(): Promise<StartResult> {
    const outcome = await deps.bind(server, config.port);
    if (!outcome.ok) {
      if (outcome.disposition === 'already-running') {
        log.info('graph-explorer.launcher.already_running', { port: config.port });
        deps.exit(0);
        return { kind: 'already-running' };
      }
      const reason = `could not bind 127.0.0.1:${config.port} (${outcome.disposition})`;
      log.error('graph-explorer.launcher.bind_failed', { port: config.port, disposition: outcome.disposition });
      deps.exit(1);
      return { kind: 'failed', reason };
    }
    await reapQuietly('startup');
    try {
      frontPort = await deps.pickPort();
      child = spawnApigen(deps.spawn, deps.paths, frontPort, childEnv(config, deps.host));
    } catch (error) {
      const reason = `could not start the apigen child: ${String(error)}`;
      await fail(reason);
      return { kind: 'failed', reason };
    }
    const spawned = child;
    childExit = new Promise<void>((done) => {
      spawned.once('exit', (code, signal) => {
        childExited = true;
        done();
        if (!stopping) void fail(`the apigen child exited unexpectedly (code ${String(code)}, signal ${String(signal)})`);
      });
      spawned.once('error', (error) => {
        childExited = true;
        done();
        if (!stopping) void fail(`the apigen child failed: ${String(error)}`);
      });
    });
    void awaitReady().catch((error: unknown) => log.error('graph-explorer.launcher.ready_loop_failed', { error: String(error) }));
    return { kind: 'listening', frontPort };
  }

  return { start, stop, whenReady: () => readyPromise, server };
}
