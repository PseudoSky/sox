/**
 * Schema codegen for the graph-explorer web app (9ff9ba0e AC-G68).
 *
 *   tsx scripts/schema.ts generate   openapi.json -> src/api/generated/schema.d.ts
 *   tsx scripts/schema.ts check      regenerate into a temp dir, fail (exit 1) on any byte difference
 *
 * Both modes render through `renderSchema`, so a clean `check` proves the committed file is exactly what
 * `generate` would write. The generator is `openapi-typescript` (exact-pinned in package.json); the input is the
 * committed OpenAPI document owned by the graph-explorer service extension (read-only here).
 */
import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import openapiTS, { astToString, COMMENT_HEADER } from 'openapi-typescript';

const HERE = dirname(fileURLToPath(import.meta.url));
export const APP_ROOT = resolve(HERE, '..');
export const DEFAULT_OPENAPI = resolve(APP_ROOT, '../../extensions/services/graph-explorer/src/generated/openapi.json');
export const DEFAULT_SCHEMA = resolve(APP_ROOT, 'src/api/generated/schema.d.ts');

export interface SchemaPaths {
  openapi: string;
  schema: string;
}

/** Render the TypeScript declaration text for an OpenAPI document. Pure with respect to the file system. */
export async function renderSchema(openapiPath: string): Promise<string> {
  const ast = await openapiTS(pathToFileURL(openapiPath));
  return `${COMMENT_HEADER}${astToString(ast)}`;
}

export async function generateSchema(paths: SchemaPaths): Promise<void> {
  const text = await renderSchema(paths.openapi);
  await mkdir(dirname(paths.schema), { recursive: true });
  await writeFile(paths.schema, text, 'utf8');
}

export interface CheckResult {
  ok: boolean;
  /** Human-readable reason when `ok` is false. */
  reason?: string;
  /** Byte offset of the first difference (or the shorter length when one is a prefix of the other). */
  firstDifferenceAt?: number;
}

/** Regenerate into a throw-away directory and compare bytes with the committed schema. */
export async function checkSchema(paths: SchemaPaths): Promise<CheckResult> {
  const dir = await mkdtemp(join(tmpdir(), 'graph-explorer-web-schema-'));
  try {
    const regenerated = join(dir, 'schema.d.ts');
    await generateSchema({ openapi: paths.openapi, schema: regenerated });
    const [fresh, committed] = await Promise.all([readFile(regenerated), readFile(paths.schema)]);
    if (fresh.equals(committed)) return { ok: true };
    const limit = Math.min(fresh.length, committed.length);
    let at = 0;
    while (at < limit && fresh[at] === committed[at]) at++;
    return {
      ok: false,
      firstDifferenceAt: at,
      reason: `committed schema differs from regenerated output (first difference at byte ${at}; committed ${committed.length} bytes, regenerated ${fresh.length} bytes). Run \`npx nx run graph-explorer-web:generate\`.`,
    };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function argValue(argv: readonly string[], flag: string, fallback: string): string {
  const i = argv.indexOf(flag);
  const v = i >= 0 ? argv[i + 1] : undefined;
  return v === undefined ? fallback : resolve(v);
}

export async function main(argv: readonly string[]): Promise<number> {
  const mode = argv[0];
  const paths: SchemaPaths = {
    openapi: argValue(argv, '--openapi', DEFAULT_OPENAPI),
    schema: argValue(argv, '--schema', DEFAULT_SCHEMA),
  };
  if (mode === 'generate') {
    await generateSchema(paths);
    process.stdout.write(`generated ${paths.schema}\n`);
    return 0;
  }
  if (mode === 'check') {
    const result = await checkSchema(paths);
    if (result.ok) {
      process.stdout.write(`generate-check: ${paths.schema} is up to date\n`);
      return 0;
    }
    process.stderr.write(`generate-check FAILED: ${result.reason ?? 'unknown difference'}\n`);
    return 1;
  }
  process.stderr.write('usage: schema.ts <generate|check> [--openapi <file>] [--schema <file>]\n');
  return 2;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (err: unknown) => {
      process.stderr.write(`schema codegen error: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
      process.exitCode = 1;
    },
  );
}
