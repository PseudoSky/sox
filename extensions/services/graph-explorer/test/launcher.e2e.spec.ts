/**
 * Failure mode guarded: the launcher works against doubles but not against the real thing - the real `apigen-cli serve`
 * front is not reached through `/api`, a clamp or an error body changes on the way, the raised head limit does not
 * propagate to apigen's own processes, a second launcher disturbs the first one's pair, or SIGTERM leaves apigen behind.
 * Tier: P (the real launcher with the real `spawn`, `listenGuarded`, `reapBySource` and a real `apigen-cli serve` + `run`
 * child over `test/fixtures/launcher-client.ts`, i.e. the production `client.ts` over the deterministic fake flavor).
 * Gap statement: the launcher runs inside the test process rather than as a supervisor-spawned detached process group
 * leader, and over a fake source, not a store: the supervisor-side spawn and `kill -9` recovery are held by
 * `process-shape.e2e.spec.ts` and the live run by G-12 (AC-G73, AC-G56).
 * Cites: item 29965fde (G-5), AC-G34 ("verified through the proxy against a mock client.ts": the fixture is that mock client.ts,
 * served by the real apigen so query coercion is exercised, not simulated), AC-G35, AC-G32, AC-G29, AC-G28, AC-G85, AC-G73.
 * Tags: concurrency (real processes), lifecycle
 *
 * Fixture isolation: this file serves `launcher-client.ts`, not `served-client.ts`, so the launcher's startup
 * `reapBySource(<client.ts>)` can never reach the front `served.e2e.spec.ts` runs concurrently.
 *
 * Red records (seeded fault -> `npx nx test graph-explorer` exit 1 -> `git restore` -> exit 0; first failing assertion named): drop maxHeaderSize from the listener options -> "the listener options carry maxHeaderSize ..." and the e2e "200 ids of 40 characters"; reap before the bind -> "a second instance on the same port ... neither reaps nor spawns"; drop the Host check -> "every disallowed Host gets 403 ..."; forward non-GET -> "DELETE /api/** answers 405 ..."; drop the "+ sep" traversal guard -> "path traversal never leaves the web root ..."; SIGKILL at the full stop_timeout_ms -> "a child that ignores SIGTERM is SIGKILLed ... minus the safety margin"; ignore an unexpected child exit -> "an unexpected child exit: health is 503 unhealthy first ..."; spread process.env into the child env -> "the env argument is exactly the explicit object" and the AC-G36 source scans.
 *
 * Light risk map:
 *   AC-G34 -> the clamp lost in transit (`clamped` absent / not 2000); the proxy rewriting query strings.
 *   AC-G35 -> health 200 before the child compiled; a source reported ready that was never opened.
 *   AC-G32 -> a status or byte of any of the 9 apigen error bodies changed by the launcher.
 *   AC-G85 -> the child not started as `serve --source <client.ts> --port <p>` under the launcher; NODE_OPTIONS not reaching apigen (431).
 *   AC-G73 -> a front or run child alive after stop(); the listener still bound.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { reapBySource } from '@adhd/sox-host-runtime';
import { HARD_MAX_NODES } from '@adhd/sox-graph-source/wire';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { realSpawn } from '../src/launcher/child';
import { readLauncherConfig } from '../src/launcher/config';
import { probeFrontHealth } from '../src/launcher/front';
import { createLauncher, DEFAULT_TIMING, productionBind } from '../src/launcher/launcher';
import type { Launcher } from '../src/launcher/launcher';
import { derivedPath, pickLoopbackPort } from '../src/launcher/platform';
import { ERROR_CODE_LIST } from './helpers/fake-source';
import { freePort, send } from './helpers/launcher-harness';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });

const ID = '29965fde';
const EXT = resolve(__dirname, '..');
const FIXTURE = join(EXT, 'test', 'fixtures', 'launcher-client.ts');
const CLI_BIN = join(dirname(require.resolve('@adhd/apigen-cli/package.json')), 'index.js');
const PREFIX = '/launcher-client/launcher-client';
const q = (params: Record<string, string | number>): string => new URLSearchParams(Object.entries(params).map(([k, v]): [string, string] => [k, String(v)])).toString();

let launcher: Launcher;
let port = 0;
let frontPort = 0;
const exits: number[] = [];
let earlyHealth: { status: number; json: unknown } | undefined;
let webRoot = '';

function makeLauncher(listenPort: number, exitSink: number[]): Launcher {
  return createLauncher(readLauncherConfig({ SOX_CONFIG_PORT: String(listenPort) }), {
    paths: { cliBin: CLI_BIN, clientTs: FIXTURE, cwd: EXT, webRoot },
    host: { path: derivedPath(), home: homedir(), tmpdir: tmpdir() },
    spawn: realSpawn,
    bind: productionBind,
    reap: (token) => reapBySource(token, { graceMs: 500, killWaitMs: 500 }),
    pickPort: pickLoopbackPort,
    createServer: (options, handler) => http.createServer(options, handler),
    probe: probeFrontHealth,
    exit: (code) => void exitSink.push(code),
    timing: { ...DEFAULT_TIMING, startupTimeoutMs: 100_000 },
  });
}

/** Processes whose argv carries the fixture path (the serve front and its run child), from one `ps` scan. */
function servedProcesses(): Array<{ pid: number; ppid: number; args: string }> {
  const out = execFileSync('ps', ['-A', '-ww', '-o', 'pid=,ppid=,command='], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  return out
    .split('\n')
    .map((l) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(l))
    .filter((m): m is RegExpExecArray => m !== null && (m[3] ?? '').includes(FIXTURE))
    .map((m) => ({ pid: Number(m[1]), ppid: Number(m[2]), args: m[3] ?? '' }));
}

beforeAll(async () => {
  webRoot = mkdtempSync(join(tmpdir(), 'ge-e2e-web-'));
  writeFileSync(join(webRoot, 'index.html'), '<!doctype html><title>explorer</title>');
  port = await freePort();
  launcher = makeLauncher(port, exits);
  const started = await launcher.start();
  if (started.kind !== 'listening') throw new Error(`launcher did not start: ${JSON.stringify(started)}`);
  frontPort = started.frontPort;
  const early = await send(port, 'GET', '/_meta/health'); // the child is still compiling: tsx + ts-morph take seconds
  earlyHealth = { status: early.status, json: early.json };
  if (!(await launcher.whenReady())) throw new Error('the launcher never became ready');
});

afterAll(async () => {
  await launcher.stop();
  await reapBySource(FIXTURE, { graceMs: 500 });
});

describe(`${ID} AC-G35: health over the real front`, () => {
  it('is 503 not-ready while the child starts, then 200 ok listing the front\'s hosts', async () => {
    expect(earlyHealth?.status).toBe(503);
    expect(earlyHealth?.json).toMatchObject({ status: 'not-ready' });
    const r = await send(port, 'GET', '/_meta/health');
    expect(r.status).toBe(200);
    expect(r.json).toEqual({ status: 'ok', hosts: { 'launcher-client': 'ready' } });
  });

  it('an unopened source reports idle through the proxy, never ready (listSources opens no store)', async () => {
    const r = await send(port, 'GET', `/api${PREFIX}/list-sources`);
    expect(r.status).toBe(200);
    const sources = r.json as Array<{ id: string; health: { state: string } }>;
    expect(Array.isArray(sources)).toBe(true);
    expect(sources.length).toBeGreaterThan(0);
    expect(sources.map((s) => s.health.state)).not.toContain('ready');
    expect(sources.find((s) => s.id === 'fake')?.health.state).toBe('idle');
  });
});

describe(`${ID} AC-G34: maxNodes above ${HARD_MAX_NODES} is clamped and the response carries clamped (through the proxy)`, () => {
  it('maxNodes=5000 -> clamped { requestedMaxNodes: 5000, appliedMaxNodes: HARD_MAX_NODES }; at the cap -> not clamped', async () => {
    expect(HARD_MAX_NODES).toBe(2000);
    const over = await send(port, 'GET', `/api${PREFIX}/get-neighbourhood?${q({ sourceId: 'fake', nodeId: 'n1', depth: 2, maxNodes: 5000 })}`);
    expect(over.status).toBe(200);
    expect((over.json as { clamped?: unknown }).clamped).toEqual({ requestedMaxNodes: 5000, appliedMaxNodes: 2000 });
    expect((over.json as { truncated?: unknown }).truncated).toBe(true);
    const atCap = await send(port, 'GET', `/api${PREFIX}/get-neighbourhood?${q({ sourceId: 'fake', nodeId: 'n1', maxNodes: 2000 })}`);
    expect(atCap.status).toBe(200);
    expect((atCap.json as { clamped?: unknown }).clamped).toBeUndefined();
  });
});

describe(`${ID} AC-G32: all nine ErrorCodes arrive through the proxy byte-identical to the front's own answer`, () => {
  it.each(ERROR_CODE_LIST)('%s', async (code) => {
    const path = `${PREFIX}/get-schema?${q({ sourceId: `err-${code}` })}`;
    const viaLauncher = await send(port, 'GET', `/api${path}`);
    const direct = await send(frontPort, 'GET', path);
    expect(viaLauncher.status).toBe(direct.status);
    expect(viaLauncher.status).toBeGreaterThanOrEqual(400);
    expect(viaLauncher.body.equals(direct.body)).toBe(true);
    expect(viaLauncher.headers['content-type']).toBe(direct.headers['content-type']);
    expect(viaLauncher.json).toMatchObject({ details: { domainCode: code } });
  });
});

describe(`${ID} AC-G29 / AC-G30 over the real front`, () => {
  it('a non-GET is 405 from the launcher (the bare front would say 404) and the proxied GET still works', async () => {
    const path = `/api${PREFIX}/get-schema?${q({ sourceId: 'fake' })}`;
    expect((await send(frontPort, 'POST', `${PREFIX}/get-schema?sourceId=fake`)).status).toBe(404); // what serve alone does
    expect((await send(port, 'POST', path)).status).toBe(405);
    expect((await send(port, 'GET', path)).status).toBe(200);
  });

  it('a foreign Host is 403 although the bare front would answer 200 (serve checks nothing)', async () => {
    const path = `${PREFIX}/get-schema?sourceId=fake`;
    expect((await send(frontPort, 'GET', path, { host: 'evil.example' })).status).toBe(200);
    const r = await send(port, 'GET', `/api${path}`, { host: 'evil.example' });
    expect(r.status).toBe(403);
    expect(r.json).toMatchObject({ code: 'permission_denied', details: { domainCode: 'E_FORBIDDEN_HOST' } });
  });
});

describe(`${ID} AC-G85: the real child shape and the raised head limit`, () => {
  it('apigen runs as `serve --source <client.ts> --port <p>` directly under this launcher, with one run child', () => {
    const procs = servedProcesses();
    expect(procs).toHaveLength(2);
    const serve = procs.find((p) => p.args.includes(` serve --source ${FIXTURE} --port ${frontPort}`));
    const run = procs.find((p) => p.args.includes(' run --type api-fastify '));
    expect(serve?.ppid).toBe(process.pid); // the launcher runs in this process here
    expect(run?.ppid).toBe(serve?.pid);
    expect(serve?.args.startsWith(process.execPath)).toBe(true);
  });

  it('200 ids of 40 characters per side - refused with 431 by a bare front - are answered through the launcher', async () => {
    const ids = (p: string): string => Array.from({ length: 200 }, (_, i) => `${p}${i}`.padEnd(40, 'x')).join(',');
    const query = q({ sourceId: 'fake', fromIds: ids('f'), toIds: ids('t') });
    expect(query.length).toBeGreaterThan(16_384);
    const r = await send(port, 'GET', `/api${PREFIX}/get-edges-between?${query}`);
    expect(r.status).toBe(200);
    expect(Array.isArray((r.json as { edges: unknown }).edges)).toBe(true);
  });
});

describe(`${ID} AC-G28: a second launcher on the same port is a no-op for the first one's pair`, () => {
  it('reports already-running, exits 0, and the first launcher\'s front and run child are the same processes afterwards', async () => {
    const before = servedProcesses().map((p) => p.pid).sort();
    const secondExits: number[] = [];
    const second = makeLauncher(port, secondExits);
    expect(await second.start()).toEqual({ kind: 'already-running' });
    expect(secondExits).toEqual([0]);
    expect(servedProcesses().map((p) => p.pid).sort()).toEqual(before);
    expect((await send(port, 'GET', '/_meta/health')).status).toBe(200);
  });
});

describe(`${ID} AC-G73: stop() leaves nothing behind (real half of the unit test)`, () => {
  it('closes the listener, takes down the front and its run child, and exits 0', async () => {
    expect(servedProcesses()).toHaveLength(2);
    await launcher.stop();
    expect(exits).toEqual([0]);
    expect(launcher.server.listening).toBe(false);
    expect(servedProcesses()).toEqual([]);
  });
});
