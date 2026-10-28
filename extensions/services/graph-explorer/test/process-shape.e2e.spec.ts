/**
 * Failure mode guarded: AC-G65(c) says the launcher shape keeps exactly one apigen front + one `run` child per service
 * instance, dies with the service on SIGTERM, and leaves zero orphans after `kill -9` of the launcher. Until this file the
 * only evidence was a throwaway harness embedded in SPIKE-apigen.md. The failure modes: a second front or run child per
 * instance; SIGTERM that leaves a child behind; a `kill -9` of the launcher whose orphans survive both the process-group
 * kill and the identity reaper (a zombie apigen pair holding the port forever, `[inv:unload-then-reap]`).
 * Tier: P (real `apigen-cli serve` fronts + their `run` children, spawned through a fixture launcher; signals are real).
 * Gap statement: This cannot be observed at tier S because process-group membership, reparenting to pid 1 after
 * `kill -9`, and what `kill(-pgid)` / `reapBySource` actually take down exist only in the OS process table, not in any
 * in-process double.
 * Cites: item 000454e5 (G-1b), AC-G65(c) (process shape, SIGTERM, kill -9 + reaping); architect verdict for G-1b:
 * the supervisor spawns the launcher detached (process-group leader), the launcher does not setsid, the apigen child stays
 * detached:false, and G-5 pre-reaps stale apigen processes by the `--source <client.ts>` token after the service lock.
 * Tags: concurrency (process teardown), contract (reaper token), lifecycle
 *
 * Fixture: `test/fixtures/orphan-launcher.fixture.cjs` stands in for the G-5 launcher, which does not exist yet. When G-5
 * lands, point LAUNCHER at it (the scenarios, and the supervisor-side detached spawn, stay as they are).
 *
 * Shared scaffold: every scenario starts its own instance through `startInstance` (own port, own throwaway one-function
 * client.ts so that the `--source` token isolates it from its siblings), so the four scenarios run concurrently and pay one
 * startup, not four. afterAll group-kills and `reapBySource`s every instance, then asserts nothing is left.
 *
 * Red records (seeded faults, failing assertion quoted): SPIKE-apigen.md section "Test teeth" (rows G-launch-1 .. G-launch-3).
 *
 * Light risk map:
 *   AC-G65(c) shape    -> a second front or run child per instance; the launcher not the group leader; the apigen child detached.
 *   AC-G65(c) SIGTERM  -> the launcher does not relay SIGTERM; a child outlives it.
 *   AC-G65(c) kill -9  -> orphans (ppid 1) survive; a tool upgrade changes that (asserted so it is noticed, not assumed).
 *   AC-G65(c) group    -> `kill(-pgid)` misses a member because the apigen child left the launcher's process group.
 *   AC-G65(c) reap     -> `reapBySource(client.ts)` misses the orphaned front or run child, or kills an unrelated sibling.
 */
import { execFileSync, spawn } from 'node:child_process';
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { log } from '@adhd/sox-telemetry';
import { reapBySource } from '@adhd/sox-host-runtime';
import { afterAll, describe, expect, it } from 'vitest';

const EXT = resolve(__dirname, '..');
const CLI_BIN = join(dirname(require.resolve('@adhd/apigen-cli/package.json')), 'index.js');
const LAUNCHER = join(EXT, 'test', 'fixtures', 'orphan-launcher.fixture.cjs');
const STUB_CLIENT = 'export async function ping(): Promise<string> {\n  return "pong";\n}\n';

interface Proc {
  pid: number;
  ppid: number;
  pgid: number;
  args: string;
}
interface Instance {
  /** The launcher pid, which is also the process-group id (it was spawned detached). */
  pgid: number;
  source: string;
  port: number;
  logFile: string;
}

const scratch = mkdtempSync(join(tmpdir(), 'ge-orphans-'));
const instances: Instance[] = [];
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function freePort(): Promise<number> {
  return new Promise((ok, fail) => {
    const srv = net.createServer();
    srv.once('error', fail);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address() as net.AddressInfo;
      srv.close(() => ok(port));
    });
  });
}

function ready(port: number): Promise<boolean> {
  return new Promise((ok) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/_meta/health' }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (d: string) => (body += d));
      res.on('end', () => ok(res.statusCode === 200 && body.includes('"ready"')));
    });
    req.once('error', (error) => {
      log.debug('graph-explorer.orphans.health_probe_failed', { port, error: error.message });
      ok(false); // not listening yet
    });
  });
}

/** Every process whose argv carries `source` (the launcher, the serve front and its run child), from one `ps` scan. */
function procsOf(source: string): Proc[] {
  const out = execFileSync('ps', ['-A', '-ww', '-o', 'pid=,ppid=,pgid=,command='], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  return out
    .split('\n')
    .map((l) => /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/.exec(l))
    .filter((m): m is RegExpExecArray => m !== null && (m[4] ?? '').includes(` ${source}`))
    .map((m) => ({ pid: Number(m[1]), ppid: Number(m[2]), pgid: Number(m[3]), args: m[4] ?? '' }));
}

async function settle(what: string, inst: Instance, done: (p: Proc[]) => boolean, timeoutMs: number): Promise<Proc[]> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const p = procsOf(inst.source);
    if (done(p)) return p;
    if (Date.now() > deadline) throw new Error(`timed out after ${timeoutMs} ms waiting for ${what}; processes: ${JSON.stringify(p)}\n--- apigen output ---\n${readFileSync(inst.logFile, 'utf8').slice(-2000)}`);
    await sleep(150);
  }
}

/** The supervisor side: spawn the launcher DETACHED (process-group leader) and wait for the front to report ready. */
async function startInstance(name: string): Promise<{ inst: Instance; shape: Proc[] }> {
  const source = join(scratch, `${name}.ts`);
  writeFileSync(source, STUB_CLIENT);
  const port = await freePort();
  const logFile = join(scratch, `${name}.log`);
  const fd = openSync(logFile, 'w');
  const launcher = spawn(process.execPath, [LAUNCHER, CLI_BIN, source, String(port), EXT], { detached: true, stdio: ['ignore', fd, fd], shell: false });
  closeSync(fd);
  launcher.unref();
  if (launcher.pid === undefined) throw new Error('launcher failed to spawn');
  const inst: Instance = { pgid: launcher.pid, source, port, logFile };
  instances.push(inst);
  const deadline = Date.now() + 90_000;
  while (!(await ready(port))) {
    if (Date.now() > deadline) throw new Error(`instance ${name} never became ready\n${readFileSync(logFile, 'utf8').slice(-2000)}`);
    await sleep(250);
  }
  return { inst, shape: procsOf(source) };
}

/** Shape asserted at every start: launcher -> exactly one serve front -> exactly one run child, all in the launcher's group. */
function expectShape(inst: Instance, shape: Proc[]): { launcher: Proc; serve: Proc; run: Proc } {
  expect(shape).toHaveLength(3);
  const launcher = shape.find((p) => p.pid === inst.pgid);
  const serve = shape.find((p) => p.args.includes(` serve --source ${inst.source} --port ${inst.port}`));
  const run = shape.find((p) => p.args.includes(' run --type api-fastify '));
  expect(launcher?.pgid).toBe(inst.pgid);
  expect(serve?.ppid).toBe(inst.pgid);
  expect(run?.ppid).toBe(serve?.pid);
  expect(serve?.pgid).toBe(inst.pgid);
  expect(run?.pgid).toBe(inst.pgid);
  return { launcher: launcher as Proc, serve: serve as Proc, run: run as Proc };
}

const alive = (p: Proc[]): number => p.length;

afterAll(async () => {
  const leftovers: string[] = [];
  try {
    for (const inst of instances) {
      try {
        process.kill(-inst.pgid, 'SIGKILL');
      } catch (error) {
        log.debug('graph-explorer.orphans.group_kill_noop', { pgid: inst.pgid, error: error instanceof Error ? error.message : String(error) }); // ESRCH: group already gone
      }
      await reapBySource(inst.source, { graceMs: 500 });
      for (const p of procsOf(inst.source)) leftovers.push(`${inst.source}: ${p.pid} ${p.args}`);
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
  expect(leftovers).toEqual([]);
});

describe('000454e5 AC-G65(c): launcher process shape and teardown', () => {
  it.concurrent('000454e5 AC-G65(c): one front + one run child per instance; SIGTERM to the launcher leaves zero processes', async () => {
    const { inst, shape } = await startInstance('sigterm');
    const { launcher } = expectShape(inst, shape);
    process.kill(launcher.pid, 'SIGTERM');
    const left = await settle('zero processes after SIGTERM', inst, (p) => alive(p) === 0, 20_000);
    expect(left).toEqual([]);
  });

  it.concurrent('000454e5 AC-G65(c): kill -9 of the launcher orphans exactly the serve front and its run child (hazard documented)', async () => {
    const { inst, shape } = await startInstance('kill9');
    const { launcher, serve, run } = expectShape(inst, shape);
    process.kill(launcher.pid, 'SIGKILL');
    // The orphans are reparented to init and keep serving; wait until the launcher is gone, then confirm they stay.
    const orphans = await settle('launcher dead, two orphans reparented to pid 1', inst, (p) => p.length === 2 && p.every((x) => x.pid !== launcher.pid) && p.find((x) => x.pid === serve.pid)?.ppid === 1, 20_000);
    await sleep(1500);
    const later = procsOf(inst.source);
    expect(later.map((p) => p.pid).sort()).toEqual([serve.pid, run.pid].sort());
    expect(later.find((p) => p.pid === serve.pid)?.ppid).toBe(1);
    expect(later.find((p) => p.pid === run.pid)?.ppid).toBe(serve.pid);
    expect(orphans.every((p) => p.pgid === inst.pgid)).toBe(true); // still in the dead launcher's group: that is what -pgid takes
  });

  it.concurrent('000454e5 AC-G65(c): after kill -9, the supervisor group kill (-pgid) clears the orphans', async () => {
    const { inst, shape } = await startInstance('group');
    const { launcher } = expectShape(inst, shape);
    process.kill(launcher.pid, 'SIGKILL');
    await settle('two orphans', inst, (p) => p.length === 2, 20_000);
    process.kill(-inst.pgid, 'SIGTERM');
    const left = await settle('zero processes after kill(-pgid)', inst, (p) => alive(p) === 0, 20_000);
    expect(left).toEqual([]);
  });

  it.concurrent('000454e5 AC-G65(c): after kill -9, reapBySource(<client.ts>) clears the orphans and names them', async () => {
    const { inst, shape } = await startInstance('reap');
    const { launcher, serve } = expectShape(inst, shape);
    process.kill(launcher.pid, 'SIGKILL');
    await settle('two orphans', inst, (p) => p.length === 2, 20_000);
    const result = await reapBySource(inst.source, { graceMs: 3000 });
    expect(result.killed.some((k) => k.pid === serve.pid && k.orphaned)).toBe(true);
    const left = await settle('zero processes after reapBySource', inst, (p) => alive(p) === 0, 20_000);
    expect(left).toEqual([]);
  });
});
