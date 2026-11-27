/**
 * 4ff41ab3 — the pure-stdio inactivity watchdog (BL-310) was a one-shot timer that was
 * never re-armed, so every healthy stdio session was force-closed at exactly 30 minutes.
 * It must be an INACTIVITY watchdog: re-armed by every inbound client chunk, still
 * firing for a host that vanished without closing the pipe.
 *
 * Lives in its own file because shim.spec.ts is a byte-pinned 0.5.0 base spec
 * (acceptance-citations.spec.ts SP27).
 */
import { describe, it, expect, afterEach } from 'vitest';
import { PassThrough } from 'node:stream';
import * as os from 'node:os';
import * as path from 'node:path';
import * as fs from 'node:fs';
import { runFrontShim } from './shim.js';

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c();
});

function tmpSock(name: string): string {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sox-proxy-wd-')), `${name}.sock`);
}

function startShim(name: string, inactivityTimeoutMs: number) {
  const fromClient = new PassThrough();
  const toClient = new PassThrough();
  toClient.resume(); // drain responses
  const shim = runFrontShim({
    id: name,
    socketPath: tmpSock(name),
    input: fromClient,
    output: toClient,
    onDiagnostic: () => {},
    inactivityTimeoutMs,
  });
  cleanups.push(() => shim.close());
  return { shim, fromClient };
}

const settled = (p: Promise<void>, ms: number): Promise<boolean> =>
  Promise.race([p.then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), ms))]);

describe('4ff41ab3: stdio inactivity watchdog re-arms on client activity', () => {
  it('4ff41ab3: a session that keeps sending frames outlives the inactivity timeout', async () => {
    const { shim, fromClient } = startShim('wd-live', 200);

    // 640ms of activity, a frame every 80ms: three full timeout windows elapse.
    for (let i = 0; i < 8; i++) {
      fromClient.write(JSON.stringify({ jsonrpc: '2.0', id: i + 1, method: 'tools/list' }) + '\n');
      await new Promise((r) => setTimeout(r, 80));
    }
    expect(await settled(shim.done, 10)).toBe(false);
  });

  it('4ff41ab3: a silent session is still force-closed after the timeout', async () => {
    const { shim } = startShim('wd-silent', 150);
    expect(await settled(shim.done, 1500)).toBe(true);
  });

  it('4ff41ab3: inactivityTimeoutMs <= 0 disables the watchdog', async () => {
    const { shim } = startShim('wd-off', 0);
    expect(await settled(shim.done, 400)).toBe(false);
  });
});
