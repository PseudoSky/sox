/**
 * Failure mode guarded: the committed OpenAPI document drifts from `client.ts` (or stops being GET-only / one path per
 * operation / self-contained), so the browser's generated client is typed against a contract the server no longer serves.
 * Tier: P (a real apigen extraction of `src/client.ts` through ts-morph and a real `node scripts/generate-openapi.cjs`
 * child process for the exit statuses; no network, no store, no server). Ceiling: P only because those two things cannot
 * be observed in-process against fakes; nothing here starts `apigen serve` (that is `served.e2e.spec.ts`, also tier P).
 * Gap statement: this cannot be observed at tier S because the operation set, routes and parameter schemas are produced
 * by apigen's ts-morph extractor reading the real client.ts, and `generate-check`'s contract is its process exit status;
 * a unit double of either would assert the double.
 * Cites: item 000454e5 (G-1b), AC-G66 (generate / generate-check), AC-G67 (nine operations, GET only), AC-G77
 * (operationId and path per operation; each client.ts export maps to exactly one `paths` entry); the normalisation
 * assertions guard AC-G65(e) (the extractor output must be consumable as OpenAPI).
 * Tags: contract
 *
 * Light risk map:
 *   AC-G66 -> generate writes the file `generate-check` compares; a one-byte edit must flip the exit status; a stale
 *             committed artifact must fail the gate.
 *   AC-G67 -> a tenth export, a write-shaped export, or any parameter apigen cannot hoist (array / union / object) turns
 *             an operation into POST.
 *   AC-G77 -> a renamed export, a changed namespace/file stem, or a duplicate route.
 *   AC-G65(e) -> `$ref: '#/definitions/..'` left unresolved, `$schema` left inside the document, a `null` branch left on
 *             a query parameter, a name hoisted twice with different shapes.
 *
 * Red records (seeded faults, each run with `npx nx test graph-explorer`, failing assertion quoted): SPIKE-apigen.md section
 * "Test teeth" is the single repo-resident ledger for all four spec files; this file's rows are G-generate-1 .. G-generate-3.
 */
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import openapiTS, { astToString } from 'openapi-typescript';
import { Project, SyntaxKind } from 'ts-morph';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEFAULT_MAX_NODES, DEFAULT_MAX_PER_NODE } from '@adhd/sox-graph-source/wire';

const EXT = resolve(__dirname, '..');
const SCRIPT = join(EXT, 'scripts', 'generate-openapi.cjs');
const COMMITTED = join(EXT, 'src', 'generated', 'openapi.json');
const require = createRequire(__filename);
const generator = require(SCRIPT) as {
  generateOpenApiText(): Promise<string>;
  assertReadOnly(doc: { paths: Record<string, Record<string, unknown>> }): void;
  normalize(doc: unknown): unknown;
};

interface Param {
  name: string;
  required?: boolean;
  schema: { type?: string; oneOf?: unknown[]; default?: unknown };
}
interface Doc {
  openapi: string;
  paths: Record<string, Record<string, { operationId: string; parameters?: Param[] }>>;
  components: { schemas: Record<string, unknown> };
}

/** The nine operations of API-CONTRACT.md B0, in contract order, with the route apigen projects for namespace `client`. */
const OPERATIONS = [
  ['listSources', 'list-sources'],
  ['getSchema', 'get-schema'],
  ['getOverview', 'get-overview'],
  ['getNode', 'get-node'],
  ['getNeighbourhood', 'get-neighbourhood'],
  ['getCommunityMembers', 'get-community-members'],
  ['getEdgesBetween', 'get-edges-between'],
  ['listNodes', 'list-nodes'],
  ['searchNodes', 'search-nodes'],
] as const;

let fresh = '';
let doc: Doc;
let scratch = '';

beforeAll(async () => {
  fresh = await generator.generateOpenApiText();
  doc = JSON.parse(fresh) as Doc;
  scratch = mkdtempSync(join(tmpdir(), 'graph-explorer-generate-spec-'));
});
afterAll(() => {
  if (scratch !== '') rmSync(scratch, { recursive: true, force: true });
});

describe('000454e5 AC-G66: generate / generate-check', () => {
  it('a fresh generation is byte-identical to the committed src/generated/openapi.json', () => {
    expect(readFileSync(COMMITTED, 'utf8')).toBe(fresh);
  });

  it('generate-check exits 0 on a clean copy and non-zero after a one-byte edit (real CLI exit statuses)', () => {
    const clean = join(scratch, 'clean.json');
    copyFileSync(COMMITTED, clean);
    const ok = spawnSync(process.execPath, [SCRIPT, '--check', '--against', clean], { encoding: 'utf8' });
    expect({ status: ok.status, stderr: ok.stderr }).toEqual({ status: 0, stderr: '' });
    expect(ok.stdout).toContain('is up to date');

    const bytes = readFileSync(COMMITTED);
    const at = Math.floor(bytes.length / 2);
    bytes[at] = bytes[at] === 0x61 ? 0x62 : 0x61; // flip exactly one byte
    const dirty = join(scratch, 'dirty.json');
    writeFileSync(dirty, bytes);
    const bad = spawnSync(process.execPath, [SCRIPT, '--check', '--against', dirty], { encoding: 'utf8' });
    expect(bad.status).toBe(1);
    expect(bad.stderr).toContain(`differs from a fresh generation at byte ${at}`);
  });

  it('generate-check fails when the committed artifact is missing', () => {
    const missing = spawnSync(process.execPath, [SCRIPT, '--check', '--against', join(scratch, 'absent.json')], { encoding: 'utf8' });
    expect(missing.status).toBe(1);
    expect(missing.stderr).toContain('does not exist');
  });
});

describe('000454e5 AC-G67: nine operations, GET only', () => {
  it('the document contains exactly the nine contract operations and no other method', () => {
    const verbs = Object.entries(doc.paths).flatMap(([route, item]) => Object.keys(item).map((v) => `${v} ${route}`));
    expect(verbs).toHaveLength(9);
    expect(verbs.every((v) => v.startsWith('get '))).toBe(true);
  });

  it('client.ts exports exactly the nine operations, each an async function (anything else would become a tenth route)', () => {
    const project = new Project({ skipAddingFilesFromTsConfig: true, compilerOptions: { allowJs: false } });
    const exported = [...project.addSourceFileAtPath(join(EXT, 'src', 'client.ts')).getExportedDeclarations()];
    expect(exported.map(([name]) => name)).toEqual(OPERATIONS.map(([name]) => name));
    for (const [name, declarations] of exported) {
      expect({ name, declarations: declarations.map((d) => d.getKind()) }).toEqual({ name, declarations: [SyntaxKind.FunctionDeclaration] });
      const fn = declarations[0]?.asKindOrThrow(SyntaxKind.FunctionDeclaration);
      expect({ name, async: fn?.isAsync() }).toEqual({ name, async: true });
    }
    // and the export list is exactly the generated route list (AC-G77 from the source side)
    expect(exported.map(([name]) => name.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)).sort()).toEqual(
      Object.keys(doc.paths).map((route) => route.slice(route.lastIndexOf('/') + 1)).sort(),
    );
  });

  it('every query parameter is a plain string or number (an array, union or enum would flip the operation to POST)', () => {
    for (const [route, item] of Object.entries(doc.paths)) {
      for (const param of item['get']?.parameters ?? []) {
        expect({ route, name: param.name, type: param.schema.type }).toEqual({ route, name: param.name, type: expect.stringMatching(/^(string|number)$/) });
      }
    }
  });

  it('assertReadOnly rejects a document that carries a non-GET method', () => {
    expect(() => generator.assertReadOnly({ paths: { '/x': { get: {}, post: {} } } })).toThrow(/AC-G67.*POST \/x/s);
    expect(() => generator.assertReadOnly({ paths: { '/x': { get: {} } } })).not.toThrow();
  });

  it('numeric defaults in the contract equal the wire constants', () => {
    const params = doc.paths['/client/client/get-neighbourhood']?.['get']?.parameters ?? [];
    const defaults = Object.fromEntries(params.map((p) => [p.name, p.schema.default]));
    expect(defaults).toMatchObject({ depth: 1, direction: 'both', maxNodes: DEFAULT_MAX_NODES, maxPerNode: DEFAULT_MAX_PER_NODE });
  });
});

describe('000454e5 AC-G77: operationId and path per operation', () => {
  it.each(OPERATIONS)('%s maps to exactly one path /client/client/%s with operationId client/client/%s', (_name, kebab) => {
    const matches = Object.entries(doc.paths).filter(([route]) => route.endsWith(`/${kebab}`));
    expect(matches).toHaveLength(1);
    const [route, item] = matches[0] ?? ['', {}];
    expect(route).toBe(`/client/client/${kebab}`);
    expect(item['get']?.operationId).toBe(`client/client/${kebab}`);
  });

  it('operationIds are unique', () => {
    const ids = Object.values(doc.paths).map((item) => item['get']?.operationId);
    expect(new Set(ids).size).toBe(ids.length);
  });
});

describe('000454e5 AC-G65(e): the projection is a self-contained OpenAPI 3.1 document', () => {
  it('declares 3.1.0 and carries every wire type apigen extracted under components.schemas', () => {
    expect(doc.openapi).toBe('3.1.0');
    expect(Object.keys(doc.components.schemas)).toEqual(expect.arrayContaining(['WireNode', 'PropValue', 'NodeId', 'Cursor', 'IsoTime', 'EdgeId', 'ErrorCode', 'StyleHint']));
  });

  it('every $ref resolves inside components.schemas; no definitions/$defs/$schema keys remain', () => {
    const refs = new Set<string>();
    const stray: string[] = [];
    const walk = (node: unknown, path: string): void => {
      if (Array.isArray(node)) return node.forEach((n, i) => walk(n, `${path}/${i}`));
      if (typeof node !== 'object' || node === null) return;
      for (const [k, v] of Object.entries(node)) {
        if (k === '$ref' && typeof v === 'string') refs.add(v);
        if (k === 'definitions' || k === '$defs' || k === '$schema') stray.push(`${path}/${k}`);
        walk(v, `${path}/${k}`);
      }
    };
    walk(doc, '');
    expect(stray).toEqual([]);
    expect(refs.size).toBeGreaterThan(0);
    for (const ref of refs) {
      expect(ref.startsWith('#/components/schemas/')).toBe(true);
      expect(doc.components.schemas).toHaveProperty(ref.slice('#/components/schemas/'.length));
    }
  });

  it('optional query parameters carry no null branch', () => {
    const offenders = Object.entries(doc.paths).flatMap(([route, item]) =>
      (item['get']?.parameters ?? []).filter((p) => p.schema.oneOf !== undefined).map((p) => `${route}:${p.name}`),
    );
    expect(offenders).toEqual([]);
  });

  it('normalize hoists definitions, rewrites refs and refuses two different shapes under one name', () => {
    const op = (defs: Record<string, unknown>) => ({
      get: { operationId: 'a', responses: { '200': { content: { 'application/json': { schema: { $ref: '#/definitions/A', definitions: defs, $schema: 'x' } } } } } },
    });
    const merged = generator.normalize({ openapi: '3.1.0', paths: { '/a': op({ A: { type: 'string' } }), '/b': op({ A: { type: 'string' } }) } }) as Doc;
    expect(merged.components.schemas).toEqual({ A: { type: 'string' } });
    expect(JSON.stringify(merged.paths)).not.toContain('definitions');
    expect(JSON.stringify(merged.paths)).toContain('#/components/schemas/A');
    expect(() => generator.normalize({ openapi: '3.1.0', paths: { '/a': op({ A: { type: 'string' } }), '/b': op({ A: { type: 'number' } }) } })).toThrow(/'A' is defined twice/);
  });
});

describe('000454e5 AC-G65(e): openapi-typescript can consume the document (SPIKE-apigen.md section "openapi-typescript")', () => {
  it('openapiTS(<committed document>) succeeds and emits a path entry and an operation for each of the nine operations', async () => {
    const text = astToString(await openapiTS(JSON.parse(readFileSync(COMMITTED, 'utf8')) as Parameters<typeof openapiTS>[0]));
    for (const [, kebab] of OPERATIONS) {
      expect(text).toContain(`"/client/client/${kebab}": {`);
      expect(text).toContain(`"client/client/${kebab}": {`);
    }
    expect(text).toContain('export interface components');
    expect(text).toContain('WireNode');
  });

  it('openapiTS rejects a document with a dangling $ref (the check can fail)', async () => {
    const broken = JSON.parse(readFileSync(COMMITTED, 'utf8')) as Doc;
    const first = Object.values(broken.paths)[0]?.['get'] as unknown as { responses: Record<string, unknown> };
    first.responses = { '200': { description: 'x', content: { 'application/json': { schema: { $ref: '#/components/schemas/DoesNotExist' } } } } };
    await expect(openapiTS(broken as unknown as Parameters<typeof openapiTS>[0])).rejects.toThrow(/Can't resolve \$ref/);
  });
});
