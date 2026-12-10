/**
 * libs/install-engine/src/array-merge-toml.spec.ts
 *
 * array-merge on a TOML target goes through the same format-aware helpers as config-merge.
 * The hand-rolled serializer it used before dropped comments and rewrote unrelated tables.
 *
 * ACs:
 *   AC1 apply appends the values and keeps every comment and foreign key in the file.
 *   AC2 reverse removes only the appended values and keeps the file's comments.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { readConfig } from './capabilities/config-merge.js';
import { apply, reverse } from './capabilities/array-merge.js';
import { Ledger } from './ledger.js';

let base: string;
let prevDataHome: string | undefined;

beforeEach(() => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'array-merge-toml-')));
  prevDataHome = process.env['SOX_ECOSYSTEM_HOME'];
  process.env['SOX_ECOSYSTEM_HOME'] = path.join(base, 'data');
});

afterEach(() => {
  if (prevDataHome === undefined) delete process.env['SOX_ECOSYSTEM_HOME'];
  else process.env['SOX_ECOSYSTEM_HOME'] = prevDataHome;
  fs.rmSync(base, { recursive: true, force: true });
});

const TOML = [
  '# codex settings, comment must survive',
  'model = "gpt-5.6"',
  '',
  '[mcp]',
  '# the list the user curated',
  'enabled = ["alpha"]',
  '',
].join('\n');

function ctx(file: string, ledger: Ledger, values: string[]) {
  return {
    host: 'codex',
    scope: 'user',
    scopeRoot: base,
    ext: 'researcher',
    target: { filePath: file, keyPath: 'mcp.enabled' },
    payload: { values },
    ledger,
  };
}

describe('array-merge on a TOML target', () => {
  it('AC1: apply appends values and keeps comments and foreign keys', async () => {
    const file = path.join(base, 'config.toml');
    fs.writeFileSync(file, TOML, 'utf8');
    const ledger = Ledger.load(base, { isProject: false });

    await apply(ctx(file, ledger, ['beta']));

    const after = fs.readFileSync(file, 'utf8');
    expect(after).toContain('# codex settings, comment must survive');
    expect(after).toContain('# the list the user curated');
    const parsed = (await readConfig(file)) as { model: string; mcp: { enabled: string[] } };
    expect(parsed.model).toBe('gpt-5.6');
    expect(parsed.mcp.enabled).toEqual(['alpha', 'beta']);
  });

  it('AC2: reverse removes only the appended value and keeps comments', async () => {
    const file = path.join(base, 'config.toml');
    fs.writeFileSync(file, TOML, 'utf8');
    const ledger = Ledger.load(base, { isProject: false });
    await apply(ctx(file, ledger, ['beta']));

    await reverse(ctx(file, ledger, ['beta']));

    const after = fs.readFileSync(file, 'utf8');
    expect(after).toContain('# codex settings, comment must survive');
    const parsed = (await readConfig(file)) as { mcp: { enabled: string[] } };
    expect(parsed.mcp.enabled).toEqual(['alpha']);
  });
});
