#!/usr/bin/env node
'use strict';
/**
 * `nx run graph-explorer:generate` / `:generate-check` (G-1b, AC-G66/AC-G67).
 *
 * Projects the exported functions of `src/client.ts` to `src/generated/openapi.json` with the pinned apigen
 * generators: `extract()` (@adhd/apigen-core-client) -> `toOpenApi()` (@adhd/apigen-codegen-openapi). Both are pure
 * and offline; the output is deterministic, so a one-byte difference is a real drift.
 *
 *   node scripts/generate-openapi.cjs                    write src/generated/openapi.json
 *   node scripts/generate-openapi.cjs --check            regenerate into a temp dir, exit 1 on any byte difference
 *                                                        from src/generated/openapi.json
 *   node scripts/generate-openapi.cjs --check --against <file>   compare against <file> instead
 *
 * The namespace is the file stem (`client`), exactly what `apigen-cli serve` derives, so the generated `paths` are
 * the routes `serve` mounts (`/client/client/<op>`; see SPIKE-apigen.md).
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const SOURCE = path.join(ROOT, 'src', 'client.ts');
const TSCONFIG = path.join(ROOT, 'tsconfig.json');
const COMMITTED = path.join(ROOT, 'src', 'generated', 'openapi.json');
const NAMESPACE = 'client';
const API_TITLE = 'sox graph explorer';
const API_VERSION = 'v1';

/** Throws unless every operation is a GET: a write cannot be added to the contract without this failing. */
function assertReadOnly(doc) {
  const offenders = [];
  for (const [route, item] of Object.entries(doc.paths)) {
    for (const verb of Object.keys(item)) {
      if (verb !== 'get') offenders.push(`${verb.toUpperCase()} ${route}`);
    }
  }
  if (offenders.length > 0) {
    throw new Error(
      `AC-G67: the graph explorer contract must be GET-only, but client.ts projects: ${offenders.join(', ')}. ` +
        'Operations with array/object/enum parameters become POST in apigen; use primitive parameters (comma-joined lists).',
    );
  }
}

const isPlainObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);
const REF_PREFIXES = ['#/definitions/', '#/$defs/'];

/**
 * Makes apigen's projection a self-contained OpenAPI 3.1 document. `toOpenApi` leaves every response schema as a
 * stand-alone JSON Schema (its own `$schema`, `definitions` and `#/definitions/X` refs), which no OpenAPI consumer can
 * resolve against the document root (openapi-typescript needs `#/components/schemas/X`). This hoists those definitions
 * into `components.schemas` (a name that maps to two different schemas is an error) and rewrites the refs. Query
 * parameters lose the `null` branch apigen adds to every optional parameter: a query string cannot carry `null`, and
 * `required: false` already says the parameter may be omitted.
 */
function normalize(doc) {
  const schemas = {};
  const hoist = (name, schema) => {
    const existing = schemas[name];
    if (existing !== undefined && JSON.stringify(existing) !== JSON.stringify(schema)) {
      throw new Error(`generate: schema '${name}' is defined twice with different shapes; rename one of the wire types`);
    }
    schemas[name] = schema;
  };
  const rewrite = (node) => {
    if (Array.isArray(node)) return node.map(rewrite);
    if (!isPlainObject(node)) return node;
    const out = {};
    for (const [key, value] of Object.entries(node)) {
      if (key === '$schema') continue;
      if ((key === 'definitions' || key === '$defs') && isPlainObject(value)) {
        for (const [name, def] of Object.entries(value)) hoist(name, rewrite(def));
        continue;
      }
      if (key === '$ref' && typeof value === 'string') {
        const prefix = REF_PREFIXES.find((p) => value.startsWith(p));
        out[key] = prefix === undefined ? value : `#/components/schemas/${value.slice(prefix.length)}`;
        continue;
      }
      out[key] = rewrite(value);
    }
    return out;
  };
  const collapseNullable = (schema) => {
    const branches = schema.oneOf;
    if (!Array.isArray(branches) || branches.length !== 2) return schema;
    const rest = branches.filter((b) => !(isPlainObject(b) && b.type === 'null'));
    if (rest.length !== 1) return schema;
    const { oneOf: _oneOf, 'x-apigen-logical': _logical, ...others } = schema;
    return { ...others, ...rest[0] };
  };
  const paths = {};
  for (const [route, item] of Object.entries(doc.paths)) {
    paths[route] = {};
    for (const [verb, operation] of Object.entries(item)) {
      const op = rewrite(operation);
      if (Array.isArray(op.parameters)) {
        op.parameters = op.parameters.map((param) => (isPlainObject(param.schema) ? { ...param, schema: collapseNullable(param.schema) } : param));
      }
      paths[route][verb] = op;
    }
  }
  const sorted = Object.fromEntries(Object.entries(schemas).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  return { ...doc, paths, components: { ...(doc.components ?? {}), schemas: { ...(doc.components?.schemas ?? {}), ...sorted } } };
}

let memo;
/** One extraction per process (ts-morph is slow); the output is deterministic, so a cache cannot go stale. */
function generateOpenApiText() {
  memo ??= generateUncached();
  return memo;
}

async function generateUncached() {
  const { extract } = require('@adhd/apigen-core-client');
  const { toOpenApi } = require('@adhd/apigen-codegen-openapi');
  const operations = await extract({ sourceFile: SOURCE, namespace: NAMESPACE, tsconfig: TSCONFIG });
  const doc = normalize(toOpenApi(operations, { title: API_TITLE, version: API_VERSION }));
  assertReadOnly(doc);
  return `${JSON.stringify(doc, null, 2)}\n`;
}

function firstDifference(a, b) {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) return i;
  return a.length === b.length ? -1 : n;
}

async function main(argv) {
  const check = argv.includes('--check');
  const againstIdx = argv.indexOf('--against');
  const against = againstIdx >= 0 ? path.resolve(argv[againstIdx + 1] ?? '') : COMMITTED;
  const text = await generateOpenApiText();
  if (!check) {
    fs.mkdirSync(path.dirname(COMMITTED), { recursive: true });
    fs.writeFileSync(COMMITTED, text);
    process.stdout.write(`generate: wrote ${path.relative(process.cwd(), COMMITTED)} (${Buffer.byteLength(text)} bytes)\n`);
    return 0;
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'graph-explorer-generate-'));
  try {
    const fresh = path.join(dir, 'openapi.json');
    fs.writeFileSync(fresh, text);
    const committed = fs.existsSync(against) ? fs.readFileSync(against, 'utf8') : undefined;
    if (committed === undefined) {
      process.stderr.write(`generate-check: ${against} does not exist; run 'npx nx run graph-explorer:generate'\n`);
      return 1;
    }
    const at = firstDifference(committed, text);
    if (at >= 0) {
      process.stderr.write(
        `generate-check: ${against} differs from a fresh generation at byte ${at}; run 'npx nx run graph-explorer:generate' and commit the result\n`,
      );
      return 1;
    }
    process.stdout.write(`generate-check: ${path.relative(process.cwd(), against)} is up to date (${Buffer.byteLength(text)} bytes)\n`);
    return 0;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

module.exports = { main, generateOpenApiText, assertReadOnly, normalize, firstDifference, COMMITTED };

if (require.main === module) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (error) => {
      process.stderr.write(`generate: ${error && error.stack ? error.stack : String(error)}\n`);
      process.exit(2);
    },
  );
}
