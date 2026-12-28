/**
 * procps has no `env` output keyword, so the `ps -o env=` probe was inert on
 * Linux and env-based orphan matching found nothing.
 */
import { spawn } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { findOrphansByServiceId, readProcessEnv } from './reaper.js';

describe.runIf(process.platform === 'linux')('process environment on Linux', () => {
  it('reads a live child environment and matches it by SOX_SERVICE_ID', async () => {
    const id = `proc-environ-${process.pid}`;
    const child = spawn(process.execPath, ['-e', 'process.send("up"); setInterval(()=>{},1000)'], {
      env: { ...process.env, SOX_SERVICE_ID: id },
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    });
    try {
      await new Promise((r) => child.once('message', r));
      expect(readProcessEnv(child.pid as number)?.['SOX_SERVICE_ID']).toBe(id);
      expect(findOrphansByServiceId(id, '').map((m) => m.pid)).toEqual([child.pid]);
    } finally {
      child.kill('SIGKILL');
    }
  });
});
