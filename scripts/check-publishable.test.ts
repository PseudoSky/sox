/**
 * check-publishable.test.ts — regression test for the registry-existence gate (rule 2).
 *
 * The defect this locks shut: `check-publishable.ts` built its "published" set from the
 * workspace `private` flag and NEVER consulted the npm registry, so it reported OK while
 * `@adhd/sox-telemetry` — a hard `workspace:*` RUNTIME dependency of `store-adapter` and
 * `memory-core` — was E404 on npm. Changesets rewrites `workspace:*` to a concrete version
 * at publish, so that publish would have shipped a hard 404 to every consumer, and
 * transitively to `graph-store`.
 *
 * Each case builds a disposable fixture workspace and points the gate at a local fixture
 * registry (`--registry`), so the assertions do not depend on the live publish state of any
 * real package — a test that went green on its own the day `sox-telemetry` got published
 * would prove nothing.
 *
 * Cases:
 *   1. RED   — dep absent from the registry            → exit 1, names the dep
 *   2. GREEN — same tree, dep present on the registry  → exit 0
 *   3. dep absent BUT covered by a pending changeset   → exit 0, NOTE (publishes same run)
 *   4. registry has the packument but ZERO versions    → exit 1 (unpublished placeholder)
 *   5. --offline                                       → exit 1 (fail-closed, never green)
 *   6. registry unreachable                            → exit 1, UNVERIFIABLE (fail-closed)
 */

import { spawn, execFileSync } from 'node:child_process';
import { machineLocalPaths } from './machine-local-paths.js';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const REPO_ROOT = path.resolve(__dirname, '..');
const SCRIPT = path.join(REPO_ROOT, 'scripts', 'check-publishable.ts');

const CONSUMER = '@adhd/sox-fixture-consumer';
const DEP = '@adhd/sox-fixture-dep';

const tempRoots: string[] = [];
const servers: http.Server[] = [];

afterEach(async () => {
  for (const s of servers.splice(0)) {
    await new Promise<void>((resolve) => s.close(() => resolve()));
  }
  for (const d of tempRoots.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

/**
 * A workspace with one publishable consumer holding a `workspace:^` runtime dep on DEP.
 *
 * The range is `workspace:^`, NOT `workspace:*`, because the exact-pin rule rejects
 * `workspace:*` outright — a fixture using it can never reach an OK verdict, so every
 * green-path assertion below would be testing the pin rule instead of the registry gate.
 * The exact-pin rule gets its own dedicated case at the bottom of this file.
 */
function makeFixtureWorkspace(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'check-publishable-'));
  tempRoots.push(root);
  const write = (rel: string, json: unknown): void => {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, JSON.stringify(json, null, 2));
  };
  write('libs/consumer/package.json', {
    name: CONSUMER,
    version: '1.0.0',
    private: false,
    engines: { node: '>=20' },
    dependencies: { [DEP]: 'workspace:^' },
  });
  write('libs/dep/package.json', {
    name: DEP,
    version: '1.0.0',
    private: false,
    engines: { node: '>=20' },
  });
  return root;
}

/**
 * Fixture registry. `known` maps package name → packument (or null to 404).
 * Standing this up is what makes "simulate the published case" honest: the gate
 * has no test backdoor, it really performs an HTTP existence probe.
 */
async function startFixtureRegistry(
  known: Record<string, { versions: Record<string, unknown> } | null>,
): Promise<string> {
  const server = http.createServer((req, res) => {
    const name = decodeURIComponent((req.url ?? '/').slice(1));
    const entry = known[name];
    if (entry === undefined || entry === null) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'Not found' }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ name, ...entry }));
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  if (addr === null || typeof addr === 'string') throw new Error('no port');
  return `http://127.0.0.1:${addr.port}`;
}

/**
 * MUST be async: the fixture registry runs on this process's event loop, so a
 * blocking spawnSync here would deadlock — the child's probe could never be served.
 */
async function run(root: string, extraArgs: string[]): Promise<{ code: number; out: string }> {
  const env = { ...process.env };
  delete env['npm_config_registry'];
  const child = spawn('npx', ['tsx', SCRIPT, root, ...extraArgs], { cwd: REPO_ROOT, env });
  let out = '';
  child.stdout.on('data', (d: Buffer) => (out += d.toString()));
  child.stderr.on('data', (d: Buffer) => (out += d.toString()));
  const code = await new Promise<number>((resolve) => child.on('close', (c) => resolve(c ?? -1)));
  return { code, out };
}

describe('check-publishable — registry existence gate (rule 2)', () => {
  it('FAILS, naming the package, when an internal runtime dep does not exist on the registry', async () => {
    const root = makeFixtureWorkspace();
    const registry = await startFixtureRegistry({ [DEP]: null });

    const { code, out } = await run(root, ['--registry', registry]);

    expect(code).toBe(1);
    expect(out).toContain('DOES NOT EXIST');
    expect(out).toContain(DEP);
    // The offending PAIR must be named, not just the missing package.
    expect(out).toContain('libs/consumer/package.json');
  }, 60_000);

  it('PASSES on the identical tree once that dep exists on the registry', async () => {
    const root = makeFixtureWorkspace();
    const registry = await startFixtureRegistry({ [DEP]: { versions: { '1.0.0': {} } } });

    const { code, out } = await run(root, ['--registry', registry]);

    expect(out).not.toContain('DOES NOT EXIST');
    expect(out).toContain('check-publishable: OK');
    expect(code).toBe(0);
  }, 60_000);

  it('PASSES with a NOTE when the missing dep has a pending changeset (publishes in the same run)', async () => {
    const root = makeFixtureWorkspace();
    fs.mkdirSync(path.join(root, '.changeset'), { recursive: true });
    fs.writeFileSync(
      path.join(root, '.changeset', 'brave-pandas-sing.md'),
      `---\n'${DEP}': minor\n---\n\nFirst publish.\n`,
    );
    const registry = await startFixtureRegistry({ [DEP]: null });

    const { code, out } = await run(root, ['--registry', registry]);

    expect(out).toContain('NOTE');
    expect(out).toContain('pending changeset');
    expect(code).toBe(0);
  }, 60_000);

  it('FAILS when the registry knows the name but has zero published versions', async () => {
    const root = makeFixtureWorkspace();
    const registry = await startFixtureRegistry({ [DEP]: { versions: {} } });

    const { code, out } = await run(root, ['--registry', registry]);

    expect(code).toBe(1);
    expect(out).toContain('zero published versions');
  }, 60_000);

  it('FAILS CLOSED in --offline mode rather than degrading to green', async () => {
    const root = makeFixtureWorkspace();
    // Registry would say "published" — offline must STILL fail, because it did not ask.
    const registry = await startFixtureRegistry({ [DEP]: { versions: { '1.0.0': {} } } });

    const { code, out } = await run(root, ['--registry', registry, '--offline']);

    expect(code).toBe(1);
    expect(out).toContain('OFFLINE MODE');
    expect(out).toContain('UNVERIFIED');
  }, 60_000);

  it('FAILS CLOSED when the registry is unreachable (never assumes published)', async () => {
    const root = makeFixtureWorkspace();
    // Bind and immediately release a port so nothing is listening on it.
    const dead = await startFixtureRegistry({});
    for (const s of servers.splice(0)) {
      await new Promise<void>((resolve) => s.close(() => resolve()));
    }

    const { code, out } = await run(root, ['--registry', dead, '--probe-timeout-ms', '2000']);

    expect(code).toBe(1);
    expect(out).toContain('UNVERIFIABLE');
    expect(out).toContain('fails closed');
  }, 60_000);
});

describe('check-publishable — exact-pin rule', () => {
  /**
   * Coverage that the fixture change above would otherwise have dropped. The registry-gate
   * cases moved off `workspace:*` precisely because this rule rejects it, so the rule needs
   * its own case or nothing proves it still fires.
   */
  it('FAILS on a `workspace:*` runtime dep even when that dep IS published', async () => {
    const root = makeFixtureWorkspace();
    // Re-pin to the exact shape the rule exists to reject.
    const pkg = path.join(root, 'libs/consumer/package.json');
    const json = JSON.parse(fs.readFileSync(pkg, 'utf8')) as { dependencies: Record<string, string> };
    json.dependencies[DEP] = 'workspace:*';
    fs.writeFileSync(pkg, JSON.stringify(json, null, 2));

    // Published, so rule 2 is satisfied and CANNOT be what turns this red.
    const registry = await startFixtureRegistry({ [DEP]: { versions: { '1.0.0': {} } } });

    const { code, out } = await run(root, ['--registry', registry]);

    expect(out).not.toContain('DOES NOT EXIST');
    expect(out).toContain('EXACT pin');
    expect(out).toContain('libs/consumer/package.json');
    expect(code).toBe(1);
  }, 60_000);

  it('PASSES on the identical published tree with `workspace:^` (negative control)', async () => {
    // Same tree, same registry, only the range differs — so a green here proves the failure
    // above is attributable to the pin shape and nothing else.
    const root = makeFixtureWorkspace();
    const registry = await startFixtureRegistry({ [DEP]: { versions: { '1.0.0': {} } } });

    const { code, out } = await run(root, ['--registry', registry]);

    expect(out).not.toContain('EXACT pin');
    expect(out).toContain('check-publishable: OK');
    expect(code).toBe(0);
  }, 60_000);
});

const consumer = (repo: string) => ({ sox: { externalConsumers: [{ name: 'x', repo }] } });

describe('check-publishable — machine-local path rule', () => {
  it('FAILS for a stale dist/package.json that would ship beside a clean source manifest', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'check-publishable-dist-'));
    tempRoots.push(root);
    fs.mkdirSync(path.join(root, 'libs/one/dist'), { recursive: true });
    const base = { name: '@adhd/sox-fixture-one', version: '1.0.0', engines: { node: '>=20' } };
    fs.writeFileSync(path.join(root, 'libs/one/package.json'), JSON.stringify(base));
    fs.writeFileSync(path.join(root, 'libs/one/dist/package.json'), JSON.stringify({ ...base, ...consumer('/Users/s/x') }));

    const { code, out } = await run(root, ['--registry', await startFixtureRegistry({})]);

    expect(out).toContain('libs/one/dist/package.json: sox.externalConsumers.0.repo');
    expect(code).toBe(1);
  }, 60_000);

  it('this repository: no published source manifest holds a machine-local path', () => {
    const files = execFileSync('git', ['ls-files', '--', '*package.json'], { cwd: REPO_ROOT, encoding: 'utf8' });
    const found = files
      .split('\n')
      .filter((f) => /^(libs|apps|extensions|packages|tools)\//.test(f))
      .flatMap((f) => {
        const manifest = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, f), 'utf8')) as { private?: boolean };
        if (manifest.private === true) return [];
        return machineLocalPaths(manifest).map((hit) => `${f}: ${hit.field} = ${hit.value}`);
      });

    expect(found).toEqual([]);
  });

  // atomic-tsc writes dist/package.json, which ships in the tarball. A cached
  // build whose inputs omit package.json restores the previous manifest.
  it('this repository: every build that writes dist/package.json is keyed on package.json', () => {
    const files = execFileSync('git', ['ls-files', '--', '*project.json'], { cwd: REPO_ROOT, encoding: 'utf8' });
    const stale = files
      .split('\n')
      .filter(Boolean)
      .filter((f) => {
        const build = (
          JSON.parse(fs.readFileSync(path.join(REPO_ROOT, f), 'utf8')) as {
            targets?: { build?: { executor?: string; inputs?: unknown[] } };
          }
        ).targets?.build;
        if (!build?.executor?.endsWith(':atomic-tsc') || !build.inputs) return false;
        // The named sets `default` and `production` cover the whole project root.
        return !build.inputs.some(
          (i) => i === 'default' || i === 'production' || i === '{projectRoot}/package.json',
        );
      });

    expect(stale).toEqual([]);
  });

  /** One published package whose manifest is `extra` on top of a clean base. */
  async function gate(extra: Record<string, unknown>, dir = 'libs/one'): Promise<{ code: number; out: string }> {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'check-publishable-paths-'));
    tempRoots.push(root);
    const full = path.join(root, dir, 'package.json');
    fs.mkdirSync(path.dirname(full), { recursive: true });
    const base = { name: '@adhd/sox-fixture-one', version: '1.0.0', engines: { node: '>=20' } };
    fs.writeFileSync(full, JSON.stringify({ ...base, ...extra }));
    return run(root, ['--registry', await startFixtureRegistry({})]);
  }

  it.each(['/Users/someone/dev/adhd', '/home/runner/work', '~/dev/adhd', 'C:\\dev\\adhd', 'file:///Users/someone/x.tgz'])(
    'FAILS, naming the manifest and the field, for %s',
    async (local) => {
      const { code, out } = await gate(consumer(local));

      expect(out).toContain('libs/one/package.json: sox.externalConsumers.0.repo');
      expect(code).toBe(1);
    },
    60_000,
  );

  it('FAILS for a published package outside the @adhd/sox- scope too', async () => {
    const { code, out } = await gate({ name: 'other-package', ...consumer('/Users/someone/x') });

    expect(out).toContain('machine-local path');
    expect(code).toBe(1);
  }, 60_000);

  it('FAILS for a path embedded in a script command', async () => {
    const { code, out } = await gate({ scripts: { postinstall: 'node /Users/someone/x.js' } });

    expect(out).toContain('scripts.postinstall');
    expect(code).toBe(1);
  }, 60_000);

  it('PASSES owner/name, relative paths, URLs and a private package', async () => {
    const ok = await gate({
      ...consumer('PseudoSky/adhd'),
      main: './dist/index.js',
      homepage: 'https://github.com/PseudoSky/sox/tree/main/libs/home/x',
      exports: { './package.json': './package.json' },
    });
    const priv = await gate({ private: true, ...consumer('/Users/someone/x') });

    expect(ok.out).toContain('check-publishable: OK');
    expect(ok.code).toBe(0);
    expect(priv.code).toBe(0);
  }, 60_000);
});
