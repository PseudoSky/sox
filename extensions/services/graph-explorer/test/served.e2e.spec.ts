/**
 * Failure mode guarded: the contract only holds against the real `apigen-cli serve` process - the verb projection, the
 * query-string coercion, the error serialisation and the route shape all live inside the serve child, so a unit double
 * cannot show that list parameters arrive intact, that a thrown domain error reaches HTTP as the documented body, or
 * that the front is loopback-only and leaves no process behind.
 * Tier: P (one real `apigen-cli serve` front + its `apigen run` child, started once for the whole file).
 * Gap statement: This cannot be observed at tier S because the verb projection, the query-string coercion, the ApiError
 * serialisation and the 127.0.0.1-only bind exist only inside the apigen serve/run processes, not in any in-process call.
 * Cites: item 000454e5 (G-1b), AC-G65(a) (invocation, loopback-only), AC-G65(b)(c) (routes, process shape, clean SIGTERM),
 * AC-G65(f) and AC-G78 (array/list parameters, 200-id edge query over a real front), AC-G69 (error status and body,
 * table-driven over the nine ErrorCodes), AC-G77 (served routes equal the generated `paths`).
 * Tags: contract, security (loopback bind), concurrency (process teardown)
 *
 * Red records (seeded faults, `npx nx test graph-explorer`, failing assertion quoted): SPIKE-apigen.md section "Test teeth"
 * (rows G-served-1 .. G-served-3).
 *
 * Shared scaffold: ONE serve process (`test/fixtures/served-client.ts` = production client.ts + fake registry), started
 * in beforeAll, terminated by the last test and, as a safety net, in afterAll. Zero processes may remain (asserted).
 *
 * Light risk map:
 *   AC-G65(a) -> the front listens on a non-loopback address; the invocation differs from `serve --source <ts> --port <p>`.
 *   AC-G65(c) -> more or fewer than one front + one run child; SIGTERM leaves a child behind.
 *   AC-G78    -> a list value mangled in transit; 200 x 36-char ids per side refused; repeated-key arrays silently accepted.
 *   AC-G69    -> a domain code mapped to the wrong status; `details` lost; the body wrapped or altered by the front.
 *   AC-G77    -> a served route absent from, or extra to, the generated OpenAPI paths.
 */
import { execFileSync, spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { networkInterfaces } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { log } from '@adhd/sox-telemetry';
import { HARD_MAX_NODES } from '@adhd/sox-graph-source/wire';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as client from '../src/client';
import { configureRegistry, createRegistry } from '../src/runtime';
import { ERROR_CODE_LIST, FAKE_FLAVORS, fakeRuntimeConfig } from './helpers/fake-source';

const EXT = resolve(__dirname, '..');
const FIXTURE = join(EXT, 'test', 'fixtures', 'served-client.ts');
const CLI_BIN = join(dirname(require.resolve('@adhd/apigen-cli/package.json')), 'index.js');
const STEM = 'served-client'; // the file stem apigen uses as namespace AND file segment
const PREFIX = `/${STEM}/${STEM}`;

interface Reply {
  status: number;
  headers: http.IncomingHttpHeaders;
  text: string;
  json: unknown;
}

let front: ChildProcess | undefined;
let port = 0;
let logs = '';
let exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }> | undefined;

function freePort(): Promise<number> {
  return new Promise((ok, fail) => {
    const srv = net.createServer();
    srv.once('error', fail);
    srv.listen(0, '127.0.0.1', () => {
      const { port: p } = srv.address() as net.AddressInfo;
      srv.close(() => ok(p));
    });
  });
}

function request(method: string, path: string, headers: Record<string, string> = {}): Promise<Reply> {
  return new Promise((ok, fail) => {
    const req = http.request({ host: '127.0.0.1', port, method, path, headers }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (d: string) => (text += d));
      res.on('end', () => {
        let json: unknown;
        try {
          json = JSON.parse(text);
        } catch (error) {
          json = undefined; // 431 and 404 pages are not always JSON; the assertions below say which ones must be
          log.debug('graph-explorer.e2e.non_json_body', { path, status: res.statusCode ?? 0, error: error instanceof Error ? error.message : String(error) });
        }
        ok({ status: res.statusCode ?? 0, headers: res.headers, text, json });
      });
    });
    req.once('error', fail);
    req.end();
  });
}
const get = (path: string, headers?: Record<string, string>): Promise<Reply> => request('GET', path, headers);
const q = (params: Record<string, string | number>): string => new URLSearchParams(Object.entries(params).map(([k, v]): [string, string] => [k, String(v)])).toString();

/** Processes whose argv carries the fixture path (the serve front and its `run` child), from one `ps` scan. */
function servedProcesses(): Array<{ pid: number; ppid: number; args: string }> {
  const out = execFileSync('ps', ['-A', '-ww', '-o', 'pid=,ppid=,command='], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  return out
    .split('\n')
    .map((l) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(l))
    .filter((m): m is RegExpExecArray => m !== null && (m[3] ?? '').includes(FIXTURE))
    .map((m) => ({ pid: Number(m[1]), ppid: Number(m[2]), args: m[3] ?? '' }));
}

async function until<T>(what: string, probe: () => Promise<T | undefined> | T | undefined, timeoutMs: number): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`timed out after ${timeoutMs} ms waiting for ${what}\n--- apigen output ---\n${logs.slice(-2000)}`);
    await new Promise((r) => setTimeout(r, 150));
  }
}

async function stopFront(): Promise<void> {
  if (front === undefined || exited === undefined) return;
  if (front.exitCode === null && front.signalCode === null) front.kill('SIGTERM');
  const killer = setTimeout(() => front?.kill('SIGKILL'), 8000);
  await exited;
  clearTimeout(killer);
}

beforeAll(async () => {
  port = await freePort();
  front = spawn(process.execPath, [CLI_BIN, 'serve', '--source', FIXTURE, '--port', String(port)], {
    shell: false,
    detached: false,
    cwd: EXT,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  front.stdout?.on('data', (d: Buffer) => (logs += d.toString()));
  front.stderr?.on('data', (d: Buffer) => (logs += d.toString()));
  exited = new Promise((ok) => front?.once('exit', (code, signal) => ok({ code, signal })));
  await until(
    'the serve front to report ready',
    async () => {
      if (front?.exitCode !== null && front?.exitCode !== undefined) throw new Error(`serve exited early (${front.exitCode})\n${logs.slice(-2000)}`);
      try {
        const r = await get('/_meta/health');
        return r.status === 200 && JSON.stringify(r.json).includes('"ready"') ? r : undefined;
      } catch (error) {
        log.debug('graph-explorer.e2e.health_probe_failed', { port, error: error instanceof Error ? error.message : String(error) });
        return undefined; // not listening yet
      }
    },
    90_000,
  );
  // The "direct call" side of every comparison: the same client.ts functions, same fake registry, in this process.
  configureRegistry(async () => createRegistry({ config: fakeRuntimeConfig(), flavors: FAKE_FLAVORS }));
});

afterAll(async () => {
  configureRegistry(undefined);
  await stopFront();
});

/** The first non-internal IPv4 address of this host, or undefined when it has none (then the external probe is skipped). */
const EXTERNAL_IPV4: string | undefined = Object.values(networkInterfaces())
  .flatMap((list) => list ?? [])
  .find((i) => i.family === 'IPv4' && !i.internal)?.address;

/** TCP connect to the front's port on `host`: 'refused' (ECONNREFUSED / EADDRNOTAVAIL) or the unwanted outcome. */
function connectOutcome(host: string): Promise<string> {
  return new Promise((ok) => {
    const s = net.connect({ host, port, timeout: 2000 });
    s.once('connect', () => {
      s.destroy();
      ok('CONNECTED');
    });
    s.once('timeout', () => {
      s.destroy();
      ok('TIMEOUT');
    });
    s.once('error', (e: NodeJS.ErrnoException) => ok(['ECONNREFUSED', 'EADDRNOTAVAIL'].includes(e.code ?? '') ? 'refused' : (e.code ?? 'ERROR')));
  });
}

/** What a JSON HTTP response must equal: the direct return value after the same JSON round trip. */
const viaJson = (v: unknown): unknown => JSON.parse(JSON.stringify(v));

describe('000454e5 AC-G65(a)(b)(c): invocation, binding and process shape', () => {
  it('serve was started as `serve --source <client.ts> --port <p>` and is one front plus one run child', () => {
    const procs = servedProcesses();
    expect(procs).toHaveLength(2);
    const serve = procs.find((p) => p.args.includes(` serve --source ${FIXTURE} --port ${port}`));
    const run = procs.find((p) => p.args.includes(' run --type api-fastify '));
    expect(serve?.ppid).toBe(process.pid);
    expect(run?.ppid).toBe(serve?.pid);
    expect(run?.args).toContain(`--source ${FIXTURE} --namespace ${STEM}`);
    expect(run?.args).toContain('--opt host=127.0.0.1');
    expect(run?.args).toContain('--use health');
  });

  it('the front answers on 127.0.0.1 and localhost', async () => {
    expect((await get('/_meta/health')).status).toBe(200);
    expect(await connectOutcome('::1')).toEqual('refused');
  });

  // vitest reports this one as SKIPPED (not passed) on a host with no external IPv4 interface, so the non-loopback
  // refusal can never be silently weakened to the ::1 probe alone.
  it.skipIf(EXTERNAL_IPV4 === undefined)('the front refuses a connection on the host\'s external IPv4 address', async () => {
    expect(EXTERNAL_IPV4).toMatch(/^\d+\.\d+\.\d+\.\d+$/);
    expect(await connectOutcome(EXTERNAL_IPV4 as string)).toEqual('refused');
  });

  it('serve itself adds none of what the launcher must: Host is not checked, non-GET is a 404 (not 405), no CORS headers', async () => {
    const spoof = await get(`${PREFIX}/get-schema?${q({ sourceId: 'fake' })}`, { Host: 'evil.example' });
    expect(spoof.status).toBe(200);
    expect((await request('POST', `${PREFIX}/get-schema?${q({ sourceId: 'fake' })}`)).status).toBe(404);
    expect((await request('DELETE', `${PREFIX}/get-schema?${q({ sourceId: 'fake' })}`)).status).toBe(404);
    const cors = await get(`${PREFIX}/get-schema?${q({ sourceId: 'fake' })}`, { Origin: 'http://evil.example' });
    expect(Object.keys(cors.headers).filter((h) => h.startsWith('access-control-'))).toEqual([]);
  });
});

describe('000454e5 AC-G77: the served routes are the generated paths', () => {
  const canonical: Record<string, Record<string, string | number>> = {
    'list-sources': {},
    'get-schema': { sourceId: 'fake' },
    'get-overview': { sourceId: 'fake' },
    'get-node': { sourceId: 'fake', nodeId: 'n1' },
    'get-neighbourhood': { sourceId: 'fake', nodeId: 'n1' },
    'get-community-members': { sourceId: 'fake', nodeId: 'c1' },
    'get-edges-between': { sourceId: 'fake', fromIds: 'a', toIds: 'b' },
    'list-nodes': { sourceId: 'fake' },
    'search-nodes': { sourceId: 'fake', q: 'ab' },
  };
  const generated = JSON.parse(readFileSync(join(EXT, 'src', 'generated', 'openapi.json'), 'utf8')) as {
    paths: Record<string, { get: { parameters?: Array<{ name: string }> } }>;
  };

  it('the nine generated paths, re-rooted at the fixture namespace, are exactly the routes the front serves', async () => {
    const served = Object.keys(generated.paths).map((p) => p.replace('/client/client/', `${PREFIX}/`));
    expect(served.sort()).toEqual(Object.keys(canonical).map((k) => `${PREFIX}/${k}`).sort());
    // The fixture is `export * from client.ts`, so what the front serves is exactly client.ts's export list: a tenth
    // export would be a tenth served route that no request below probes for by name.
    const exportedRoutes = Object.keys(client).map((name) => name.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`));
    expect(exportedRoutes.sort()).toEqual(Object.keys(canonical).sort());
    for (const [op, params] of Object.entries(canonical)) {
      const documented = (generated.paths[`/client/client/${op}`]?.get.parameters ?? []).map((p) => p.name);
      expect(documented).toEqual(expect.arrayContaining(Object.keys(params)));
      const r = await get(`${PREFIX}/${op}?${q(params)}`);
      expect({ op, status: r.status }).toEqual({ op, status: 200 });
    }
  });

  it('every operation returns the bare JSON value (no { result } wrapper) equal to the direct call', async () => {
    const direct: Record<string, unknown> = {
      'list-sources': await client.listSources(),
      'get-schema': await client.getSchema('fake'),
      'get-overview': await client.getOverview('fake'),
      'get-node': await client.getNode('fake', 'n1'),
      'get-neighbourhood': await client.getNeighbourhood('fake', 'n1'),
      'get-community-members': await client.getCommunityMembers('fake', 'c1'),
      'get-edges-between': await client.getEdgesBetween('fake', 'a', 'b'),
      'list-nodes': await client.listNodes('fake'),
      'search-nodes': await client.searchNodes('fake', 'ab'),
    };
    for (const [op, params] of Object.entries(canonical)) {
      const r = await get(`${PREFIX}/${op}?${q(params)}`);
      expect({ op, body: r.json }).toEqual({ op, body: viaJson(direct[op]) });
    }
  });
});

describe('000454e5 AC-G78: list and numeric parameters over a real front', () => {
  const rels = [
    ['one value', 'A'],
    ['two values', 'A,B'],
    ['a value containing a comma', 'a,b'],
  ] as const;

  it.each(rels)('getNeighbourhood rels (%s) arrives split exactly as the direct call splits it', async (_label, value) => {
    const r = await get(`${PREFIX}/get-neighbourhood?${q({ sourceId: 'fake', nodeId: 'n1', rels: value, kinds: 'x,y', depth: 3, direction: 'out', maxNodes: 50, maxPerNode: 7 })}`);
    const direct = await client.getNeighbourhood('fake', 'n1', 3, 'out', value, 'x,y', 50, 7);
    expect(r.status).toBe(200);
    expect(r.json).toEqual(viaJson(direct));
    expect(((r.json as { nodes: Array<{ props: { rels: string[] } }> }).nodes[0]?.props.rels)).toEqual(value.split(','));
  });

  it('getEdgesBetween with 200 fromIds (36-character ids) equals the direct call', async () => {
    const ids = Array.from({ length: 200 }, (_, i) => `n${String(i).padStart(2, '0')}`.padEnd(36, 'x'));
    const to = ids.slice(0, 3);
    const r = await get(`${PREFIX}/get-edges-between?${q({ sourceId: 'fake', fromIds: ids.join(','), toIds: to.join(','), rels: 'A,B' })}`);
    const direct = await client.getEdgesBetween('fake', ids.join(','), to.join(','), 'A,B');
    expect(r.status).toBe(200);
    expect((r.json as { edges: unknown[] }).edges).toHaveLength(200);
    expect(r.json).toEqual(viaJson(direct));
  });

  it('201 ids on a side is a 400 E_BAD_REQUEST from the server layer', async () => {
    const ids = Array.from({ length: 201 }, (_, i) => `i${i}`).join(',');
    const r = await get(`${PREFIX}/get-edges-between?${q({ sourceId: 'fake', fromIds: ids, toIds: 'a' })}`);
    expect(r.status).toBe(400);
    expect((r.json as ApiBody).details?.domainCode).toBe('E_BAD_REQUEST');
  });

  it('numeric options are coerced from the query string (defaults make them plain numbers) and an out-of-range depth is rejected', async () => {
    const ok = await get(`${PREFIX}/get-neighbourhood?${q({ sourceId: 'fake', nodeId: 'n1', depth: 2, maxNodes: 5000 })}`);
    expect((ok.json as { clamped: unknown }).clamped).toEqual({ requestedMaxNodes: 5000, appliedMaxNodes: HARD_MAX_NODES });
    const bad = await get(`${PREFIX}/get-neighbourhood?${q({ sourceId: 'fake', nodeId: 'n1', depth: 7 })}`);
    expect(bad.status).toBe(400);
    expect((bad.json as ApiBody).details?.domainCode).toBe('E_BAD_REQUEST');
  });

  it('repeated-key arrays (rels=A&rels=B) are NOT accepted: apigen validates the parameter as a string (decision: comma-joined)', async () => {
    const r = await get(`${PREFIX}/get-neighbourhood?sourceId=fake&nodeId=n1&rels=A&rels=B`);
    expect(r.status).toBe(400);
    expect((r.json as ApiBody).message).toContain('data.rels');
  });

  it('the default 16 KiB request-head limit refuses 200 x 40-character ids per side with 431 (the launcher must raise it)', async () => {
    const ids = (p: string): string => Array.from({ length: 200 }, (_, i) => `${p}${i}`.padEnd(40, 'x')).join(',');
    const r = await get(`${PREFIX}/get-edges-between?${q({ sourceId: 'fake', fromIds: ids('f'), toIds: ids('t') })}`);
    expect(r.status).toBe(431);
  });
});

interface ApiBody {
  code: string;
  message: string;
  details?: { domainCode: string; retryable: boolean; sourceId?: string; hint?: string };
}

describe('000454e5 AC-G69: a domain error reaches the HTTP client with its details', () => {
  it('E_SOURCE_BUSY is status 500 with exactly { code, message, details: { domainCode, retryable, sourceId } }', async () => {
    const r = await get(`${PREFIX}/get-schema?${q({ sourceId: 'err-E_SOURCE_BUSY' })}`);
    expect(r.status).toBe(500);
    expect(r.json).toEqual({
      code: 'internal',
      message: 'fake E_SOURCE_BUSY from schema',
      details: { domainCode: 'E_SOURCE_BUSY', retryable: true, sourceId: 'err-E_SOURCE_BUSY' },
    });
  });

  const TABLE: Record<(typeof ERROR_CODE_LIST)[number], [number, ApiBody['code'], boolean]> = {
    E_BAD_REQUEST: [400, 'invalid_argument', false],
    E_NOT_FOUND: [404, 'not_found', false],
    E_FORBIDDEN_HOST: [403, 'permission_denied', false],
    E_METHOD_NOT_ALLOWED: [400, 'invalid_argument', false],
    E_UNSUPPORTED: [400, 'invalid_argument', false],
    E_SOURCE_UNAVAILABLE: [500, 'internal', true],
    E_SOURCE_BUSY: [500, 'internal', true],
    E_SOURCE_TIMEOUT: [500, 'internal', true],
    E_INTERNAL: [500, 'internal', false],
  };

  it.each(ERROR_CODE_LIST)('%s -> canonical status and body, byte-for-byte what the direct call throws', async (code) => {
    const [status, canonical, retryable] = TABLE[code];
    const r = await get(`${PREFIX}/get-schema?${q({ sourceId: `err-${code}` })}`);
    expect(r.status).toBe(status);
    expect(r.json).toEqual({
      code: canonical,
      message: `fake ${code} from schema`,
      details: { domainCode: code, retryable, sourceId: `err-${code}` },
    });
    const thrown = await client.getSchema(`err-${code}`).then(
      () => undefined,
      (e: { toJSON(): unknown }) => e.toJSON(),
    );
    expect(r.json).toEqual(viaJson(thrown));
  });

  it('an unknown source is 404 E_NOT_FOUND through the real front', async () => {
    const r = await get(`${PREFIX}/get-node?${q({ sourceId: 'missing', nodeId: 'n' })}`);
    expect(r.status).toBe(404);
    expect((r.json as ApiBody).details).toMatchObject({ domainCode: 'E_NOT_FOUND', sourceId: 'missing' });
  });
});

describe('000454e5 AC-G65(c): termination', () => {
  it('SIGTERM to the front stops it and its run child; zero processes carry the client path afterwards', async () => {
    expect(servedProcesses().length).toBe(2);
    await stopFront();
    const left = await until('every apigen process to exit', () => (servedProcesses().length === 0 ? [] : undefined), 10_000);
    expect(left).toEqual([]);
    expect(await exited).toEqual({ code: 0, signal: null });
  });
});
