/**
 * Failure mode guarded: the static server leaks or hangs: a client that aborts mid-download (or a stream that errors after
 * it opened) leaves the file descriptor open and the `serve()` promise unresolved; a symlink inside the web root serves a
 * file outside it; dotfiles and `..` segments are served or earn the immutable cache header; a response carries no
 * browser-hardening headers; an attacker-controlled path is logged unbounded.
 * Tier: S (real http server and real files in a temp directory; the read stream is the real `fs.createReadStream`, wrapped
 * only to observe it and to inject one post-open error).
 * Gap statement: none above S needed; a double stands in for no boundary the static server does not own.
 * Cites: item 29965fde (G-5), static review m1, security review F3, F5, F8; AC-G37 (the bundled app is served from loopback only),
 * AC-G86 (read-only; the web root is never escaped).
 * Correction bucket (same item): B1 containment at a filesystem-root base, B2 a client abort is not "served", B3 separator-hiding dot segments.
 * Tags: security, resource-leak
 *
 * Light risk map:
 *   m1 (AC-G73 spirit: no leaked handles) -> fd left open after a client abort; `serve()` never settling after an abort or a post-open error.
 *   F3 (AC-G86) -> a symlink escape served 200; a dotfile or `..` path served; `/assets/../x` getting `immutable`.
 *   F5 (AC-G37) -> static responses without nosniff / CORP / CSP / X-Frame-Options.
 *   F8 -> a 5 000-character path written to the log verbatim.
 */
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import type fsType from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { log } from '@adhd/sox-telemetry';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createStaticServer, isInside } from '../src/launcher/static';
import type { StaticOutcome } from '../src/launcher/static';

const observed: { streams: fsType.ReadStream[]; failAfterOpen: boolean } = { streams: [], failAfterOpen: false };
vi.mock('node:fs', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:fs')>();
  const createReadStream = (...args: Parameters<typeof original.createReadStream>): fsType.ReadStream => {
    const stream = original.createReadStream(...args);
    observed.streams.push(stream);
    if (observed.failAfterOpen) stream.once('open', () => stream.destroy(new Error('EIO injected after open')));
    return stream;
  };
  return { ...original, createReadStream };
});

const ID = '29965fde';
const servers: http.Server[] = [];
afterEach(() => {
  observed.streams.length = 0;
  observed.failAfterOpen = false;
  vi.restoreAllMocks();
  for (const s of servers.splice(0)) {
    s.closeAllConnections();
    s.close();
  }
});

function makeRoot(): { root: string; outside: string } {
  const parent = mkdtempSync(join(tmpdir(), 'ge-static-'));
  const root = join(parent, 'web');
  const outside = join(parent, 'outside');
  mkdirSync(join(root, 'assets'), { recursive: true });
  mkdirSync(outside);
  writeFileSync(join(root, 'index.html'), '<!doctype html><title>x</title>');
  writeFileSync(join(root, 'assets', 'app.abc.js'), 'console.log(1)');
  writeFileSync(join(root, '.env'), 'SECRET=1');
  writeFileSync(join(root, 'assets', '.hidden.js'), 'SECRET=2');
  writeFileSync(join(outside, 'secret.txt'), 'TOP-SECRET');
  symlinkSync(join(outside, 'secret.txt'), join(root, 'leak.txt'));
  symlinkSync(outside, join(root, 'linkdir'));
  return { root, outside };
}

interface Served {
  port: number;
  outcomes: Array<Promise<StaticOutcome>>;
}
async function serveStatic(root: string): Promise<Served> {
  const statics = createStaticServer(root);
  const outcomes: Array<Promise<StaticOutcome>> = [];
  const server = http.createServer((req, res) => {
    const outcome = statics.serve(req.url ?? '/', res);
    outcomes.push(outcome);
    void outcome.then((o) => {
      if (o !== 'served' && !res.headersSent) {
        res.writeHead(o === 'forbidden' ? 400 : 404);
        res.end(o);
      }
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { port: (server.address() as { port: number }).port, outcomes };
}
function get(port: number, path: string): Promise<{ status: number; headers: http.IncomingHttpHeaders; text: string }> {
  return new Promise((resolve, reject) => {
    http
      .get({ host: '127.0.0.1', port, path }, (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (d: string) => (text += d));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, text }));
      })
      .once('error', reject);
  });
}
async function settles<T>(promise: Promise<T>, ms: number): Promise<'settled' | 'pending'> {
  return Promise.race([promise.then(() => 'settled' as const, () => 'settled' as const), new Promise<'pending'>((r) => setTimeout(() => r('pending'), ms))]);
}

describe(`${ID} AC-G73 hardening m1: a download that ends abnormally releases the file descriptor and settles serve()`, () => {
  it('a client that aborts mid-download destroys the read stream and serve() settles', async () => {
    const { root } = makeRoot();
    writeFileSync(join(root, 'big.bin'), Buffer.alloc(24 * 1024 * 1024, 7));
    const { port, outcomes } = await serveStatic(root);
    const req = http.get({ host: '127.0.0.1', port, path: '/big.bin' });
    req.once('error', () => undefined); // the abort below surfaces as ECONNRESET on this side; nothing to assert on it
    await new Promise<void>((resolve) =>
      req.once('response', (res) => {
        res.once('data', () => {
          req.destroy();
          resolve();
        });
      }),
    );
    expect(await settles(outcomes[0] as Promise<StaticOutcome>, 3_000)).toBe('settled');
    expect(observed.streams).toHaveLength(1);
    expect(observed.streams[0]?.destroyed).toBe(true);
  });

  it('a stream error after the file opened destroys the response, and serve() settles', async () => {
    const { root } = makeRoot();
    observed.failAfterOpen = true;
    const { port, outcomes } = await serveStatic(root);
    await get(port, '/assets/app.abc.js').then(
      () => undefined,
      () => undefined, // the broken connection is the expected client-side symptom
    );
    expect(await settles(outcomes[0] as Promise<StaticOutcome>, 3_000)).toBe('settled');
    expect(observed.streams[0]?.destroyed).toBe(true);
  });
});

describe(`${ID} AC-G86 hardening F3: nothing outside the web root, no dotfiles, no dot segments`, () => {
  it.each(['/leak.txt', '/linkdir/secret.txt', '/linkdir%2fsecret.txt'])('%s: a symlink out of the web root is refused', async (path) => {
    const { root } = makeRoot();
    const { port } = await serveStatic(root);
    const r = await get(port, path);
    expect({ path, leaked: r.text.includes('TOP-SECRET') }).toEqual({ path, leaked: false });
    expect({ path, status: r.status }).not.toEqual({ path, status: 200 });
  });

  it.each(['/.env', '/%2eenv', '/assets/.hidden.js', '/.git/config', '/assets/%2ehidden.js'])('%s: a dotfile segment is refused', async (path) => {
    const { root } = makeRoot();
    const { port } = await serveStatic(root);
    const r = await get(port, path);
    expect({ path, status: r.status, leaked: r.text.includes('SECRET=') }).toEqual({ path, status: 400, leaked: false });
  });

  it('/assets/../index.html is refused and never carries the immutable cache header', async () => {
    const { root } = makeRoot();
    const { port } = await serveStatic(root);
    const r = await get(port, '/assets/../index.html');
    expect(r.status).not.toBe(200);
    expect(r.headers['cache-control']).toBeUndefined();
  });

  it('a symlink that stays inside the web root is still served', async () => {
    const { root } = makeRoot();
    symlinkSync(join(root, 'assets', 'app.abc.js'), join(root, 'alias.js'));
    const { port } = await serveStatic(root);
    const r = await get(port, '/alias.js');
    expect(r.status).toBe(200);
    expect(r.text).toBe('console.log(1)');
  });

  it('the hashed asset keeps the immutable header and the app shell stays no-cache', async () => {
    const { root } = makeRoot();
    const { port } = await serveStatic(root);
    expect((await get(port, '/assets/app.abc.js')).headers['cache-control']).toBe('public, max-age=31536000, immutable');
    expect((await get(port, '/some/route')).headers['cache-control']).toBe('no-cache');
  });
});

describe(`${ID} AC-G37 hardening F5: static responses carry the browser-hardening headers`, () => {
  it.each(['/', '/assets/app.abc.js'])('%s: nosniff, same-origin CORP, frame denial and the restrictive CSP', async (path) => {
    const { root } = makeRoot();
    const { port } = await serveStatic(root);
    const r = await get(port, path);
    expect(r.status).toBe(200);
    expect(r.headers['x-content-type-options']).toBe('nosniff');
    expect(r.headers['cross-origin-resource-policy']).toBe('same-origin');
    expect(r.headers['x-frame-options']).toBe('DENY');
    expect(r.headers['content-security-policy']).toBe(
      "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; worker-src 'self' blob:; connect-src 'self'; frame-ancestors 'none'",
    );
  });
});

describe(`${ID} AC-G37 hardening F8: attacker-controlled paths are truncated before they are logged`, () => {
  it('a 5 000-character malformed escape is logged at most 256 characters long', async () => {
    const { root } = makeRoot();
    const debug = vi.spyOn(log, 'debug').mockImplementation(() => undefined);
    const statics = createStaticServer(root);
    const outcome = await statics.serve(`/${'%E0%A4%A'.repeat(600)}`, {} as http.ServerResponse);
    expect(outcome).toBe('forbidden');
    const fields = debug.mock.calls.flatMap((call) => Object.values((call[1] ?? {}) as Record<string, unknown>));
    const logged = fields.filter((v): v is string => typeof v === 'string' && v.includes('%E0%A4%A'));
    expect(logged.length).toBeGreaterThan(0);
    for (const value of logged) expect(value.length).toBeLessThanOrEqual(256);
  });
});

describe(`${ID} AC-G86 hardening B1: containment is a path-relation test, not a string-prefix test`, () => {
  it.each([
    ['/', '/', true],
    ['/', '/etc/passwd', true],
    ['/', '/a', true],
    ['/a/web', '/a/web', true],
    ['/a/web', '/a/web/assets/x.js', true],
    ['/a/web', '/a/web/..hidden', true],
    ['/a/web', '/a/web-evil/x', false],
    ['/a/web', '/a/web-evil', false],
    ['/a/web', '/a', false],
    ['/a/web', '/a/web/../other', false],
    ['/a/web', '/', false],
  ])('isInside(%s, %s) is %s', (base, target, expected) => {
    expect({ base, target, inside: isInside(base, target) }).toEqual({ base, target, inside: expected });
  });
});

describe(`${ID} AC-G37 hardening B2: a client abort mid-stream is not reported as served and leaves a trace`, () => {
  it('a response closed before it finished settles aborted and logs a clipped trace line', async () => {
    const { root } = makeRoot();
    writeFileSync(join(root, 'big.bin'), Buffer.alloc(4 * 1024 * 1024, 7));
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => undefined);
    // A sink that accepts the first chunk and then never drains: the stream is mid-flight when the "client" goes away.
    const sink = new Writable({ highWaterMark: 1024, write: () => undefined }) as unknown as http.ServerResponse;
    (sink as unknown as { writeHead: () => void }).writeHead = () => undefined;
    const outcome = createStaticServer(root).serve('/big.bin', sink);
    await new Promise((resolve) => setTimeout(resolve, 100));
    sink.destroy();
    expect(await outcome).toBe('aborted');
    const traced = warn.mock.calls.filter((call) => String(call[0]).includes('static'));
    expect(traced.length).toBeGreaterThan(0);
    for (const value of traced.flatMap((call) => Object.values((call[1] ?? {}) as Record<string, unknown>)))
      if (typeof value === 'string') expect(value.length).toBeLessThanOrEqual(256);
  });

  it('a response that finished before it closed still settles served', async () => {
    const { root } = makeRoot();
    const { port, outcomes } = await serveStatic(root);
    expect((await get(port, '/assets/app.abc.js')).status).toBe(200);
    expect(await outcomes[0]).toBe('served');
  });
});

describe(`${ID} AC-G86 hardening B3: separators cannot hide a dot segment`, () => {
  // Non-reproduction (pre-fix these already answer 400): every segment here starts with '.' after decoding, whichever separator is used.
  it.each(['/..%5cx', '/.%5c.', '/%2e%2e%5cx', '/a%2f..%2fb', '/a%2f.%2fb', '/assets%2f..%2findex.html'])('%s: refused', async (path) => {
    const { root } = makeRoot();
    const { port } = await serveStatic(root);
    const r = await get(port, path);
    expect({ path, status: r.status }).toEqual({ path, status: 400 });
  });

  // Reproduces: a backslash-delimited dot segment that does not lead the path was accepted (a plain filename on POSIX, a separator on win32).
  it.each(['/a%5c..%5cb', '/a%5c.hidden', '/assets%5c..%5cindex.html'])('%s: a backslash-joined dot segment is refused', async (path) => {
    const { root } = makeRoot();
    const { port } = await serveStatic(root);
    const r = await get(port, path);
    expect({ path, status: r.status }).toEqual({ path, status: 400 });
  });
});
