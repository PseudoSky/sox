/**
 * A backend told to stop by TERM, INT or HUP runs its coordinated shutdown and
 * exits 0, removing its socket. HUP's default action would kill it mid-write.
 */
import { describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const ENTRY = path.join(__dirname, 'index.ts');
const REPO_ROOT = path.resolve(__dirname, '../../../../../..');

describe('memory-server backend signals', () => {
  it.each(['SIGTERM', 'SIGINT', 'SIGHUP'] as const)('%s shuts down cleanly', async (signal) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'msig-'));
    const socketPath = path.join(dir, 'b.sock');
    let stderr = '';
    const child = spawn(process.execPath, ['--import', 'tsx', ENTRY], {
      cwd: REPO_ROOT,
      stdio: ['ignore', 'ignore', 'pipe'],
      env: {
        ...process.env,
        HOME: dir,
        SOX_ECOSYSTEM_HOME: path.join(dir, 'sox'),
        SOX_CONFIG_DB_PATH: path.join(dir, 'memory.db'),
        SOX_PROXY_BACKEND: '1',
        SOX_PROXY_BACKEND_SOCKET: socketPath,
      },
    });
    child.stderr.on('data', (d: Buffer) => (stderr += d.toString()));
    const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((r) =>
      child.once('exit', (code, s) => r({ code, signal: s })),
    );
    try {
      const deadline = Date.now() + 30_000;
      while (!fs.existsSync(socketPath)) {
        if (Date.now() > deadline || child.exitCode !== null) throw new Error(`backend never bound\n${stderr}`);
        await new Promise((r) => setTimeout(r, 50));
      }
      child.kill(signal);
      expect(await exit, stderr.slice(-2000)).toEqual({ code: 0, signal: null });
      expect(fs.existsSync(socketPath)).toBe(false);
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
