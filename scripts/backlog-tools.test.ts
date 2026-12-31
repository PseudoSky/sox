/**
 * The backlog tools against a stand-in `adhd-backlog` on PATH. The stand-in
 * answers only the verbs and reply shapes of the real CLI, so a call to a
 * removed verb (or to the old `backlog` bin) fails here.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const TOOLS = resolve(__dirname, '../tools');

const STUB = `#!/usr/bin/env node
const [ns, verb, flag, raw] = process.argv.slice(2);
const reply = (body) => { console.log(JSON.stringify(body)); process.exit(body.ok ? 0 : 1); };
const fail = (code) => reply({ ok: false, error: { code, message: code } });
if (ns !== 'backlog' || flag !== '--input' || !['query', 'get'].includes(verb)) fail('not_found');
if (process.env.STUB_DOWN) process.exit(134);
const input = JSON.parse(raw);
const items = JSON.parse(process.env.STUB_ITEMS || '[]');
if (verb === 'get') {
  const item = items.find((i) => i.uid === input.uid);
  item ? reply({ ok: true, data: { uid: item.uid } }) : fail('item_not_found');
}
const offset = input.offset || 0;
const page = items.slice(offset, offset + input.limit);
reply({ ok: true, data: { items: page, hasMore: offset + page.length < items.length, meta: { total: items.length } } });
`;

let root: string;
function write(rel: string, content: string): void {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), content);
}
beforeEach(() => {
  // Reached through a symlink, as a checkout can be: the tools must still run.
  const real = mkdtempSync(join(tmpdir(), 'backlog-tools-'));
  root = `${real}-link`;
  symlinkSync(real, root);
  cpSync(TOOLS, join(root, 'tools'), { recursive: true });
  write('bin/adhd-backlog', STUB);
  chmodSync(join(root, 'bin/adhd-backlog'), 0o755);
});
afterEach(() => {
  rmSync(realpathSync(root), { recursive: true, force: true });
  rmSync(root, { force: true });
});

function run(tool: string, args: string[], items: object[], env: Record<string, string> = {}) {
  const result = spawnSync(process.execPath, [join(root, 'tools', tool), ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `${join(root, 'bin')}${delimiter}${process.env.PATH}`,
      STUB_ITEMS: JSON.stringify(items),
      ...env,
    },
  });
  return { code: result.status, output: `${result.stdout}${result.stderr}` };
}

const item = (n: number, title = `item ${n}`) => ({ uid: `uid-${n}`, title, status: 'open', body: '' });

describe('check-backlog-citations', () => {
  function repo(source: string): void {
    write('src/a.ts', source);
    write('tools/backlog-legacy-ids.json', '["BL-1"]');
    write('tools/backlog-citation-allowlist.json', '{}');
    execFileSync('git', ['init', '-q'], { cwd: root });
    // Only the source: the copied tools cite real ids of their own.
    execFileSync('git', ['add', 'src'], { cwd: root });
  }

  it('knows an id from the register or from the title of a live item on any page', () => {
    repo('// BL-1 and BUG-2\n');
    const items = [...Array.from({ length: 200 }, (_, n) => item(n)), item(200, 'BUG-2: late page')];

    const result = run('check-backlog-citations.mjs', [], items);

    expect(result.output).toContain('UNRESOLVED ids            : 0');
    expect(result.code).toBe(0);
  });

  it('fails on an id nobody filed, even if an item merely mentions it', () => {
    repo('// DEBT-3\n');

    const result = run('check-backlog-citations.mjs', [], [item(1, 'follow-up to DEBT-3')]);

    expect(result.code).toBe(1);
    expect(result.output).toContain('DEBT-3');
  });

  it('refuses to judge against an empty store', () => {
    repo('// BL-1\n');

    const result = run('check-backlog-citations.mjs', [], []);

    expect(result.code).not.toBe(0);
    expect(result.output).toContain('no backlog items for project "sox-ecosystem"');
  });
});

describe('audit-closed-items', () => {
  it('reads closed items through adhd-backlog', () => {
    execFileSync('git', ['init', '-q'], { cwd: root });

    const result = run('audit-closed-items.mjs', ['--json'], [item(1)]);

    expect(result.code).toBe(0);
    expect(JSON.parse(result.output).fetchedCount).toBe(1);
  });
});

describe('backlog-verify-durable', () => {
  const verify = (uid: string, env: Record<string, string> = {}) => {
    write('store.db', '');
    return run('backlog-verify-durable.mjs', ['--uid', uid, '--store', join(root, 'store.db')], [item(1)], env);
  };

  it('passes an item a fresh process can read', () => {
    expect(verify('uid-1').code).toBe(0);
  });

  it('fails a phantom write', () => {
    const result = verify('uid-9');

    expect(result.code).toBe(1);
    expect(result.output).toContain('NOT_FOUND');
  });

  it('says it cannot tell when the CLI dies', () => {
    const result = verify('uid-1', { STUB_DOWN: '1' });

    expect(result.code).toBe(2);
    expect(result.output).toContain('UNKNOWN');
  });
});
