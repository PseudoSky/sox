/**
 * Test doubles for the launcher: a controllable apigen "front" (a real loopback http server standing in for the child's
 * port), a spawn double, and a one-call builder. Nothing here touches a store, a real child or a third-party host.
 */
import { EventEmitter } from 'node:events';
import http from 'node:http';
import net from 'node:net';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { log } from '@adhd/sox-telemetry';
import type { ListenOutcome } from '@adhd/sox-listen-guard';
import type { ChildLike, SpawnLike, SpawnOptionsLike } from '../../src/launcher/child';
import { readLauncherConfig } from '../../src/launcher/config';
import type { LauncherConfig, LauncherEnv } from '../../src/launcher/config';
import { probeFrontHealth } from '../../src/launcher/front';
import { createLauncher, productionBind } from '../../src/launcher/launcher';
import type { Launcher, LauncherDeps, LauncherTiming } from '../../src/launcher/launcher';

export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address() as net.AddressInfo;
      s.close(() => resolve(port));
    });
  });
}

export interface FrontRequest {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
}

export type FrontHandler = (req: http.IncomingMessage, res: http.ServerResponse) => void;

/** A fake apigen front: records every request it receives and answers with `handler` (health answers `ok` by default). */
export class FakeFront {
  readonly requests: FrontRequest[] = [];
  server: http.Server | undefined;
  port = 0;
  handler: FrontHandler = (_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"ok":true}');
  };
  health: { status: number; body: string } = { status: 200, body: JSON.stringify({ status: 'ok', hosts: { 'fake-client': 'ready' } }) };

  constructor(reservedPort?: number) {
    if (reservedPort !== undefined) this.port = reservedPort;
  }

  async start(): Promise<void> {
    if (this.port === 0) this.port = await freePort();
    this.server = http.createServer({ maxHeaderSize: 256 * 1024 }, (req, res) => {
      this.requests.push({ method: req.method ?? '', url: req.url ?? '', headers: req.headers });
      if (req.url === '/_meta/health') {
        res.writeHead(this.health.status, { 'content-type': 'application/json' });
        res.end(this.health.body);
        return;
      }
      this.handler(req, res);
    });
    await new Promise<void>((resolve, reject) => {
      this.server?.once('error', reject);
      this.server?.listen(this.port, '127.0.0.1', resolve);
    });
  }

  async stop(): Promise<void> {
    const s = this.server;
    this.server = undefined;
    if (s === undefined) return;
    s.closeAllConnections();
    await new Promise<void>((resolve) => s.close(() => resolve()));
  }

  /** Requests other than the health probe. */
  get apiRequests(): FrontRequest[] {
    return this.requests.filter((r) => r.url !== '/_meta/health');
  }
}

export class FakeChild extends EventEmitter implements ChildLike {
  readonly pid = 424242;
  readonly kills: Array<{ signal: NodeJS.Signals | undefined; at: number }> = [];
  /** When true the child exits as soon as it is sent SIGTERM; otherwise only SIGKILL ends it. */
  exitOnSigterm = true;

  kill(signal?: NodeJS.Signals): boolean {
    this.kills.push({ signal, at: performance.now() });
    if (signal === 'SIGKILL' || (signal === 'SIGTERM' && this.exitOnSigterm)) queueMicrotask(() => this.emit('exit', null, signal ?? null));
    return true;
  }
}

export interface SpawnCall {
  command: string;
  args: string[];
  options: SpawnOptionsLike;
}

export interface Harness {
  launcher: Launcher;
  config: LauncherConfig;
  port: number;
  front: FakeFront;
  child: FakeChild;
  spawns: SpawnCall[];
  reaps: string[];
  exits: number[];
  /** Ordered log of the launcher's side effects: `listen`, `reap`, `pickPort`, `spawn`. */
  order: string[];
  createServerOptions: http.ServerOptions[];
  webRoot: string;
  deps: LauncherDeps;
  /** Resolves true once `exit` has been called. */
  exited: Promise<number>;
  cleanup(): Promise<void>;
}

export const FAST_TIMING: LauncherTiming = { pollIntervalMs: 10, startupTimeoutMs: 3_000, probeTimeoutMs: 500, upstreamTimeoutMs: 2_000 };

export interface HarnessOptions {
  env?: LauncherEnv;
  timing?: Partial<LauncherTiming>;
  /** Start the fake front before the launcher (default true). */
  frontUp?: boolean;
  /** Override the `bind` dep (default: the production `listenGuarded` binding on a free port). */
  bind?: LauncherDeps['bind'];
  reap?: LauncherDeps['reap'];
  port?: number;
}

/** Builds a launcher over a free loopback port, a fake front and a spawn double; `start()` is left to the caller. */
export async function makeHarness(options: HarnessOptions = {}): Promise<Harness> {
  const port = options.port ?? (await freePort());
  const config = readLauncherConfig({ SOX_CONFIG_PORT: String(port), ...(options.env ?? {}) });
  const front = new FakeFront(await freePort());
  if (options.frontUp !== false) await front.start();
  const child = new FakeChild();
  const spawns: SpawnCall[] = [];
  const reaps: string[] = [];
  const exits: number[] = [];
  const order: string[] = [];
  const createServerOptions: http.ServerOptions[] = [];
  const webRoot = mkdtempSync(join(tmpdir(), 'graph-explorer-web-'));
  mkdirSync(join(webRoot, 'assets'));
  writeFileSync(join(webRoot, 'index.html'), '<!doctype html><title>explorer</title>');
  writeFileSync(join(webRoot, 'assets', 'app.abc123.js'), 'console.log(1);');
  let resolveExit: (code: number) => void = () => undefined;
  const exited = new Promise<number>((resolve) => (resolveExit = resolve));
  const spawn: SpawnLike = (command, args, spawnOptions) => {
    order.push('spawn');
    spawns.push({ command, args, options: spawnOptions });
    return child;
  };
  const deps: LauncherDeps = {
    paths: { cliBin: '/fake/apigen-cli/index.js', clientTs: '/fake/ext/src/client.ts', cwd: '/fake/ext', webRoot },
    host: { path: '/fake/bin:/usr/bin', home: '/fake/home', tmpdir: '/fake/tmp' },
    spawn,
    bind: async (server, p): Promise<ListenOutcome> => {
      order.push('listen');
      return (options.bind ?? productionBind)(server, p);
    },
    reap: async (token) => {
      order.push('reap');
      reaps.push(token);
      await options.reap?.(token);
    },
    pickPort: async () => {
      order.push('pickPort');
      return front.port;
    },
    createServer: (serverOptions, handler) => {
      createServerOptions.push(serverOptions);
      return http.createServer(serverOptions, handler);
    },
    probe: probeFrontHealth,
    exit: (code) => {
      exits.push(code);
      resolveExit(code);
    },
    timing: { ...FAST_TIMING, ...(options.timing ?? {}) },
  };
  const launcher = createLauncher(config, deps);
  return {
    launcher,
    config,
    port,
    front,
    child,
    spawns,
    reaps,
    exits,
    order,
    createServerOptions,
    webRoot,
    deps,
    exited,
    async cleanup() {
      await launcher.stop().catch((error: unknown) => log.debug('graph-explorer.test.cleanup_stop_failed', { error: String(error) }));
      await front.stop();
    },
  };
}

export interface Reply {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
  text: string;
  json: unknown;
}

/** One request with full control of method, path and headers (Host included). */
export function send(port: number, method: string, path: string, headers: Record<string, string> = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path, headers: { host: `127.0.0.1:${port}`, ...headers } }, (res) => {
      const chunks: Buffer[] = [];
      res.once('error', reject); // the connection was cut mid-body
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => {
        const body = Buffer.concat(chunks);
        const text = body.toString('utf8');
        let json: unknown;
        try {
          json = JSON.parse(text);
        } catch (error) {
          json = undefined; // static and framework bodies are not always JSON; assertions say which ones must be
          log.debug('graph-explorer.test.non_json_body', { path, status: res.statusCode ?? 0, error: String(error) });
        }
        resolve({ status: res.statusCode ?? 0, headers: res.headers, body, text, json });
      });
    });
    req.once('error', reject);
    req.end();
  });
}

/** An HTTP/1.0 request without any Host header (Node's server answers a Host-less HTTP/1.1 request with its own 400). */
export function sendWithoutHost(port: number, path: string): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    let raw = '';
    socket.setEncoding('utf8');
    socket.on('data', (d: string) => (raw += d));
    socket.once('error', reject);
    socket.once('close', () => {
      const status = Number(/^HTTP\/1\.\d (\d{3})/.exec(raw)?.[1] ?? 0);
      resolve({ status, text: raw.slice(raw.indexOf('\r\n\r\n') + 4) });
    });
    socket.write(`GET ${path} HTTP/1.0\r\n\r\n`);
  });
}
