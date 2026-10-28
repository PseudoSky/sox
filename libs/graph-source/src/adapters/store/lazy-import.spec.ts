/**
 * Failure mode guarded: the store subtree (or anything the package entry reaches) loads @adhd/sox-store-adapter,
 * @adhd/sox-graph-store, a native driver or the test-only fixture module at import / construct / info() time - the
 * ADR-0019 regression that makes every consumer of the package pay for (and break on) the heavy native chain.
 * Tier: S (a real child `node` process over the BUILT dist, with every module resolution recorded; the nx `test`
 *   target depends on `build`, so the dist is current). Spawns a process, so it is the one spec here that does.
 * Gap statement: P/H/X - CommonJS dist only (the emitted format); the ESM loader's resolution is not hooked. The
 *   positive control proves the recorder sees the packages when the default opener really opens a store.
 * Cites: item 934c9ec2, AC-G76 (importing the lib, constructing a source and calling info() load none of the data
 *   packages or drivers; they are reached by non-literal dynamic import on first open only), ADR-0019.
 * Red run (seeded fault, reverted after the run; unfaulted tree exit 0): open.ts gains a static value import of @adhd/sox-store-adapter:
 *   `npx nx test graph-source --args="--reporter=default lazy-import.spec"` exit 1, "Tests  4 failed | 1 passed (5)":
 *     AssertionError: expected [ '@adhd/sox-store-adapter' ] to deeply equal []
 *
 * Light risk map:
 *   AC-G76 -> a static value import of a data package anywhere in the subtree; a literal require in emitted JS;
 *            index.ts re-exporting fixture-store; a transitive eager load via telemetry or the contract modules.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildFixture } from './fixture-store';

const dist = join(__dirname, '..', '..', '..', 'dist');
const FORBIDDEN = /sox-store-adapter|sox-graph-store|@tursodatabase|better-sqlite3|fixture-store/;

const CHILD = String.raw`
const Module = require('node:module');
const requests = [];
const original = Module._resolveFilename;
Module._resolveFilename = function (request, ...rest) { requests.push(request); return original.call(this, request, ...rest); };
const [entry, mode, dbPath] = process.argv.slice(1);
(async () => {
  const lib = require(entry);
  const create = lib.createStoreGraphSource;
  const phases = { afterImport: requests.length };
  if (mode !== 'import') {
    const source = create({ id: 's', label: 'S', dbPath, engine: 'sqlite', idleReleaseMs: 60000, queryTimeoutMs: 30000 });
    await source.info(new AbortController().signal);
    phases.afterInfo = requests.length;
    if (mode === 'open') {
      await source.search({ text: 'quokka', limit: 3, signal: new AbortController().signal });
      phases.afterOpen = requests.length;
      await source.close();
    }
  }
  const loaded = Object.keys(require.cache);
  process.stdout.write(JSON.stringify({ requests, loaded, phases }));
})().catch((e) => { process.stderr.write(String(e && e.stack || e)); process.exit(3); });
`;

interface Report {
  requests: string[];
  loaded: string[];
  phases: Record<string, number>;
}

function run(entry: string, mode: 'import' | 'info' | 'open', dbPath: string): Report {
  const out = execFileSync(process.execPath, ['-e', CHILD, join(dist, entry), mode, dbPath], { encoding: 'utf8', timeout: 60_000 });
  return JSON.parse(out) as Report;
}

const offenders = (r: Report): string[] => [...r.requests, ...r.loaded].filter((s) => FORBIDDEN.test(s));

describe('934c9ec2 AC-G76: the data packages load on first open only', () => {
  it.each(['adapters/store/index.js', 'index.js'])('importing dist/%s resolves none of the data packages, drivers or the fixture module', (entry) => {
    const r = run(entry, 'import', '');
    expect(r.requests.length).toBeGreaterThan(0); // the recorder is live: it saw the module's own requires
    expect(offenders(r)).toEqual([]);
  });

  it('constructing a source and calling info() resolves none of them either', async () => {
    const fx = await buildFixture({});
    try {
      const r = run('adapters/store/index.js', 'info', fx.dbPath);
      expect(r.phases['afterInfo']).toBeGreaterThanOrEqual(r.phases['afterImport'] ?? 0);
      expect(offenders(r)).toEqual([]);
    } finally {
      fx.dispose();
    }
  });

  it('positive control: the first query through the default opener DOES resolve store-adapter and graph-store, after info()', async () => {
    const fx = await buildFixture({});
    try {
      const r = run('adapters/store/index.js', 'open', fx.dbPath);
      const hits = r.requests.filter((s) => /sox-store-adapter|sox-graph-store/.test(s));
      expect(hits.length).toBeGreaterThanOrEqual(2);
      // Nothing forbidden was requested before the open phase began.
      const before = r.requests.slice(0, r.phases['afterInfo']);
      expect(before.filter((s) => FORBIDDEN.test(s))).toEqual([]);
    } finally {
      fx.dispose();
    }
  });

  it('emitted JS: no literal require/import of a data package outside the test-only fixture module; index never reaches the fixture', () => {
    const dir = join(dist, 'adapters', 'store');
    const files = readdirSync(dir).filter((f) => f.endsWith('.js') && !f.startsWith('fixture-store') && !f.endsWith('.spec.js'));
    expect(files.length).toBeGreaterThan(8);
    const literal = /(?:require|import)\(\s*(['"`])@adhd\/sox-(?:store-adapter|graph-store)\1\s*\)|from\s+(['"])@adhd\/sox-(?:store-adapter|graph-store)\2/;
    for (const f of files) {
      const text = readFileSync(join(dir, f), 'utf8');
      expect(literal.test(text), `${f} has a literal data-package load`).toBe(false);
      expect(/fixture-store/.test(text), `${f} reaches fixture-store`).toBe(false);
    }
    expect(/fixture-store/.test(readFileSync(join(dist, 'index.js'), 'utf8'))).toBe(false);
  });
});
