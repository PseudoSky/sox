/**
 * Failure mode guarded: the launcher is configured from somewhere other than the typed, host-injected `SOX_CONFIG_*` values,
 * accepts config the runtime would reject (so the failure shows up per request instead of at startup), starts with an
 * unknown flavor, or ships a manifest the host would not accept or that drifts from the documented config surface.
 * Tier: S (pure parsing over injected objects; a syntax-tree scan of this extension's launcher sources; the repo's own
 * manifest validator run as a subprocess over a copy of the manifest).
 * Gap statement: none required at tier S. (The validator runs against a hermetic copy with a stub entrypoint, so this file
 * does not depend on `nx build` having run; `dist/index.js` itself is checked by the build step and the smoke test.)
 * Cites: item 29965fde (G-5), AC-G36 (no env reads except SOX_CONFIG_*; ADR-0013), AC-G72 (manifest + config schema +
 * unknown flavor is a startup error).
 * Tags: contract
 *
 * Red records (seeded fault -> `npx nx test graph-explorer` exit 1 -> `git restore` -> exit 0; first failing assertion named): drop maxHeaderSize from the listener options -> "the listener options carry maxHeaderSize ..." and the e2e "200 ids of 40 characters"; reap before the bind -> "a second instance on the same port ... neither reaps nor spawns"; drop the Host check -> "every disallowed Host gets 403 ..."; forward non-GET -> "DELETE /api/** answers 405 ..."; drop the "+ sep" traversal guard -> "path traversal never leaves the web root ..."; SIGKILL at the full stop_timeout_ms -> "a child that ignores SIGTERM is SIGKILLed ... minus the safety margin"; ignore an unexpected child exit -> "an unexpected child exit: health is 503 unhealthy first ..."; spread process.env into the child env -> "the env argument is exactly the explicit object" and the AC-G36 source scans.
 *
 * Light risk map:
 *   AC-G36 -> any `process.env` use in `src/launcher/**` other than a named `SOX_CONFIG_*` element read in main.ts; a spread,
 *             a destructure or a whole-object pass of the environment; an `env` import from node:process.
 *   AC-G72 -> a manifest key outside {port, idle_release_ms, query_timeout_ms, sources}; wrong defaults; singleton false; a health
 *             endpoint that is not /_meta/health; a flavor list that drifts from the runtime's; an unknown flavor accepted.
 */
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { resolveExtensionDir } from '@adhd/sox-host-runtime';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import { buildLauncher } from '../src/launcher/bootstrap';
import type { Platform } from '../src/launcher/bootstrap';
import { DEFAULT_TIMING } from '../src/launcher/launcher';
import {
  DEFAULT_IDLE_RELEASE_MS,
  DEFAULT_PORT,
  DEFAULT_QUERY_TIMEOUT_MS,
  DEFAULT_STOP_TIMEOUT_MS,
  KNOWN_FLAVORS,
  LauncherConfigError,
  readLauncherConfig,
} from '../src/launcher/config';
import { BUILTIN_FLAVORS, createRegistry, readConfig } from '../src/runtime';

vi.setConfig({ testTimeout: 60_000 });

const ID = '29965fde';
const EXT = resolve(__dirname, '..');
const REPO = resolve(EXT, '..', '..', '..');
const LAUNCHER_SRC = join(EXT, 'src', 'launcher');
const ENTRY_SRC = join(EXT, 'src', 'index.ts');
const walk = (dir: string): string[] =>
  readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    return statSync(p).isDirectory() ? walk(p) : p.endsWith('.ts') ? [p] : [];
  });
const launcherFiles = (): string[] => [...walk(LAUNCHER_SRC), ENTRY_SRC];

describe(`${ID} AC-G72: launcher config (typed, SOX_CONFIG_* only) and the unknown-flavor startup error`, () => {
  it('defaults are the manifest defaults: port 3199, idle_release_ms 30000, query_timeout_ms 10000, no sources, stop 5000', () => {
    expect(readLauncherConfig({})).toEqual({ port: 3199, idleReleaseMs: 30_000, queryTimeoutMs: 10_000, stopTimeoutMs: 5_000, sourcesJson: '[]' });
    expect([DEFAULT_PORT, DEFAULT_IDLE_RELEASE_MS, DEFAULT_QUERY_TIMEOUT_MS, DEFAULT_STOP_TIMEOUT_MS]).toEqual([3199, 30_000, 10_000, 5_000]);
  });

  it('reads the five injected keys and ignores every other variable, including the retired bind_address/auth_token/poll_ms', () => {
    const sources = [{ id: 'mem', label: 'Memory', flavor: 'graph-store', dbPath: '/db/memory.db' }];
    const cfg = readLauncherConfig({
      SOX_CONFIG_PORT: '4100',
      SOX_CONFIG_IDLE_RELEASE_MS: '1500',
      SOX_CONFIG_QUERY_TIMEOUT_MS: '250',
      SOX_CONFIG_STOP_TIMEOUT_MS: '7000',
      SOX_CONFIG_SOURCES: JSON.stringify(sources),
      SOX_CONFIG_BIND_ADDRESS: '0.0.0.0',
      SOX_CONFIG_AUTH_TOKEN: 't',
      SOX_CONFIG_POLL_MS: '5',
    } as never);
    expect(cfg).toEqual({ port: 4100, idleReleaseMs: 1500, queryTimeoutMs: 250, stopTimeoutMs: 7000, sourcesJson: JSON.stringify(sources) });
  });

  it.each([
    ['port zero', { SOX_CONFIG_PORT: '0' }, /port must be a positive integer <= 65535/],
    ['port above 65535', { SOX_CONFIG_PORT: '65536' }, /port must be a positive integer <= 65535/],
    ['fractional port', { SOX_CONFIG_PORT: '3.5' }, /port must be a positive integer/],
    ['non-numeric port', { SOX_CONFIG_PORT: 'abc' }, /port must be a positive integer/],
    ['zero timeout', { SOX_CONFIG_QUERY_TIMEOUT_MS: '0' }, /query_timeout_ms must be a positive integer/],
    ['fractional idle', { SOX_CONFIG_IDLE_RELEASE_MS: '1.5' }, /idle_release_ms must be a positive integer/],
    ['negative stop timeout', { SOX_CONFIG_STOP_TIMEOUT_MS: '-1' }, /stop_timeout_ms must be a positive integer/],
    ['sources not JSON', { SOX_CONFIG_SOURCES: '{' }, /not valid JSON/],
    ['sources not an array', { SOX_CONFIG_SOURCES: '{}' }, /must be a JSON array/],
    ['unknown flavor', { SOX_CONFIG_SOURCES: '[{"id":"a","flavor":"postgres"}]' }, /unknown source flavor 'postgres' for source 'a'/],
    ['duplicate id', { SOX_CONFIG_SOURCES: '[{"id":"a","flavor":"gitnexus"},{"id":"a","flavor":"gitnexus"}]' }, /duplicate id 'a'/],
    ['entry not an object', { SOX_CONFIG_SOURCES: '[1]' }, /sources\[0\] must be an object/],
    ['missing id', { SOX_CONFIG_SOURCES: '[{"flavor":"gitnexus"}]' }, /id must be a non-empty string/],
  ])('startup error: %s', (_label, env, message) => {
    expect(() => readLauncherConfig(env)).toThrow(message);
    expect(() => readLauncherConfig(env)).toThrow(LauncherConfigError);
  });

  it('an unknown flavor fails composition before anything is bound, reaped or spawned', () => {
    const touched: string[] = [];
    const platform: Platform = {
      moduleDir: join(EXT, 'src', 'launcher'),
      resolveCli: () => join(REPO, 'node_modules', '@adhd', 'apigen-cli', 'package.json'),
      host: { path: '/bin', home: '/h', tmpdir: '/t' },
      spawn: () => {
        touched.push('spawn');
        throw new Error('must not spawn');
      },
      bind: async () => {
        touched.push('listen');
        return { ok: true };
      },
      reap: async () => {
        touched.push('reap');
      },
      pickPort: async () => 1,
      createServer: () => {
        touched.push('createServer');
        throw new Error('must not create a server');
      },
      probe: async () => ({ ok: false, reason: 'x' }),
      exit: () => undefined,
      timing: DEFAULT_TIMING,
    };
    expect(() => buildLauncher({ SOX_CONFIG_SOURCES: '[{"id":"a","flavor":"redis"}]' }, platform)).toThrow(/unknown source flavor 'redis'/);
    expect(touched).toEqual([]);
  });

  it('KNOWN_FLAVORS is the runtime flavor table (drift guard: a flavor added to one and not the other fails here)', () => {
    expect([...KNOWN_FLAVORS].sort()).toEqual(Object.keys(BUILTIN_FLAVORS).sort());
  });

  it('differential: for every sample, the launcher parser accepts exactly what the runtime parser + registry accepts', () => {
    const samples: Array<Record<string, string>> = [
      {},
      { SOX_CONFIG_SOURCES: '' },
      { SOX_CONFIG_SOURCES: '[]' },
      { SOX_CONFIG_SOURCES: '[{"id":"a","flavor":"graph-store","dbPath":"/x.db"}]' },
      { SOX_CONFIG_SOURCES: '[{"id":"a","flavor":"gitnexus","repo":"r"},{"id":"b","flavor":"graph-store","dbPath":"/y"}]' },
      { SOX_CONFIG_SOURCES: '[{"id":"a","flavor":"nope"}]' },
      { SOX_CONFIG_SOURCES: '[{"id":"a","flavor":"gitnexus"},{"id":"a","flavor":"gitnexus"}]' },
      { SOX_CONFIG_SOURCES: '[{"flavor":"gitnexus"}]' },
      { SOX_CONFIG_SOURCES: '[{"id":"","flavor":"gitnexus"}]' },
      { SOX_CONFIG_SOURCES: '[null]' },
      { SOX_CONFIG_SOURCES: '"text"' },
      { SOX_CONFIG_SOURCES: '{' },
      { SOX_CONFIG_IDLE_RELEASE_MS: '0' },
      { SOX_CONFIG_IDLE_RELEASE_MS: '12' },
      { SOX_CONFIG_QUERY_TIMEOUT_MS: '-3' },
      { SOX_CONFIG_QUERY_TIMEOUT_MS: '99' },
      { SOX_CONFIG_QUERY_TIMEOUT_MS: 'ten' },
    ];
    const launcherOk = (env: Record<string, string>): boolean => {
      try {
        readLauncherConfig(env);
        return true;
      } catch (error) {
        expect(error).toBeInstanceOf(LauncherConfigError);
        return false;
      }
    };
    const runtimeOk = (env: Record<string, string>): boolean => {
      try {
        createRegistry({ config: readConfig(env), flavors: BUILTIN_FLAVORS });
        return true;
      } catch (error) {
        expect(error).toBeInstanceOf(Error);
        return false;
      }
    };
    for (const env of samples) expect({ env, accepted: launcherOk(env) }).toEqual({ env, accepted: runtimeOk(env) });
  });

  it('what the child is handed round-trips through the runtime parser to the same sources', () => {
    const sources = [{ id: 'mem', label: 'Memory', flavor: 'graph-store', dbPath: '/db/memory.db' }, { id: 'code', flavor: 'gitnexus', repo: 'sox' }];
    const cfg = readLauncherConfig({ SOX_CONFIG_SOURCES: JSON.stringify(sources), SOX_CONFIG_IDLE_RELEASE_MS: '1500', SOX_CONFIG_QUERY_TIMEOUT_MS: '250' });
    const child = readConfig({ SOX_CONFIG_SOURCES: cfg.sourcesJson, SOX_CONFIG_IDLE_RELEASE_MS: String(cfg.idleReleaseMs), SOX_CONFIG_QUERY_TIMEOUT_MS: String(cfg.queryTimeoutMs) });
    expect(child.idleReleaseMs).toBe(1500);
    expect(child.queryTimeoutMs).toBe(250);
    expect(child.sources.map((s) => s.id)).toEqual(['mem', 'code']);
  });
});

interface Manifest {
  id: string;
  type: string;
  entrypoint: string;
  lifecycle: { singleton: boolean; background: boolean; stop_timeout_ms: number; health: { type: string; endpoint: string } };
  config_schema: { additionalProperties: boolean; properties: Record<string, { type: string; 'x-sox-default': unknown; items?: { properties: { flavor: { enum: string[] } } } }> };
}
const manifest = JSON.parse(readFileSync(join(EXT, 'extension.json'), 'utf8')) as Manifest;

describe(`${ID} AC-G72: extension.json`, () => {
  it('is a singleton background service with an http-get health check on /_meta/health', () => {
    expect(manifest.id).toBe('graph-explorer');
    expect(manifest.type).toBe('service');
    expect(manifest.lifecycle.singleton).toBe(true);
    expect(manifest.lifecycle.background).toBe(true);
    expect(manifest.lifecycle.health.type).toBe('http-get');
    expect(manifest.lifecycle.health.endpoint).toBe('http://127.0.0.1:${PORT:-3199}/_meta/health');
    expect(manifest.lifecycle.stop_timeout_ms).toBe(DEFAULT_STOP_TIMEOUT_MS);
    expect(manifest.entrypoint).toBe('dist/index.js');
  });

  it('the entrypoint resolves to the extension directory under the host\'s own rule, so the installed manifest is found (smoke: enable)', () => {
    const entry = join(EXT, manifest.entrypoint);
    expect(resolveExtensionDir(`file://${entry}`, REPO)).toBe(EXT);
    expect(existsSync(join(EXT, 'src', 'index.ts'))).toBe(true); // dist/index.js is compiled from this file
  });

  it('config_schema is exactly {port, idle_release_ms, query_timeout_ms, sources} with the documented defaults, closed to anything else', () => {
    const props = manifest.config_schema.properties;
    expect(Object.keys(props).sort()).toEqual(['idle_release_ms', 'port', 'query_timeout_ms', 'sources']);
    expect(manifest.config_schema.additionalProperties).toBe(false);
    expect({ port: props['port']?.['x-sox-default'], idle: props['idle_release_ms']?.['x-sox-default'], query: props['query_timeout_ms']?.['x-sox-default'], sources: props['sources']?.['x-sox-default'] }).toEqual({
      port: DEFAULT_PORT,
      idle: DEFAULT_IDLE_RELEASE_MS,
      query: DEFAULT_QUERY_TIMEOUT_MS,
      sources: [],
    });
    expect(props['sources']?.type).toBe('array');
    expect(props['sources']?.items?.properties.flavor.enum.sort()).toEqual([...KNOWN_FLAVORS].sort());
  });

  /** The repo's validator, run as the repo runs it (its CLI is disabled under VITEST, so that variable is dropped). */
  function validate(dir: string): { status: number; out: string } {
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) if (v !== undefined && k !== 'VITEST') env[k] = v;
    const r = spawnSync(process.execPath, ['--import', 'tsx', join(REPO, 'scripts', 'validate-manifests.ts'), dir], { cwd: REPO, env, encoding: 'utf8' });
    return { status: r.status ?? -1, out: `${r.stdout}${r.stderr}` };
  }
  /** `<tmp>/services/graph-explorer` holding a copy of the manifest and package.json plus a stub entrypoint. */
  function stage(patch?: (m: Record<string, unknown>) => void): string {
    const dir = join(mkdtempSync(join(tmpdir(), 'ge-manifest-')), 'services', 'graph-explorer');
    mkdirSync(join(dir, 'dist'), { recursive: true });
    writeFileSync(join(dir, 'dist', 'index.js'), '// stub entrypoint\n');
    copyFileSync(join(EXT, 'package.json'), join(dir, 'package.json'));
    const m = JSON.parse(readFileSync(join(EXT, 'extension.json'), 'utf8')) as Record<string, unknown>;
    patch?.(m);
    writeFileSync(join(dir, 'extension.json'), JSON.stringify(m, null, 2));
    return dir;
  }

  it('validates under scripts/validate-manifests.ts (exit 0)', () => {
    const r = validate(stage());
    expect({ status: r.status, ok: r.out.includes('validate-manifests: OK') }).toEqual({ status: 0, ok: true });
    expect(r.out).not.toContain('does not appear to be invocation-guidance-shaped'); // the description keeps the "use this ..." shape
  });

  it('negative control: the same validator rejects an id that ends with its type name (exit 1), so the check above can fail', () => {
    const r = validate(stage((m) => (m['id'] = 'graph-explorer-service')));
    expect(r.status).toBe(1);
    expect(r.out).toContain('validate-manifests: FAILED');
  });
});

describe(`${ID} AC-G36: no process.env read in the launcher other than host-injected SOX_CONFIG_* keys (ADR-0013)`, () => {
  /** Structure-based (TypeScript AST): reformatting, comments or line breaks cannot change the result. */
  function scan(file: string, text: string): { keys: string[]; offenders: string[] } {
    const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    const keys: string[] = [];
    const offenders: string[] = [];
    const isProcess = (n: ts.Node): boolean => ts.isIdentifier(n) && n.text === 'process';
    const isProcessEnv = (n: ts.Node): boolean => ts.isPropertyAccessExpression(n) && n.name.text === 'env' && isProcess(n.expression);
    const visit = (n: ts.Node): void => {
      if (isProcessEnv(n)) {
        const parent = n.parent;
        const keyed = ts.isElementAccessExpression(parent) && parent.expression === n && ts.isStringLiteralLike(parent.argumentExpression) && parent.argumentExpression.text.startsWith('SOX_CONFIG_');
        const dotted = ts.isPropertyAccessExpression(parent) && parent.expression === n && parent.name.text.startsWith('SOX_CONFIG_');
        if (keyed) keys.push((parent as ts.ElementAccessExpression).argumentExpression.getText(sf).slice(1, -1));
        else if (dotted) keys.push((parent as ts.PropertyAccessExpression).name.text);
        else offenders.push(`${file}: process.env used as a whole or with a non-SOX_CONFIG_ key: ${parent.getText(sf).slice(0, 60)}`);
      }
      // process['env'], const { env } = process, import { env } from 'node:process'
      if (ts.isElementAccessExpression(n) && isProcess(n.expression)) offenders.push(`${file}: process[...] access`);
      if (ts.isVariableDeclaration(n) && n.initializer !== undefined && isProcess(n.initializer) && ts.isObjectBindingPattern(n.name)) offenders.push(`${file}: destructuring of process`);
      if (ts.isImportDeclaration(n) && ts.isStringLiteral(n.moduleSpecifier) && /^(node:)?process$/.test(n.moduleSpecifier.text)) offenders.push(`${file}: import from node:process`);
      if (ts.isIdentifier(n) && n.text === 'env' && ts.isPropertyAssignment(n.parent) && n.parent.name === n && isProcessEnv(n.parent.initializer)) offenders.push(`${file}: env: process.env`);
      ts.forEachChild(n, visit);
    };
    visit(sf);
    return { keys, offenders };
  }

  it('the launcher reads exactly the five SOX_CONFIG_* keys, by name, in main.ts - and nothing else from the environment', () => {
    const results = launcherFiles().map((f) => ({ f: relative(EXT, f), ...scan(f, readFileSync(f, 'utf8')) }));
    expect(results.flatMap((r) => r.offenders)).toEqual([]);
    expect(results.filter((r) => r.keys.length > 0).map((r) => r.f)).toEqual([join('src', 'launcher', 'main.ts')]);
    expect(results.flatMap((r) => r.keys).sort()).toEqual(['SOX_CONFIG_IDLE_RELEASE_MS', 'SOX_CONFIG_PORT', 'SOX_CONFIG_QUERY_TIMEOUT_MS', 'SOX_CONFIG_SOURCES', 'SOX_CONFIG_STOP_TIMEOUT_MS']);
  });

  it('grep form of the same rule: no source line under src/launcher mentions process.env except the five keyed reads', () => {
    const lines = launcherFiles().flatMap((f) => readFileSync(f, 'utf8').split('\n').filter((l) => /process\.env/.test(l) && !/^\s*(\*|\/\/)/.test(l)));
    expect(lines.filter((l) => !/process\.env\['SOX_CONFIG_[A-Z_]+'\]/.test(l))).toEqual([]);
    expect(lines).toHaveLength(5);
  });

  it('the child spawn options never take their env from the process: the only env value built in child.ts is the named object', () => {
    const text = readFileSync(join(LAUNCHER_SRC, 'child.ts'), 'utf8');
    expect(/\.\.\.\s*process\.env|env:\s*process\.env|Object\.assign\([^)]*process\.env/.test(text)).toBe(false);
  });

  it('the scan has teeth: it flags a spread, a whole-object pass, a foreign key, a destructure, an indexed process access and a node:process import', () => {
    const bad = [
      'const e = { ...process.env, NODE_OPTIONS: "x" };',
      'spawn("n", [], { env: process.env });',
      'const home = process.env.HOME;',
      'const v = process.env["PATH"];',
      'const { env } = process;',
      'const e = process["env"];',
      'import { env } from "node:process";',
    ];
    for (const src of bad) expect({ src, offenders: scan('x.ts', src).offenders.length > 0 }).toEqual({ src, offenders: true });
    expect(scan('x.ts', 'const a = process.env[\n  "SOX_CONFIG_PORT"\n];')).toEqual({ keys: ['SOX_CONFIG_PORT'], offenders: [] });
    expect(scan('x.ts', 'const a = process.env.SOX_CONFIG_PORT;')).toEqual({ keys: ['SOX_CONFIG_PORT'], offenders: [] });
  });
});
