import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CLIENT_FILE, readProductionSources, scanSources, stripComments, type SourceFile } from './source-guards';

const APP_ROOT = resolve(__dirname, '../..');
const f = (path: string, text: string): SourceFile => ({ path, text });

describe('guard scanner negative controls', () => {
  it('9ff9ba0e AC-G38 a raw fetch( or XMLHttpRequest outside src/api/client.ts is a violation', () => {
    expect(scanSources([f('src/state/x.ts', "const r = await fetch('/x');")]).map((v) => v.rule)).toEqual(['raw-network']);
    expect(scanSources([f('src/app/y.tsx', 'const x = new XMLHttpRequest();')]).map((v) => v.rule)).toEqual(['raw-network']);
    expect(scanSources([f('src/app/y.tsx', 'window.fetch ( url )')]).map((v) => v.rule)).toEqual(['raw-network']);
  });

  it('9ff9ba0e AC-G38 aliasing the global fetch does not hide it: const f = fetch, bind, destructuring, shorthand (m6)', () => {
    for (const code of [
      'const f = fetch; f(u);',
      'const f = fetch.bind(window);',
      'const get = cond ? fetch : other;',
      'run(fetch);',
      'const { fetch } = globalThis;',
      'const api = { fetch };',
    ]) {
      expect(scanSources([f('src/state/x.ts', code)]).map((v) => v.rule)).toEqual(['raw-network']);
    }
  });

  it('9ff9ba0e AC-UI37 reaching fetch through a global object is caught: globalThis.fetch, window[\'fetch\'], self?.fetch (m6)', () => {
    for (const code of [
      'const f = globalThis.fetch;',
      "const f = window['fetch'];",
      'const f = window["fetch"];',
      'const f = self?.fetch;',
      'const f = globalThis [ `fetch` ];',
      'const f = window.fetch.bind(window);',
    ]) {
      expect(scanSources([f('src/app/y.tsx', code)]).map((v) => v.rule)).toEqual(['raw-network']);
    }
  });

  it('9ff9ba0e AC-G38 property names, option keys, strings and comments that merely mention fetch are not violations (m6)', () => {
    for (const code of [
      'const t = props.fetch;',
      'const o = { fetch: props.fetch };',
      "type T = ApiClientOptions['fetch'];",
      'interface P { fetch?: Transport }',
      "import createClient from 'openapi-fetch';",
      "const m = 'Could not fetch the data';",
      '// const f = fetch;\nconst a = 1;',
    ]) {
      expect(scanSources([f('src/app/z.tsx', code)])).toEqual([]);
    }
  });

  it('9ff9ba0e AC-G38 src/api/client.ts may call fetch(; comments, refetch( and fetchQuery( do not trip the rule', () => {
    expect(scanSources([f(CLIENT_FILE, 'return fetch(input);')])).toEqual([]);
    expect(scanSources([f('src/a.ts', '// never call fetch( here\n/* fetch( */ const a = 1;')])).toEqual([]);
    expect(scanSources([f('src/a.ts', 'query.refetch(); client.prefetch(); queryClient.fetchQuery(x);')])).toEqual([]);
  });

  it('9ff9ba0e AC-G38 only type-only imports of @adhd/sox-graph-source/wire are allowed', () => {
    const ok = f('src/a.ts', "import type { GraphWindow } from '@adhd/sox-graph-source/wire';");
    const runtime = f('src/b.ts', "import { HARD_MAX_NODES } from '@adhd/sox-graph-source/wire';");
    const root = f('src/c.ts', "import type { X } from '@adhd/sox-graph-source';");
    const store = f('src/d.ts', "import { openStore } from '@adhd/sox-graph-source/store';");
    const reexport = f('src/e.ts', "export * from '@adhd/sox-graph-source/gitnexus';");
    const dynamic = f('src/g.ts', "const m = await import('@adhd/sox-graph-source');");
    expect(scanSources([ok])).toEqual([]);
    expect(scanSources([runtime]).map((v) => v.rule)).toEqual(['wire-import']);
    expect(scanSources([root]).map((v) => v.rule)).toEqual(['wire-import']);
    expect(scanSources([store]).map((v) => v.rule)).toEqual(['wire-import']);
    expect(scanSources([reexport]).map((v) => v.rule)).toEqual(['wire-import']);
    expect(scanSources([dynamic]).map((v) => v.rule)).toEqual(['wire-import']);
  });

  it('9ff9ba0e AC-UI37 a hand-written /api path literal outside src/api/ops.ts is a violation', () => {
    expect(scanSources([f('src/state/x.ts', "const u = '/api/client/client/get-node';")]).map((v) => v.rule)).toEqual(['path-literal']);
    expect(scanSources([f('src/state/x.ts', 'const u = `/api`;')]).map((v) => v.rule)).toEqual(['path-literal']);
    expect(scanSources([f('src/api/ops.ts', "export const API_BASE = '/api';")])).toEqual([]);
    expect(scanSources([f('src/state/x.ts', "const u = '/apiary';")])).toEqual([]);
  });

  it('9ff9ba0e AC-G38 no WebSocket, EventSource, Authorization or Bearer anywhere (owner decision: no auth, no sockets)', () => {
    for (const code of ["new WebSocket('ws://x')", "new EventSource('/e')", "h.set('Authorization', t)", "'Bearer ' + t", 'navigator.sendBeacon(u)']) {
      expect(scanSources([f('src/a.ts', code)]).map((v) => v.rule)).toEqual(['forbidden-channel']);
    }
    expect(scanSources([f('src/a.ts', '// no WebSocket here')])).toEqual([]);
  });

  it('9ff9ba0e AC-G38 stripComments keeps string contents and drops both comment kinds', () => {
    expect(stripComments("a // x\nb /* y */ c 'p // q' `r /* s */`")).toBe("a \nb  c 'p // q' `r /* s */`");
  });
});

describe('guards over the real source tree', () => {
  const files = readProductionSources(APP_ROOT);

  it('9ff9ba0e AC-G38 the scan actually covers the app (it cannot pass vacuously)', () => {
    const paths = files.map((x) => x.path);
    expect(files.length).toBeGreaterThanOrEqual(15);
    for (const required of [CLIENT_FILE, 'src/api/ops.ts', 'src/api/graph-api.ts', 'src/state/store.ts', 'src/state/url.ts', 'src/app/GraphExplorerApp.tsx', 'src/main.tsx']) {
      expect(paths).toContain(required);
    }
    expect(paths.some((p) => p.includes('generated') || p.endsWith('.spec.ts') || p.startsWith('src/test/'))).toBe(false);
    expect(files.find((x) => x.path === CLIENT_FILE)?.text).toMatch(/\bfetch\s*\(/);
  });

  it('9ff9ba0e AC-G38 the app talks to the API only through the openapi-fetch client and imports only wire types', () => {
    expect(scanSources(files).filter((v) => v.rule === 'raw-network' || v.rule === 'wire-import')).toEqual([]);
  });

  it('9ff9ba0e AC-UI37 no fetch( outside src/api/client.ts and no hand-written /api path literal outside src/api/ops.ts', () => {
    expect(scanSources(files).filter((v) => v.rule === 'raw-network' || v.rule === 'path-literal')).toEqual([]);
  });

  it('9ff9ba0e AC-G38 there is no auth header, WebSocket, EventSource or beacon anywhere in the app', () => {
    expect(scanSources(files).filter((v) => v.rule === 'forbidden-channel')).toEqual([]);
  });

  it('9ff9ba0e AC-G38 the whole tree is clean under every rule', () => {
    expect(scanSources(files)).toEqual([]);
  });
});
