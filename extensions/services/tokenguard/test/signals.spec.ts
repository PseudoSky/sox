/**
 * The tokenguard service removes its port file and exits 0 on TERM, INT and HUP.
 */
import { describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const ENTRY = path.resolve(__dirname, '../src/index.ts');
const REPO_ROOT = path.resolve(__dirname, '../../../..');

describe('tokenguard service signals', () => {
  it.each(['SIGTERM', 'SIGINT', 'SIGHUP'] as const)('%s shuts down cleanly', async (signal) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tgsig-'));
    let out = '';
    const child = spawn(process.execPath, ['--import', 'tsx', ENTRY], {
      cwd: REPO_ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        HOME: dir,
        SOX_SERVICE_ID: 'tokenguard-test',
        SOX_CONFIG_PORT: '0',
        SOX_CONFIG_CAPTURE_DIR: dir,
      },
    });
    child.stdout.on('data', (d: Buffer) => (out += d.toString()));
    child.stderr.on('data', (d: Buffer) => (out += d.toString()));
    const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((r) =>
      child.once('exit', (code, s) => r({ code, signal: s })),
    );
    try {
      const portFile = path.join(dir, 'port.txt');
      const deadline = Date.now() + 30_000;
      while (!fs.existsSync(portFile)) {
        if (Date.now() > deadline || child.exitCode !== null) throw new Error(`never listened\n${out}`);
        await new Promise((r) => setTimeout(r, 50));
      }
      child.kill(signal);
      expect(await exit, out.slice(-2000)).toEqual({ code: 0, signal: null });
      expect(fs.existsSync(portFile)).toBe(false);
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
