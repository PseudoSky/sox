/**
 * libs/install-engine/src/config-format-reversal.spec.ts
 *
 * Regression suite: uninstall and update must edit a shared config in its own format and must
 * never replace it with a placeholder object. Incident: uninstalling `researcher` reversed a
 * config-merge entry on ~/.codex/config.toml; the reversal read the TOML as JSON, failed,
 * treated it as `{}`, and wrote `{}` back over the whole file.
 *
 * ACs:
 *   AC1 a TOML target keeps its foreign keys and comments through a reversal; only the
 *       sox-owned key is removed, and the file stays valid TOML.
 *   AC2 a reversal that removes the last sox-owned key from a TOML target leaves no `{}`.
 *   AC3 an unparseable target aborts the reversal (ReverseAbortError) and is left byte-identical.
 *   AC4 writing an empty config to a TOML path that does not exist creates no file.
 *
 * Every test sandboxes the user data root (SOX_ECOSYSTEM_HOME) so no real ledger is touched.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { readConfig, writeConfig } from './capabilities/config-merge.js';
import { Ledger } from './ledger.js';
import { ReverseAbortError, uninstall } from './lifecycle.js';

let base: string;
let scopeRoot: string;
let prevDataHome: string | undefined;

beforeEach(() => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'config-format-reversal-')));
  scopeRoot = path.join(base, 'ws');
  fs.mkdirSync(scopeRoot, { recursive: true });
  prevDataHome = process.env['SOX_ECOSYSTEM_HOME'];
  process.env['SOX_ECOSYSTEM_HOME'] = path.join(base, 'data');
});

afterEach(() => {
  if (prevDataHome === undefined) delete process.env['SOX_ECOSYSTEM_HOME'];
  else process.env['SOX_ECOSYSTEM_HOME'] = prevDataHome;
  fs.rmSync(base, { recursive: true, force: true });
});

/** Record one config-merge action for `ext` pointing at `file`, then return the ledger. */
function recordConfigMerge(file: string, keyPath: string): Ledger {
  const ledger = Ledger.load(scopeRoot, { isProject: false });
  ledger.record({
    ext: 'researcher',
    host: 'codex',
    scope: 'project',
    action: { cap: 'config-merge', file, keyPath, appliedHash: 'sha256:placeholder' },
  });
  ledger.save();
  return ledger;
}

function reverse(ledger: Ledger): Promise<void> {
  return uninstall({
    ext: 'researcher',
    host: 'codex',
    scope: 'project',
    scopeRoot,
    isProject: false,
    ledger,
  });
}

const CODEX_TOML = [
  '# user settings, must survive',
  'model = "gpt-5.6"',
  '',
  '[mcp_servers.search]',
  'command = "npx"',
  '',
  '[agents.researcher]',
  'description = "Discovery researcher"',
  'model = "gpt-5.6-luna"',
  '',
].join('\n');

describe('config-merge reversal keeps the config in its own format', () => {
  it('AC1: a TOML target loses only the sox-owned key; foreign keys and comments survive', async () => {
    const file = path.join(scopeRoot, 'config.toml');
    fs.writeFileSync(file, CODEX_TOML, 'utf8');
    const ledger = recordConfigMerge(file, 'agents.researcher');

    await reverse(ledger);

    const after = fs.readFileSync(file, 'utf8');
    expect(after).toContain('# user settings, must survive');
    expect(after).toContain('[mcp_servers.search]');
    expect(after).not.toContain('researcher');
    const parsed = await readConfig(file);
    // The emptied [agents] table is left in place: reversal removes the key, not its parent table.
    expect(parsed).toEqual({ model: 'gpt-5.6', mcp_servers: { search: { command: 'npx' } }, agents: {} });
  });

  it('AC2: removing the last sox-owned key from a TOML target never writes a {} placeholder', async () => {
    const file = path.join(scopeRoot, 'config.toml');
    fs.writeFileSync(file, '[agents.researcher]\ndescription = "x"\n', 'utf8');
    const ledger = recordConfigMerge(file, 'agents.researcher');

    await reverse(ledger);

    const after = fs.readFileSync(file, 'utf8');
    expect(after).not.toMatch(/^\s*\{\s*\}/);
    expect(await readConfig(file)).toEqual({ agents: {} });
  });

  it('AC3: an unparseable target aborts the reversal and is left byte-identical', async () => {
    const file = path.join(scopeRoot, 'config.toml');
    const broken = 'model = \n[agents.researcher\n';
    fs.writeFileSync(file, broken, 'utf8');
    const ledger = recordConfigMerge(file, 'agents.researcher');

    await expect(reverse(ledger)).rejects.toBeInstanceOf(ReverseAbortError);
    expect(fs.readFileSync(file, 'utf8')).toBe(broken);
  });

  it('AC3: a JSON target that does not parse aborts the reversal and is left byte-identical', async () => {
    const file = path.join(scopeRoot, 'settings.json');
    const broken = '{ "mcpServers": { "a": ';
    fs.writeFileSync(file, broken, 'utf8');
    const ledger = recordConfigMerge(file, 'mcpServers.a');

    await expect(reverse(ledger)).rejects.toBeInstanceOf(ReverseAbortError);
    expect(fs.readFileSync(file, 'utf8')).toBe(broken);
  });

  it('AC4: writing an empty config to a missing TOML path creates no file', async () => {
    const file = path.join(scopeRoot, 'fresh', 'config.toml');

    await writeConfig(file, {});

    expect(fs.existsSync(file)).toBe(false);
  });
});
