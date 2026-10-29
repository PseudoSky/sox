/**
 * Failure mode guarded: the launcher breaks the service-lifecycle invariants - it binds more than loopback, kills the
 * singleton winner's apigen pair, spawns the child with the wrong argv/options/environment, respawns in-process, reports
 * itself healthy after the child died, or leaves a child (or the SIGKILL race with the supervisor) behind on SIGTERM.
 * Tier: S (real launcher over real loopback sockets; `child_process.spawn`, the reaper and the process exit are doubles;
 * the apigen "front" is a recording loopback server).
 * Gap statement: a double cannot show that a real `apigen-cli serve` + its `run` child die with the launcher or that the
 * raised head limit reaches the grandchild. `launcher.e2e.spec.ts` (tier P) does both against real processes; the
 * supervisor-side `detached` spawn and `kill -9` of a launcher are held by `process-shape.e2e.spec.ts` and G-12.
 * Cites: item 29965fde (G-5), AC-G28, AC-G73, AC-G85, AC-G86 and the "launcher process shape" paragraph (reapBySource after the
 * lock, explicit env object, maxHeaderSize); docs/spec/service-lifecycle.md [inv:singleton], [inv:list-never-lies], 8.1a.
 * Tags: lifecycle, concurrency
 *
 * Red records (seeded fault -> `npx nx test graph-explorer` exit 1 -> `git restore` -> exit 0; first failing assertion named): drop maxHeaderSize from the listener options -> "the listener options carry maxHeaderSize ..." and the e2e "200 ids of 40 characters"; reap before the bind -> "a second instance on the same port ... neither reaps nor spawns"; drop the Host check -> "every disallowed Host gets 403 ..."; forward non-GET -> "DELETE /api/** answers 405 ..."; drop the "+ sep" traversal guard -> "path traversal never leaves the web root ..."; SIGKILL at the full stop_timeout_ms -> "a child that ignores SIGTERM is SIGKILLed ... minus the safety margin"; ignore an unexpected child exit -> "an unexpected child exit: health is 503 unhealthy first ..."; spread process.env into the child env -> "the env argument is exactly the explicit object" and the AC-G36 source scans.
 *
 * Light risk map:
 *   AC-G28 -> a bind address other than 127.0.0.1; a launcher that lost the lock still reaping/spawning/exiting non-zero.
 *   AC-G85 -> argv/options differ from the spike's shape; `process.env` handed to the child; no maxHeaderSize; an in-process respawn; health 200 after a child exit.
 *   AC-G73 -> the listener left open; no SIGTERM; SIGKILL at the supervisor's own deadline instead of the margin; no final reap; non-zero exit on a requested stop.
 *   AC-G86 -> a write operation exported by client.ts; a non-GET path in the generated OpenAPI.
 */
import { readFileSync } from 'node:fs';
import net from 'node:net';
import { join, resolve } from 'node:path';
import { resolveShutdownSafetyNetMs } from '@adhd/sox-host-runtime';
import { listenGuarded } from '@adhd/sox-listen-guard';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as client from '../src/client';
import { MAX_HEADER_SIZE } from '../src/launcher/child';
import { createLauncher } from '../src/launcher/launcher';
import { makeHarness, send } from './helpers/launcher-harness';
import type { Harness } from './helpers/launcher-harness';

vi.mock('@adhd/sox-listen-guard', async (importOriginal) => {
  const original = await importOriginal<typeof import('@adhd/sox-listen-guard')>();
  return { ...original, listenGuarded: vi.fn(original.listenGuarded) };
});
vi.setConfig({ testTimeout: 20_000, hookTimeout: 20_000 });

const ID = '29965fde';
const EXT = resolve(__dirname, '..');
const harnesses: Harness[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(harnesses.splice(0).map((x) => x.cleanup()));
});

async function make(options: Parameters<typeof makeHarness>[0] = {}): Promise<Harness> {
  const harness = await makeHarness(options);
  harnesses.push(harness);
  return harness;
}
async function ready(options: Parameters<typeof makeHarness>[0] = {}): Promise<Harness> {
  const harness = await make(options);
  await harness.launcher.start();
  expect(await harness.launcher.whenReady()).toBe(true);
  return harness;
}
const connectError = (host: string, port: number): Promise<string> =>
  new Promise((resolveOutcome) => {
    const s = net.connect({ host, port, timeout: 1000 });
    s.once('connect', () => {
      s.destroy();
      resolveOutcome('CONNECTED');
    });
    s.once('timeout', () => {
      s.destroy();
      resolveOutcome('TIMEOUT');
    });
    s.once('error', (e: NodeJS.ErrnoException) => resolveOutcome(e.code ?? 'ERROR'));
  });
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

describe(`${ID} AC-G28: loopback-only, through listenGuarded, singleton by the bind`, () => {
  it('binds 127.0.0.1 only: the listener address is IPv4 loopback and ::1 / the wildcard are refused', async () => {
    const h = await ready();
    expect(listenGuarded).toHaveBeenCalledWith(h.launcher.server, { host: '127.0.0.1', port: h.port });
    expect(h.launcher.server.address()).toMatchObject({ address: '127.0.0.1', family: 'IPv4', port: h.port });
    expect(await connectError('::1', h.port)).toBe('ECONNREFUSED');
  });

  it('there is no bind-address setting: config has no such key and a SOX_CONFIG_BIND_ADDRESS value changes nothing', async () => {
    const h = await make({ env: { SOX_CONFIG_BIND_ADDRESS: '0.0.0.0' } as never });
    expect(Object.keys(h.config).sort()).toEqual(['idleReleaseMs', 'port', 'queryTimeoutMs', 'sourcesJson', 'stopTimeoutMs']);
    await h.launcher.start();
    expect(listenGuarded).toHaveBeenLastCalledWith(expect.anything(), { host: '127.0.0.1', port: h.port });
  });

  it('a second instance on the same port reports already-running, exits 0, and neither reaps nor spawns (the winner\'s pair is safe)', async () => {
    const first = await ready();
    const second = await make({ port: first.port });
    const result = await second.launcher.start();
    expect(result).toEqual({ kind: 'already-running' });
    expect(second.exits).toEqual([0]);
    expect(second.order).toEqual(['listen']); // no reap, no pickPort, no spawn
    expect(second.reaps).toEqual([]);
    expect(second.spawns).toEqual([]);
    expect(first.exits).toEqual([]); // the winner is untouched
    expect((await send(first.port, 'GET', '/_meta/health')).status).toBe(200);
  });

  it('a bind failure that is not "already running" exits non-zero and spawns nothing', async () => {
    const h = await make({ bind: async () => ({ ok: false, disposition: 'permission-denied' } as never) });
    const result = await h.launcher.start();
    expect(result.kind).toBe('failed');
    expect(h.exits).toEqual([1]);
    expect(h.spawns).toEqual([]);
    expect(h.reaps).toEqual([]);
  });
});

describe(`${ID} AC-G85 and the process shape: spawn argv/options/env, order, header limit, no respawn`, () => {
  it('startup order is listen, then reapBySource(<client.ts>), then a free port, then spawn', async () => {
    const h = await ready();
    expect(h.order).toEqual(['listen', 'reap', 'pickPort', 'spawn']);
    expect(h.reaps).toEqual(['/fake/ext/src/client.ts']);
  });

  it('spawns [process.execPath, <apigen-cli bin>, serve, --source, <client.ts>, --port, <front port>] with shell:false, detached:false', async () => {
    const h = await ready();
    expect(h.spawns).toHaveLength(1);
    const call = h.spawns[0];
    expect(call?.command).toBe(process.execPath);
    expect(call?.args).toEqual(['/fake/apigen-cli/index.js', 'serve', '--source', '/fake/ext/src/client.ts', '--port', String(h.front.port)]);
    expect(call?.options).toMatchObject({ shell: false, detached: false, cwd: '/fake/ext', stdio: ['ignore', 'inherit', 'inherit'] });
    expect(h.reaps[0]).toBe(call?.args[3]); // the reap token IS the --source value
  });

  it('the env argument is exactly the explicit object: raised head limit, the three SOX_CONFIG_* values, and named host values', async () => {
    vi.stubEnv('GRAPH_EXPLORER_SENTINEL', 'leak');
    vi.stubEnv('SOX_CONFIG_SOURCES', '[{"id":"ambient","flavor":"gitnexus"}]'); // ambient config must not reach the child either
    const sources = [{ id: 'mem', label: 'Memory', flavor: 'graph-store', dbPath: '/db/memory.db' }, { id: 'code', flavor: 'gitnexus', repo: 'sox' }];
    const h = await ready({ env: { SOX_CONFIG_SOURCES: JSON.stringify(sources), SOX_CONFIG_IDLE_RELEASE_MS: '1500', SOX_CONFIG_QUERY_TIMEOUT_MS: '250' } });
    const env = h.spawns[0]?.options.env;
    expect(env).toEqual({
      NODE_OPTIONS: `--max-http-header-size=${MAX_HEADER_SIZE}`,
      SOX_CONFIG_SOURCES: JSON.stringify(sources),
      SOX_CONFIG_IDLE_RELEASE_MS: '1500',
      SOX_CONFIG_QUERY_TIMEOUT_MS: '250',
      PATH: '/fake/bin:/usr/bin',
      HOME: '/fake/home',
      TMPDIR: '/fake/tmp',
    });
    expect(env).not.toBe(process.env);
    expect(Object.keys(env ?? {})).not.toContain('GRAPH_EXPLORER_SENTINEL');
  });

  it('the listener options carry maxHeaderSize, and a head over the 16 KiB default reaches the child instead of a 431', async () => {
    const h = await ready();
    expect(h.createServerOptions).toEqual([{ maxHeaderSize: MAX_HEADER_SIZE }]);
    expect(MAX_HEADER_SIZE).toBeGreaterThan(200 * 41 * 2 + 1024); // the full 200-ids-per-side budget at 40 characters, comma-joined
    const ids = Array.from({ length: 200 }, (_, i) => `n${String(i).padStart(39, '0')}` /* 40 characters */).join(',');
    const r = await send(h.port, 'GET', `/api/x/get-edges-between?sourceId=fake&fromIds=${ids}&toIds=${ids}`);
    expect(r.status).toBe(200);
    expect(h.front.apiRequests[0]?.url.length).toBeGreaterThan(16_384);
  });

  it('an unexpected child exit: health is 503 unhealthy first, then the launcher exits non-zero, and the child is not respawned', async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => (release = r));
    let calls = 0;
    const h = await ready({ reap: async () => (++calls > 1 ? gate : undefined) });
    h.child.emit('exit', 137, null);
    await vi.waitFor(async () => expect((await send(h.port, 'GET', '/_meta/health')).status).toBe(503), { timeout: 5_000 });
    const health = await send(h.port, 'GET', '/_meta/health');
    expect(health.json).toMatchObject({ status: 'unhealthy' });
    expect((await send(h.port, 'GET', '/api/x/get-schema')).status).toBe(500); // nothing is proxied to a dead child
    expect(h.exits).toEqual([]); // still cleaning up
    release();
    expect(await h.exited).toBe(1);
    await sleep(150);
    expect(h.spawns).toHaveLength(1); // no in-process respawn loop
    expect(h.reaps).toHaveLength(2); // startup pre-reap + the orphan sweep on failure
    expect(h.child.kills).toEqual([]); // it was already dead
  });

  it('a spawn error event is an unexpected exit too (non-zero)', async () => {
    const h = await ready();
    h.child.emit('error', Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }));
    expect(await h.exited).toBe(1);
    expect(h.spawns).toHaveLength(1);
  });

  it('a spawn that throws synchronously fails startup with exit 1', async () => {
    const broken = await make({ frontUp: false });
    const launcher = createLauncher(broken.config, {
      ...broken.deps,
      spawn: () => {
        throw new Error('EAGAIN');
      },
    });
    expect(await launcher.start()).toMatchObject({ kind: 'failed' });
    expect(await broken.exited).toBe(1);
  });

  it('a front that never becomes ready within the startup ceiling terminates the child and exits non-zero', async () => {
    const h = await make({ frontUp: false, timing: { startupTimeoutMs: 120, pollIntervalMs: 10 } });
    await h.launcher.start();
    expect(await h.exited).toBe(1);
    expect(h.child.kills.map((k) => k.signal)).toEqual(['SIGTERM']);
    expect(await h.launcher.whenReady()).toBe(false);
  });
});

describe(`${ID} AC-G73: SIGTERM stops the listener and the child, with the supervisor's margin`, () => {
  it('stop(): the listener is closed, the child gets SIGTERM, a final reap runs, and the exit code is 0', async () => {
    const h = await ready();
    await h.launcher.stop();
    expect(h.launcher.server.listening).toBe(false);
    expect(await connectError('127.0.0.1', h.port)).toBe('ECONNREFUSED');
    expect(h.child.kills.map((k) => k.signal)).toEqual(['SIGTERM']);
    expect(h.reaps).toEqual(['/fake/ext/src/client.ts', '/fake/ext/src/client.ts']);
    expect(h.exits).toEqual([0]);
  });

  it('a child that ignores SIGTERM is SIGKILLed at stop_timeout_ms minus the safety margin, not at stop_timeout_ms', async () => {
    const stopTimeoutMs = 1500;
    const h = await ready({ env: { SOX_CONFIG_STOP_TIMEOUT_MS: String(stopTimeoutMs) } });
    h.child.exitOnSigterm = false;
    const expected = resolveShutdownSafetyNetMs(stopTimeoutMs);
    expect(expected).toBeLessThan(stopTimeoutMs);
    await h.launcher.stop();
    const [term, kill] = h.child.kills;
    expect([term?.signal, kill?.signal]).toEqual(['SIGTERM', 'SIGKILL']);
    const gap = (kill?.at ?? 0) - (term?.at ?? 0);
    expect(gap).toBeGreaterThanOrEqual(expected - 25);
    expect(gap).toBeLessThan(stopTimeoutMs);
    expect(h.exits).toEqual([0]);
  });

  it('a child that exits on SIGTERM is never SIGKILLed, even after the margin would have elapsed', async () => {
    const h = await ready({ env: { SOX_CONFIG_STOP_TIMEOUT_MS: '1100' } });
    await h.launcher.stop();
    await sleep(250);
    expect(h.child.kills.map((k) => k.signal)).toEqual(['SIGTERM']);
  });

  it('stop() is idempotent: two calls, one SIGTERM, one exit', async () => {
    const h = await ready();
    await Promise.all([h.launcher.stop(), h.launcher.stop()]);
    expect(h.child.kills).toHaveLength(1);
    expect(h.exits).toEqual([0]);
  });

  it('a requested stop is not an "unexpected exit": the child exit during stop does not turn the exit code non-zero', async () => {
    const h = await ready();
    await h.launcher.stop();
    expect(h.exits).toEqual([0]);
    expect(h.spawns).toHaveLength(1);
  });
});

describe(`${ID} AC-G86: read-only by construction`, () => {
  const READ_ONLY_NAMES = ['listSources', 'getSchema', 'getOverview', 'getNode', 'getNeighbourhood', 'getCommunityMembers', 'getEdgesBetween', 'listNodes', 'searchNodes'];

  it('client.ts exports exactly the nine read operations and no write-shaped name', () => {
    expect(Object.keys(client).sort()).toEqual([...READ_ONLY_NAMES].sort());
    expect(Object.keys(client).filter((n) => /^(create|add|insert|update|upsert|set|put|post|write|save|delete|remove|drop|merge|patch|clear|reset|execute|run|exec)/i.test(n))).toEqual([]);
  });

  it('the generated OpenAPI contains only GET operations (nothing the launcher would have to refuse is even described)', () => {
    const doc = JSON.parse(readFileSync(join(EXT, 'src', 'generated', 'openapi.json'), 'utf8')) as { paths: Record<string, Record<string, unknown>> };
    const verbs = Object.values(doc.paths).flatMap((p) => Object.keys(p));
    expect(verbs.length).toBe(9);
    expect([...new Set(verbs)]).toEqual(['get']);
  });
});
