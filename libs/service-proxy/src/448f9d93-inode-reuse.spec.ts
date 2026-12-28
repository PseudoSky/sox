/**
 * 448f9d93 (Linux) — the filesystem hands a freed inode to the next socket, so a
 * successor can carry the retired socket's (dev, ino). Simulated portably with a
 * hard link.
 */
import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { serveBackend } from './backend.js';

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
});

const echo = async (req: { id?: unknown; method: string }) => ({
  jsonrpc: '2.0' as const,
  id: (req.id ?? null) as string | number | null,
  result: { method: req.method },
});

describe('448f9d93 — close and a reused socket inode', () => {
  it('leaves a successor alone even when it reuses the retired socket inode (Linux)', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sox-448f9d93-'));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const socketPath = path.join(dir, 'host.sock');
    const keep = path.join(dir, 'keep.sock');
    const a = await serveBackend({ socketPath, handler: echo, onDiagnostic: () => undefined });
    fs.linkSync(socketPath, keep);
    const client = net.createConnection(socketPath);
    await new Promise<void>((r, j) => {
      client.once('connect', () => r());
      client.once('error', j);
    });
    client.on('error', () => undefined);

    const closing = a.close();
    // Same (dev, ino) at the same path before A's close callback: what inode reuse produces.
    fs.linkSync(keep, socketPath);
    await closing;
    client.destroy();

    expect(fs.existsSync(socketPath), 'the new socket file was unlinked').toBe(true);
  });
});
