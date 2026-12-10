/**
 * libs/install-engine/src/ledger-upsert.spec.ts
 *
 * The ledger keeps one record per target. Reinstalling an extension used to append another
 * file-drop or config-merge record each time, so the stored hash went stale and `soxe diff`
 * reported drift on files that were correct. Records are now replaced in place, and
 * compactActions() clears duplicates written before that.
 *
 * ACs:
 *   AC1 recording the same file-drop twice leaves one record, holding the latest hash.
 *   AC2 config-merge records are keyed by file AND key path: two keys in one file both stay.
 *   AC3 different files never replace each other.
 *   AC4 compactActions() keeps the newest record per target, drops the older ones, and
 *       reports how many it removed.
 *
 * The user data root is sandboxed (SOX_ECOSYSTEM_HOME) and nothing here calls save().
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { Ledger, type LedgerAction } from './ledger.js';

let base: string;
let prevDataHome: string | undefined;

beforeEach(() => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-upsert-')));
  prevDataHome = process.env['SOX_ECOSYSTEM_HOME'];
  process.env['SOX_ECOSYSTEM_HOME'] = path.join(base, 'data');
});

afterEach(() => {
  if (prevDataHome === undefined) delete process.env['SOX_ECOSYSTEM_HOME'];
  else process.env['SOX_ECOSYSTEM_HOME'] = prevDataHome;
  fs.rmSync(base, { recursive: true, force: true });
});

function freshLedger(): Ledger {
  return Ledger.load(base, { isProject: false });
}

const AGENT = '/home/u/.claude/agents/researcher.md';

describe('ledger keeps one record per target', () => {
  it('AC1: recording the same file-drop twice leaves one record with the latest hash', () => {
    const ledger = freshLedger();
    ledger.record({ ext: 'researcher', host: 'claude', scope: 'user', action: { cap: 'file-drop', file: AGENT, keyPath: '', appliedHash: 'sha256:old' } });
    ledger.record({ ext: 'researcher', host: 'claude', scope: 'user', action: { cap: 'file-drop', file: AGENT, keyPath: '', appliedHash: 'sha256:new' } });

    const actions = ledger.actionsFor('researcher', 'claude', 'user');
    expect(actions).toHaveLength(1);
    expect(actions[0]?.appliedHash).toBe('sha256:new');
  });

  it('AC2: two config-merge keys in one file are two records', () => {
    const ledger = freshLedger();
    const file = '/home/u/.codex/config.toml';
    ledger.record({ ext: 'researcher', host: 'codex', scope: 'user', action: { cap: 'config-merge', file, keyPath: 'agents.researcher', appliedHash: 'sha256:a' } });
    ledger.record({ ext: 'researcher', host: 'codex', scope: 'user', action: { cap: 'config-merge', file, keyPath: 'mcp_servers.search', appliedHash: 'sha256:b' } });
    ledger.record({ ext: 'researcher', host: 'codex', scope: 'user', action: { cap: 'config-merge', file, keyPath: 'agents.researcher', appliedHash: 'sha256:c' } });

    const actions = ledger.actionsFor('researcher', 'codex', 'user');
    expect(actions.map((a) => [a.keyPath, a.appliedHash])).toEqual([
      ['agents.researcher', 'sha256:c'],
      ['mcp_servers.search', 'sha256:b'],
    ]);
  });

  it('AC3: different files never replace each other', () => {
    const ledger = freshLedger();
    ledger.record({ ext: 'review', host: 'claude', scope: 'user', action: { cap: 'file-drop', file: '/home/u/.claude/agents/review.md', keyPath: '', appliedHash: 'sha256:r' } });
    ledger.record({ ext: 'review', host: 'claude', scope: 'user', action: { cap: 'file-drop', file: '/home/u/.claude/agents/review-helper.md', keyPath: '', appliedHash: 'sha256:h' } });

    expect(ledger.actionsFor('review', 'claude', 'user')).toHaveLength(2);
  });

  it('AC4: compactActions keeps the newest record per target and reports the removed count', () => {
    const ledger = freshLedger();
    // Simulate a ledger written before record() replaced in place: append directly.
    const entries = ledger.entries();
    expect(entries).toHaveLength(0);
    const stale = (hash: string): LedgerAction => ({ cap: 'file-drop', file: AGENT, keyPath: '', appliedHash: hash });
    ledger.record({ ext: 'researcher', host: 'claude', scope: 'user', action: stale('sha256:1') });
    const entry = ledger.entries()[0];
    expect(entry).toBeDefined();
    entry?.actions.push(stale('sha256:2'), stale('sha256:3'));

    const removed = ledger.compactActions();

    expect(removed).toBe(2);
    const actions = ledger.actionsFor('researcher', 'claude', 'user');
    expect(actions).toHaveLength(1);
    expect(actions[0]?.appliedHash).toBe('sha256:3');
    expect(ledger.compactActions()).toBe(0);
  });
});
