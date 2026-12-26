/**
 * A forked fastembed child that dies WITHOUT a non-zero exit code (a signal:
 * OOM killer, kill -9, native abort) must reject its in-flight requests.
 * Before the fix they stayed in `pending` forever, so the adaptive pool never
 * shrank and the embed host never retired. The host also bounds every request
 * it forwards, so a child that is alive but never answers cannot pin it.
 *
 * Stub children only — no model is loaded. A stub signals only itself.
 */
import type { ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { dialBackend } from '@adhd/sox-service-proxy';
import { afterEach, describe, expect, it } from 'vitest';
import { __resetEmbedHostConfigForTests, configureEmbedHostIdleGraceMs } from './embedHostConfig.js';
import { FunneledFastembedClient } from './funnelClient.js';
import { AdaptiveFastembedProcessPool, SharedFastembedProcessClient } from './sharedFastembedProcess.js';
import {
  EMBED_HOST_TS_URL,
  applyEnv,
  destroyFunnelDir,
  funnelEnvVars,
  hostPids,
  makeFunnelDir,
  pidAlive,
  waitFor,
  type FunnelDir,
} from './test-support/funnelHarness.js';

/** Bound on "did this promise settle at all". */
const SETTLE_MS = 10_000;

/** `die` = SIGKILL self, `exit0` = clean exit without replying, `hang` = never reply. */
const STUB = `
process.on('message', (msg) => {
  if (msg.__shutdown) { process.disconnect(); return; }
  if (msg.type === 'init') { process.send({ id: msg.id, initOk: true, dim: 3, execution_provider: 'cpu' }); return; }
  if (msg.text === 'die') { process.kill(process.pid, 'SIGKILL'); return; }
  if (msg.text === 'exit0') { process.exit(0); }
  if (msg.text === 'hang') return;
  // Close the IPC channel but stay alive: no reply can ever arrive and no 'exit' fires.
  if (msg.text === 'disconnect') { setInterval(() => {}, 1000); process.disconnect(); return; }
  process.send({ id: msg.id, embedding: [0, 0, 0] });
});
`;

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
  __resetEmbedHostConfigForTests();
});

function sandbox(prefix: string): FunnelDir {
  const f = makeFunnelDir(prefix);
  fs.writeFileSync(f.stubPath, STUB);
  cleanups.push(() => destroyFunnelDir(f));
  return f;
}

/** 'resolved' | 'rejected: …' | 'still pending' — never hangs the test. */
function outcome(p: Promise<unknown>): Promise<string> {
  return Promise.race([
    p.then(
      () => 'resolved',
      (e: unknown) => `rejected: ${e instanceof Error ? e.message : String(e)}`,
    ),
    new Promise<string>((r) => setTimeout(() => r('still pending'), SETTLE_MS)),
  ]);
}

describe('a child that exits without a non-zero code rejects its pending requests', () => {
  it.each([
    ['die', /rejected: .*signal SIGKILL/],
    ['exit0', /rejected: .*exited with code 0/],
  ])('%s: rejects, empties pending, and the next request re-forks', async (text, expected) => {
    const f = sandbox('sox-sigkill-client');
    const client = new SharedFastembedProcessClient(f.stubPath);
    cleanups.push(() => client.terminate());
    await client.request({ type: 'init', model: 'stub', cacheDir: f.cache });

    expect(await outcome(client.request({ type: 'embed', text }))).toMatch(expected);
    expect(client.pendingCount).toBe(0);
    expect(await outcome(client.request({ type: 'embed', text: 'again' }))).toBe('resolved');
  }, 60_000);

  it('the adaptive pool can shrink again after a member child is SIGKILLed', async () => {
    const f = sandbox('sox-sigkill-pool');
    let now = 0;
    const pool = new AdaptiveFastembedProcessPool({
      maxSize: 2,
      hostPathOverride: f.stubPath,
      now: () => now,
      shrinkIdleMs: 1_000,
      shrinkCheckIntervalMs: 20,
    });
    cleanups.push(() => pool.terminate());
    await pool.request({ type: 'init', model: 'stub', cacheDir: f.cache });
    await (pool as unknown as { grow(): Promise<void> }).grow();
    expect(pool.size).toBe(2);

    expect(await outcome(pool.request({ type: 'embed', text: 'die' }))).toMatch(/rejected: .*SIGKILL/);
    expect(pool.pendingCount).toBe(0);

    // Let the shrink timer start the idle clock, then move past the window.
    const ticker = setInterval(() => (now += 500), 100);
    cleanups.push(() => clearInterval(ticker));
    await waitFor(() => pool.size === 1, SETTLE_MS, 'pool to shrink to its floor');
  }, 60_000);
});

describe('the other ways a request could stay pending', () => {
  async function ready(defaultTimeoutMs?: number) {
    const f = sandbox('sox-pending-client');
    const client = new SharedFastembedProcessClient(f.stubPath, undefined, undefined, undefined, defaultTimeoutMs);
    cleanups.push(() => client.terminate());
    await client.request({ type: 'init', model: 'stub', cacheDir: f.cache });
    const child = (client as unknown as { child: ChildProcess }).child;
    return { client, child };
  }
  const gone = (c: ChildProcess) => c.exitCode !== null || c.signalCode !== null;

  it('a live child that never replies: the default timeout settles it', async () => {
    const { client } = await ready(500);
    expect(await outcome(client.request({ type: 'embed', text: 'hang' }))).toMatch(/timed out after 500ms/);
    expect(client.pendingCount).toBe(0);
  }, 60_000);

  it('a live child that closes its IPC channel is killed and its requests rejected', async () => {
    const { client, child } = await ready();
    expect(await outcome(client.request({ type: 'embed', text: 'disconnect' }))).toMatch(/rejected: .*SIGKILL/);
    expect(client.pendingCount).toBe(0);
    expect(gone(child)).toBe(true);
  }, 60_000);

  it('child.send() throwing leaves no pending entry behind', async () => {
    const { client } = await ready();
    expect(await outcome(client.request({ type: 'embed', text: 1n }))).toMatch(/rejected: .*BigInt/);
    expect(client.pendingCount).toBe(0);
  }, 60_000);

  it("the child 'error' event rejects, empties pending, and does not orphan a live child", async () => {
    const { client, child } = await ready();
    const p = outcome(client.request({ type: 'embed', text: 'hang' }));
    await waitFor(() => client.pendingCount === 1, SETTLE_MS, 'request admitted');
    child.emit('error', new Error('injected child error'));
    expect(await p).toMatch(/rejected: injected child error/);
    expect(client.pendingCount).toBe(0);
    await waitFor(() => gone(child), SETTLE_MS, 'the old child to be stopped');
  }, 60_000);
});

describe('the embed host retires even when its child dies or never answers', () => {
  const FORWARD_MS = 1_500;

  async function hostClient(f: FunnelDir): Promise<{ client: FunneledFastembedClient; pid: number }> {
    // The real host, with a short forward bound injected by the shim.
    fs.writeFileSync(
      f.shimPath,
      `const mod = await import(${JSON.stringify(EMBED_HOST_TS_URL)});\n` +
        `await mod.runEmbedHost(undefined, { forwardTimeoutMs: ${FORWARD_MS} });\n`,
    );
    cleanups.push(applyEnv(funnelEnvVars(f, path.resolve(f.shimPath))));
    configureEmbedHostIdleGraceMs(500);
    const client = new FunneledFastembedClient();
    await client.request({ type: 'init', model: 'stub', cacheDir: f.cache }, 30_000);
    await client.request({ type: 'embed', text: 'warm' }, 30_000);
    // A losing spawn can linger for a moment before it exits.
    await waitFor(() => hostPids(f.shimPath).length === 1, SETTLE_MS, 'exactly one host');
    const pids = hostPids(f.shimPath);
    return { client, pid: pids[0]! };
  }

  it.each([
    ['die', /rejected: .*signal SIGKILL/],
    ['hang', /rejected: .*timed out after 1500ms/],
  ])('%s: the caller gets an error and the host process exits', async (text, expected) => {
    const f = sandbox('sox-sigkill-host');
    const { client, pid } = await hostClient(f);

    expect(await outcome(client.request({ type: 'embed', text }))).toMatch(expected);
    await waitFor(() => !pidAlive(pid), SETTLE_MS, 'host to retire');
  }, 60_000);

  it('a request whose caller disconnected is kept until it settles, then the host retires', async () => {
    const f = sandbox('sox-sigkill-host');
    const { client, pid } = await hostClient(f);
    const socketPath = client.hostSocketPath!;
    const dial = () => dialBackend({ socketPath, onDiagnostic: () => undefined });

    const caller = dial();
    void caller
      .send({ jsonrpc: '2.0', id: 'gone', method: 'embedding.embed', params: { type: 'embed', text: 'hang', model: 'stub', cacheDir: f.cache } })
      .catch(() => undefined);
    const probe = dial();
    cleanups.push(() => probe.close());
    const pending = async (): Promise<number> =>
      ((await probe.send({ jsonrpc: '2.0', id: 'h', method: 'embedding.health' })) as { result: { pendingCount: number } })
        .result.pendingCount;
    for (let i = 0; i < 100 && (await pending()) !== 1; i++) await new Promise((r) => setTimeout(r, 10));
    caller.close();
    await new Promise((r) => setTimeout(r, 200));
    expect(await pending(), 'the host does not drop it with the connection').toBe(1);

    await waitFor(() => !pidAlive(pid), SETTLE_MS, 'host to retire once the request timed out');
  }, 60_000);
});
