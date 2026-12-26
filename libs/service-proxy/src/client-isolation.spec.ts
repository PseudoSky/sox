/**
 * client-isolation.spec.ts — many front clients share ONE backend connection.
 *
 * Each client numbers its JSON-RPC requests on its own, so ids collide across
 * clients. The dial layer must give every request a proxy-unique wire id and
 * restore the client's own id on the reply. Also covers the SSE heartbeat: an
 * idle stream that stays silent is dropped by the client after a few minutes.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { PassThrough } from 'node:stream';
import * as os from 'node:os';
import * as path from 'node:path';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as net from 'node:net';
import { runFrontShim, type FrontShimOptions } from './shim.js';
import { serveBackend } from './backend.js';
import { dialBackend } from './dial.js';
import type { JsonRpcRequest } from './jsonrpc.js';

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

function tmpSock(): string {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sox-iso-')), 'b.sock');
}

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address() as net.AddressInfo;
      srv.close(() => resolve(port));
    });
  });
}

async function waitFor(cond: () => boolean): Promise<void> {
  const until = Date.now() + 5000;
  while (!cond()) {
    if (Date.now() > until) throw new Error('condition not met within 5s');
    await new Promise((r) => setTimeout(r, 10));
  }
}

interface Args {
  who: string;
}

/** A backend that holds every tools/call until the test releases it. */
async function startHoldingBackend(socketPath: string) {
  const calls: Array<{ wireId: unknown; who: string; release: () => void }> = [];
  const notifications: JsonRpcRequest[] = [];
  const h = await serveBackend({
    socketPath,
    onDiagnostic: () => {},
    handler: (req) => {
      if (req.id === undefined) {
        notifications.push(req);
        return undefined;
      }
      if (req.method !== 'tools/call') {
        return { jsonrpc: '2.0', id: req.id, result: { tools: [] } };
      }
      const { who } = (req.params as { arguments: Args }).arguments;
      return new Promise((resolve) => {
        calls.push({
          wireId: req.id,
          who,
          release: () => resolve({ jsonrpc: '2.0', id: req.id ?? null, result: { who } }),
        });
      });
    },
  });
  cleanups.push(() => h.close());
  return { calls, notifications };
}

async function startShim(extra: Partial<FrontShimOptions> & { sseHeartbeatMs?: number } = {}) {
  const socketPath = extra.socketPath ?? tmpSock();
  const port = await freePort();
  const input = new PassThrough();
  const output = new PassThrough();
  const lines: string[] = [];
  const diagnostics: string[] = [];
  output.on('data', (c: Buffer) => lines.push(...c.toString().split('\n').filter(Boolean)));
  const shim = runFrontShim({
    id: 'iso',
    socketPath,
    httpPort: port,
    input,
    output,
    onDiagnostic: (l) => diagnostics.push(l),
    ...extra,
  });
  cleanups.push(() => shim.close());
  await waitFor(() => diagnostics.some((l) => l.includes('HTTP listener')) && shim.backend.isConnected());
  return { port, input, lines, diagnostics };
}

const call = (id: number | string, who: string) => ({
  jsonrpc: '2.0' as const,
  id,
  method: 'tools/call',
  params: { name: 'x', arguments: { who } },
});

const cancel = (requestId: number | string) => ({
  jsonrpc: '2.0',
  method: 'notifications/cancelled',
  params: { requestId },
});

function post(port: number, url: string, body: unknown, headers: Record<string, string> = {}) {
  return fetch(`http://127.0.0.1:${port}${url}`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(5000),
  });
}

/** Open a classic SSE stream; returns its /messages URL and everything received. */
function openSse(port: number): Promise<{ url: string; text: () => string }> {
  return new Promise((resolve, reject) => {
    let text = '';
    const req = http.get(`http://127.0.0.1:${port}/sse`, (res) => {
      res.on('data', (c: Buffer) => {
        text += c.toString();
        const m = /data: (\/messages\?sessionId=[a-f0-9-]+)/.exec(text);
        if (m?.[1]) resolve({ url: m[1], text: () => text });
      });
    });
    req.on('error', reject);
    cleanups.push(() => void req.destroy());
  });
}

describe('request ids are isolated per client', () => {
  it('dial: two in-flight requests with the same id each get their own reply', async () => {
    const socketPath = tmpSock();
    const backend = await startHoldingBackend(socketPath);
    const conn = dialBackend({ socketPath, onDiagnostic: () => {} });
    cleanups.push(() => conn.close());

    const a = conn.send(call(1, 'A'));
    const b = conn.send(call(1, 'B'));
    await waitFor(() => backend.calls.length === 2);
    expect(new Set(backend.calls.map((c) => c.wireId)).size).toBe(2);
    backend.calls.forEach((c) => c.release());

    expect(await a).toEqual({ jsonrpc: '2.0', id: 1, result: { who: 'A' } });
    expect(await b).toEqual({ jsonrpc: '2.0', id: 1, result: { who: 'B' } });
  });

  it('HTTP + HTTP + stdio clients all using id 1 each get their own reply', async () => {
    const socketPath = tmpSock();
    const backend = await startHoldingBackend(socketPath);
    const { port, input, lines } = await startShim({ socketPath });

    const a = post(port, '/mcp', call(1, 'A')).then((r) => r.json());
    await waitFor(() => backend.calls.length === 1);
    const b = post(port, '/mcp', call(1, 'B')).then((r) => r.json());
    await waitFor(() => backend.calls.length === 2);
    input.write(JSON.stringify(call(1, 'C')) + '\n');
    await waitFor(() => backend.calls.length === 3);
    backend.calls.forEach((c) => c.release());

    expect(await a).toEqual({ jsonrpc: '2.0', id: 1, result: { who: 'A' } });
    expect(await b).toEqual({ jsonrpc: '2.0', id: 1, result: { who: 'B' } });
    await waitFor(() => lines.length === 1);
    expect(JSON.parse(lines[0] ?? '')).toEqual({ jsonrpc: '2.0', id: 1, result: { who: 'C' } });
  });

  it('cancellation reaches the backend with the wire id of the cancelling client', async () => {
    const socketPath = tmpSock();
    const backend = await startHoldingBackend(socketPath);
    const { port, input } = await startShim({ socketPath });
    const one = await openSse(port);
    const two = await openSse(port);

    const a = post(port, one.url, call(1, 'A'));
    await waitFor(() => backend.calls.length === 1);
    const b = post(port, two.url, call(1, 'B'));
    await waitFor(() => backend.calls.length === 2);
    input.write(JSON.stringify(call(1, 'C')) + '\n');
    await waitFor(() => backend.calls.length === 3);
    const wire = (who: string) => backend.calls.find((c) => c.who === who)?.wireId;

    await post(port, two.url, cancel(1));
    await waitFor(() => backend.notifications.length === 1);
    input.write(JSON.stringify(cancel(1)) + '\n');
    await waitFor(() => backend.notifications.length === 2);

    expect(backend.notifications.map((n) => (n.params as { requestId: unknown }).requestId)).toEqual([
      wire('B'),
      wire('C'),
    ]);
    backend.calls.forEach((c) => c.release());
    await Promise.all([a, b]);
  });

  it('StreamableHTTP cancellation is scoped by Mcp-Session-Id', async () => {
    const socketPath = tmpSock();
    const backend = await startHoldingBackend(socketPath);
    const { port } = await startShim({ socketPath });
    const init = () =>
      post(port, '/mcp', { jsonrpc: '2.0', id: 0, method: 'initialize', params: {} }).then(
        (r) => r.headers.get('mcp-session-id') ?? '',
      );
    const [s1, s2] = [await init(), await init()];
    expect(s1).not.toBe('');
    expect(s2).not.toBe(s1);

    const a = post(port, '/mcp', call(1, 'A'), { 'Mcp-Session-Id': s1 });
    await waitFor(() => backend.calls.length === 1);
    const b = post(port, '/mcp', call(1, 'B'), { 'Mcp-Session-Id': s2 });
    await waitFor(() => backend.calls.length === 2);

    await post(port, '/mcp', cancel(1), { 'Mcp-Session-Id': s2 });
    await waitFor(() => backend.notifications.length === 1);
    expect((backend.notifications[0]?.params as { requestId: unknown }).requestId).toBe(backend.calls[1]?.wireId);
    backend.calls.forEach((c) => c.release());
    await Promise.all([a, b]);
  });

  it('drops a cancellation it cannot attribute to exactly one request', async () => {
    const socketPath = tmpSock();
    const backend = await startHoldingBackend(socketPath);
    const { port, diagnostics } = await startShim({ socketPath });

    const a = post(port, '/mcp', call(1, 'A'));
    await waitFor(() => backend.calls.length === 1);
    const b = post(port, '/mcp', call(1, 'B'));
    await waitFor(() => backend.calls.length === 2);

    await post(port, '/mcp', cancel(1)); // two sessionless clients use id 1
    await post(port, '/mcp', cancel(999)); // matches nothing
    await waitFor(() => diagnostics.filter((l) => l.includes('dropping cancellation')).length === 2);
    expect(backend.notifications).toEqual([]);
    backend.calls.forEach((c) => c.release());
    await Promise.all([a, b]);
  });
});

describe('SSE heartbeat', () => {
  it('writes SSE comments on an idle stream', async () => {
    const socketPath = tmpSock();
    await startHoldingBackend(socketPath);
    const { port } = await startShim({ socketPath, sseHeartbeatMs: 25 });
    const sse = await openSse(port);

    await waitFor(() => sse.text().split(': heartbeat\n\n').length > 3);
  });
});
