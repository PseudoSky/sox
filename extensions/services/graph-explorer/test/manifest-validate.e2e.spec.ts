/**
 * Failure mode guarded: the repo's manifest validator (`scripts/validate-manifests.ts`, the gate the host's install flow and CI
 * run) rejects this extension's manifest, or stops being able to reject anything (a validator that always exits 0 would let a
 * malformed manifest ship). Relocated verbatim from `launcher-config.spec.ts` (AC-G72), where it ran as a subprocess inside a
 * tier S file.
 * Tier: P (a real `node --import tsx scripts/validate-manifests.ts` process over a hermetic copy of the manifest).
 * Gap statement: this cannot be observed at tier S because the CLI validator IS the contract under test: its exit status, its
 * stdout/stderr text and its `tsx` entry wiring exist only in the real process; an in-process import of the validator was tried
 * and fails the typecheck/lint project boundaries, and a double would test the double, not the validator.
 * Cites: item 29965fde (G-5), AC-G72 (manifest validates under the repo validator; an id ending with its type name is rejected).
 * Tags: contract
 *
 * Shared scaffold: one `stage()` + one `validate()` pair; the positive run and the negative control are spawned concurrently in
 * `beforeAll` (they are independent), so the file pays one validator startup of wall time, not two. Process spawning is
 * asynchronous so the two runs overlap. The DX-advisory check (`invocation-guidance-shaped`) stays on the positive run's output.
 *
 * Red record (seeded fault -> `npx nx test graph-explorer` exit 1 -> `git restore` -> exit 0; first failing assertion named): see
 * the audit record of bucket g-qa (fault in libs/manifest/src validation -> "validates under scripts/validate-manifests.ts (exit 0)").
 *
 * Light risk map:
 *   AC-G72 positive -> a validator that rejects the real manifest (status != 0 or no "validate-manifests: OK"); the description
 *                      losing its "use this ..." invocation-guidance shape (advisory text appears).
 *   AC-G72 negative -> a validator that accepts an id ending with its type name (exit stays 0), which would make the positive
 *                      test unable to fail.
 */
import { spawn } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { beforeAll, describe, expect, it, vi } from 'vitest';

vi.setConfig({ testTimeout: 60_000 });

const ID = '29965fde';
const EXT = resolve(__dirname, '..');
const REPO = resolve(EXT, '..', '..', '..');

/** The repo's validator, run as the repo runs it (its CLI is disabled under VITEST, so that variable is dropped). */
function validate(dir: string): Promise<{ status: number; out: string }> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && k !== 'VITEST') env[k] = v;
  return new Promise((done, fail) => {
    const child = spawn(process.execPath, ['--import', 'tsx', join(REPO, 'scripts', 'validate-manifests.ts'), dir], { cwd: REPO, env });
    let out = '';
    child.stdout.setEncoding('utf8').on('data', (d: string) => (out += d));
    child.stderr.setEncoding('utf8').on('data', (d: string) => (out += d));
    child.on('error', fail);
    child.on('close', (code) => done({ status: code ?? -1, out }));
  });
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

describe(`${ID} AC-G72: extension.json under the repo's real validator (tier P)`, () => {
  let positive: { status: number; out: string };
  let negative: { status: number; out: string };
  beforeAll(async () => {
    [positive, negative] = await Promise.all([validate(stage()), validate(stage((m) => (m['id'] = 'graph-explorer-service')))]);
  });

  it('validates under scripts/validate-manifests.ts (exit 0)', () => {
    const r = positive;
    expect({ status: r.status, ok: r.out.includes('validate-manifests: OK') }).toEqual({ status: 0, ok: true });
    expect(r.out).not.toContain('does not appear to be invocation-guidance-shaped'); // the description keeps the "use this ..." shape
  });

  it('negative control: the same validator rejects an id that ends with its type name (exit 1), so the check above can fail', () => {
    const r = negative;
    expect(r.status).toBe(1);
    expect(r.out).toContain('validate-manifests: FAILED');
  });
});
