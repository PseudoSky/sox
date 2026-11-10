// Tests for the review agent extension. Pure parsing/grading: nothing here spawns a process,
// touches the network, or installs anything (the install check is recorded in CHANGELOG evidence).
// Run: node --test extensions/agents/review/review.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { checkReadOnly as checkReadOnlyStrict, REVIEW_PROFILE, GIT_DIFF_BASH, GIT_DIFF_ALLOW } from './check-readonly.mjs';

/** The review agent's profile: bash only as the canonical read-only git-diff map. Other agents use the strict (no-profile) form. */
const checkReadOnly = (m) => checkReadOnlyStrict(m, REVIEW_PROFILE);
import { createHash } from 'node:crypto';

const here = dirname(fileURLToPath(import.meta.url));
const rd = (p) => readFileSync(join(here, p), 'utf8');
const manifest = JSON.parse(rd('extension.json'));
const prose = rd('review.md');

const placeholders = (t) => [...t.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]);
const residue = (t) => t.replace(/\{\{\w+\}\}/g, '').trim();

/** A negative control must be rejected for the EXPECTED reason: `notDeepEqual(findings, [])` passes on any unrelated finding. */
function assertFinding(findings, expected, label) {
  assert.ok(findings.some((f) => expected.test(f)), `${label}: expected a finding matching ${expected}, got ${JSON.stringify(findings)}`);
  assert.ok(findings.length > 0);
}

// ---- AC1 -------------------------------------------------------------------------------
test('2f81569f T11.AC1 shipped manifest is read-only', () => {
  assert.deepEqual(checkReadOnly(manifest), []);
});

for (const [label, mutate, expected] of [
  ['edit tool added', (m) => m.agent.tools.push('edit'), /agent\.tools declares "edit"/],
  ['write tool added', (m) => m.agent.tools.push('write'), /agent\.tools declares "write"/],
  ['shell tool added', (m) => m.agent.tools.push('shell'), /agent\.tools declares "shell"/],
  ['apply_patch added', (m) => m.agent.tools.push('apply_patch'), /agent\.tools declares "apply_patch"/],
  ['claude Write added', (m) => m.render.claude.tools.push('Write'), /render\.claude\.tools declares "Write"/],
  ['claude NotebookEdit added', (m) => m.render.claude.tools.push('NotebookEdit'), /render\.claude\.tools declares "NotebookEdit"/],
  ['edit permission loosened', (m) => { m.agent.permission.edit = 'allow'; }, /^permission\.edit is not "deny"/],
  ['bash permission loosened', (m) => { m.agent.permission.bash = { '*': 'allow' }; }, /^permission\.bash is neither "deny" nor exactly the allowlisted/],
  ['memory server tool added', (m) => m.agent.tools.push({ logical: 'memory', server: 'memory-server' }), /agent\.tools declares a non-core tool object/],
  ...['task', 'skill', 'webfetch', 'websearch', 'question', 'todowrite'].map((k) => [`${k} permission loosened`, (m) => { m.agent.permission[k] = 'allow'; }, new RegExp(`^permission\\.${k} is not "deny"`)]),
  ...['task', 'skill', 'webfetch', 'websearch', 'question', 'todowrite'].map((k) => [`${k} permission removed`, (m) => { delete m.agent.permission[k]; }, new RegExp(`^permission\\.${k} is not "deny"`)]),
  ['git-diff map with a guard removed', (m) => { delete m.agent.permission.bash['*--o*']; }, /permission\.bash is neither "deny" nor exactly/],
  ['git-diff map with a second allow', (m) => { m.agent.permission.bash['git -C * status'] = 'allow'; }, /permission\.bash is neither "deny" nor exactly/],
  ['git-diff map with the allow widened', (m) => { const b = m.agent.permission.bash; delete b[GIT_DIFF_ALLOW]; b['git *'] = 'allow'; }, /permission\.bash is neither "deny" nor exactly/],
  ['git-diff map with --ext-diff guard flipped to allow', (m) => { m.agent.permission.bash['*--e*'] = 'allow'; }, /permission\.bash is neither "deny" nor exactly/],
  ['render.opencode.permission replaces the map with bash allowed wholesale', (m) => { m.render.opencode.permission = { ...m.agent.permission, bash: 'allow' }; }, /render\.opencode\.permission\.bash is neither/],
  ['render.agent-mcp.permissions gets the git-diff map', (m) => { m.render['agent-mcp'].permissions = { bash: GIT_DIFF_BASH }; }, /render\.agent-mcp\.permissions\.bash is not "deny"/],
  ['render.agent-mcp.tools declares Bash', (m) => { m.render['agent-mcp'].tools = ['Bash']; }, /render\.agent-mcp\.tools declares "Bash"/],
  ['render.opencode.permission replaces the map with edit allowed', (m) => { m.render.opencode.permission = { edit: 'allow', write: 'deny', bash: 'deny' }; }, /render\.opencode\.permission replaces the IR map and omits "edit: deny"/],
  ['render.opencode.permission replaces the map and omits denies', (m) => { m.render.opencode.permission = { read: 'allow' }; }, /render\.opencode\.permission replaces the IR map and omits "write: deny"/],
  ['render.agent-mcp.permissions loosens edit', (m) => { m.render['agent-mcp'].permissions = { edit: 'allow' }; }, /render\.agent-mcp\.permissions\.edit is not "deny"/],
  ['render.agent-mcp grants an MCP server', (m) => { m.render['agent-mcp'].mcpServers = { fs: { command: 'x' } }; }, /render\.agent-mcp\.mcpServers grants MCP servers/],
  ['render.agent-mcp.tools declares bash', (m) => { m.render['agent-mcp'].tools = ['bash']; }, /render\.agent-mcp\.tools declares "bash"/],
]) {
  test(`2f81569f T11.AC1 negative control: ${label} is rejected`, () => {
    const m = structuredClone(manifest);
    mutate(m);
    assertFinding(checkReadOnly(m), expected, label);
  });
}

test('2f81569f T11.AC1 a render override that keeps every deny is accepted', () => {
  const m = structuredClone(manifest);
  m.render.opencode.permission = { ...m.agent.permission };
  m.render['agent-mcp'].permissions = { edit: 'deny' };
  assert.deepEqual(checkReadOnly(m), []);
});

test('2f81569f T11.AC1 prose contract states the agent cannot edit or write and runs only the git-diff form', () => {
  assert.match(prose, /no edit or write tools and run nothing but the one read-only git-diff form/);
});

// ---- 0.3.0 AC2: bash is opt-in per profile; every other read-only agent still must deny it -------------
test('0.3.0 AC2 strict mode (the default for any other read-only agent) rejects the shipped bash map and Bash tool', () => {
  const f = checkReadOnlyStrict(manifest);
  assert.ok(f.some((x) => x === 'permission.bash is not "deny"'), JSON.stringify(f));
  assert.ok(f.some((x) => /agent\.tools declares "bash"/.test(x)));
  const strictDeny = structuredClone(manifest);
  strictDeny.agent.permission.bash = 'deny';
  strictDeny.agent.tools = ['read', 'glob', 'grep'];
  strictDeny.render.claude.tools = ['Read', 'Grep', 'Glob'];
  assert.deepEqual(checkReadOnlyStrict(strictDeny), []);
});

test('0.3.0 AC2 the shipped bash map is exactly the canonical git-diff map, with the one allow and every guard after the deny-all', () => {
  assert.deepEqual(manifest.agent.permission.bash, GIT_DIFF_BASH);
  const keys = Object.keys(manifest.agent.permission.bash);
  assert.equal(keys[0], '*');
  assert.equal(manifest.agent.permission.bash['*'], 'deny');
  assert.deepEqual(Object.entries(GIT_DIFF_BASH).filter(([, a]) => a === 'allow').map(([k]) => k), [GIT_DIFF_ALLOW]);
  for (const g of ['*>*', '*|*', '*;*', '*$*', '*--o*', '*--e*', '*--t*', '*--g*', '* -c*']) assert.equal(GIT_DIFF_BASH[g], 'deny', g);
  assert.deepEqual(manifest.agent.tools, ['read', 'glob', 'grep', 'bash']);
  assert.deepEqual(manifest.render.claude.tools, ['Read', 'Grep', 'Glob', 'Bash']);
  assert.equal(manifest.render.claude.version, `v${manifest.version}`);
  assert.equal(manifest.version, '0.4.0');
});

test('0.4.0 conformance mode: one mode row, departures only, never the document\'s merits', () => {
  assert.match(prose, /\| First line `mode: conformance`, line 2 the absolute path of a reference document/);
  const c = prose.slice(prose.indexOf('## Conformance mode'));
  assert.match(c, /\[omitted\|added\|changed\|reversed\] <doc>:<line>/);
  assert.match(c, /never its merits/);
  assert.match(c, /verdict: conforms/);
});

test('0.4.0 conformance mode output contract: mode list, read-only tools, and the documented verdict exception are all stated', () => {
  assert.match(prose, /First line: `mode: <static\|blind\|blind-deep\|conformance>`/);
  const c = prose.slice(prose.indexOf('## Conformance mode'));
  assert.match(c, /Tools: Read, Grep, Glob, and Bash only for the read-only git-diff form above; never edit or write/);
  assert.match(prose, /Conformance mode is the one documented exception: it ends `verdict: conforms\|departs`/);
  assert.match(c, /never `approve` or `changes-requested`/);
});

test('0.3.0 AC2 no allowed command is write-capable: the allow pattern fixes --no-ext-diff --no-textconv, and guards deny output/ext/textconv/config prefixes', () => {
  assert.match(GIT_DIFF_ALLOW, /^git -C \* --no-pager diff --no-ext-diff --no-textconv \*$/);
  // opencode wildcard semantics modeled: `*` = any run, last matching rule wins, and BOTH sides have `\\` rewritten to `/` (a `*\\*` guard denied every path: measured live, see DESIGN.md)
  const norm = (x) => x.replaceAll('\\', '/');
  const rx = (pat) => new RegExp('^' + norm(pat).replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$');
  const decide = (cmd) => Object.entries(GIT_DIFF_BASH).filter(([p]) => rx(p).test(norm(cmd))).map(([, a]) => a).pop() ?? 'deny';
  const ok = ['git -C /r --no-pager diff --no-ext-diff --no-textconv main...HEAD', 'git -C /r --no-pager diff --no-ext-diff --no-textconv --name-only a...b', 'git -C /r --no-pager diff --no-ext-diff --no-textconv a...b -- src/x.js'];
  for (const c of ok) assert.equal(decide(c), 'allow', c);
  const bad = ['git -C /r --no-pager diff --no-ext-diff --no-textconv --output=x a...b', 'git -C /r --no-pager diff --no-ext-diff --no-textconv --out=x a...b', 'git -C /r --no-pager diff --no-ext-diff --no-textconv --ext-diff a...b', 'git -C /r --no-pager diff --no-ext-diff --no-textconv --textconv a...b',
    'git -C /r --no-pager diff --no-ext-diff --no-textconv a...b > x', 'git -C /r --no-pager diff --no-ext-diff --no-textconv a...b | tee x', 'git -C /r -c core.pager=x --no-pager diff --no-ext-diff --no-textconv a...b', 'git -C /r --git-dir=/e --no-pager diff --no-ext-diff --no-textconv a...b',
    'git -C /r --no-pager diff --no-ext-diff --no-textconv a...b; rm x', 'git -C /r --no-pager diff --no-ext-diff --no-textconv $(id)...b', 'git -C /r --no-pager status', 'ls', 'cat /etc/passwd', 'git -C /r --no-pager diff a...b'];
  for (const c of bad) assert.equal(decide(c), 'deny', c);
});

// ---- cac771f8 AC2 ----------------------------------------------------------------------
// agent-mcp.ts deriveTooling(): `override?.permission` (singular) replaces the IR map and an explicit
// render.agent-mcp.nativeTooling.<member> wins over the derived one, so check-readonly must guard both.
for (const [label, mutate, expected] of [
  ['nativeTooling.shell:true', (m) => { m.render['agent-mcp'].nativeTooling = { shell: true }; }, /nativeTooling\.shell enables shell/],
  ['nativeTooling.shell as an allowCommands object', (m) => { m.render['agent-mcp'].nativeTooling = { shell: { allowCommands: ['ls'] } }; }, /nativeTooling\.shell enables shell/],
  ['nativeTooling.dispatch:true', (m) => { m.render['agent-mcp'].nativeTooling = { dispatch: true }; }, /nativeTooling\.dispatch enables dispatch/],
  ['nativeTooling.dispatch as a gated object', (m) => { m.render['agent-mcp'].nativeTooling = { dispatch: { permissions: { 'agent-mcp.task': 'ask' } } }; }, /nativeTooling\.dispatch enables dispatch/],
  ['nativeTooling.fs:true (fs write)', (m) => { m.render['agent-mcp'].nativeTooling = { fs: true }; }, /nativeTooling\.fs grants fs write/],
  ['nativeTooling.fs object without readOnly', (m) => { m.render['agent-mcp'].nativeTooling = { fs: { permissions: {} } }; }, /nativeTooling\.fs is not readOnly:true/],
  ['nativeTooling.fs readOnly:false', (m) => { m.render['agent-mcp'].nativeTooling = { fs: { readOnly: false } }; }, /nativeTooling\.fs is not readOnly:true/],
  ['nativeTooling.fs readOnly with write_file allowed', (m) => { m.render['agent-mcp'].nativeTooling = { fs: { readOnly: true, permissions: { 'fs.write_file': 'allow' } } }; }, /fs\.permissions\.fs\.write_file is not "deny"/],
  ['nativeTooling.hitl:true', (m) => { m.render['agent-mcp'].nativeTooling = { hitl: true }; }, /nativeTooling\.hitl enables human-input/],
  ['nativeWebTools:true', (m) => { m.render['agent-mcp'].nativeWebTools = true; }, /nativeWebTools enables web access/],
  ['render.agent-mcp.permission (singular) loosens edit', (m) => { m.render['agent-mcp'].permission = { ...m.agent.permission, edit: 'allow' }; }, /render\.agent-mcp\.permission replaces the IR map and omits "edit: deny"/],
  ['render.agent-mcp.permission (singular) omits every deny', (m) => { m.render['agent-mcp'].permission = { read: 'allow' }; }, /render\.agent-mcp\.permission replaces the IR map and omits "bash: deny"/],
  ['render.claude.permission (singular) loosens bash', (m) => { m.render.claude.permission = { ...m.agent.permission, bash: { '*': 'allow' } }; }, /render\.claude\.permission\.bash is neither "deny" nor exactly the allowlisted/],
  ['render.agent-mcp.permission grants memory_*', (m) => { m.render['agent-mcp'].permission = { ...m.agent.permission, 'memory_*': 'allow' }; }, /render\.agent-mcp\.permission\.memory_\* is not "deny"/],
  ['render.opencode.permissions grants mcp__x__*', (m) => { m.render.opencode.permissions = { 'mcp__x__*': 'allow' }; }, /render\.opencode\.permissions\.mcp__x__\* is not "deny"/],
]) {
  test(`cac771f8 AC2 negative control: ${label} is rejected`, () => {
    const m = structuredClone(manifest);
    mutate(m);
    assertFinding(checkReadOnly(m), expected, label);
  });
}

test('cac771f8 AC2 read-only render overrides are accepted (no over-rejection)', () => {
  const m = structuredClone(manifest);
  m.render['agent-mcp'].nativeTooling = {
    shell: false,
    dispatch: false,
    hitl: false,
    fs: { readOnly: true, permissions: { 'fs.write_file': 'deny', 'fs.edit_file': 'deny' } },
  };
  m.render['agent-mcp'].nativeWebTools = false;
  m.render['agent-mcp'].permission = { ...m.agent.permission, bash: 'deny' };
  assert.deepEqual(checkReadOnly(m), []);
  m.render['agent-mcp'].nativeTooling = { fs: false };
  assert.deepEqual(checkReadOnly(m), []);
});

test('cac771f8 AC2 the CLI exits 1 on a nativeTooling.shell:true manifest and 0 on the shipped one', async () => {
  const { spawnSync } = await import('node:child_process');
  const { mkdtempSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const script = join(here, 'check-readonly.mjs');
  assert.equal(spawnSync(process.execPath, [script], { encoding: 'utf8' }).status, 0);
  const bad = structuredClone(manifest);
  bad.render['agent-mcp'].nativeTooling = { shell: true };
  const f = join(mkdtempSync(join(tmpdir(), 'review-ro-')), 'extension.json');
  writeFileSync(f, JSON.stringify(bad));
  const r = spawnSync(process.execPath, [script, f], { encoding: 'utf8' });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /nativeTooling\.shell enables shell/);
});

// ---- cac771f8 AC2 hardening (static-review findings) -----------------------------------
// Fail-closed: capabilities are checked against an allow-list, so names the checker has never seen are findings.
for (const [label, mutate, expected] of [
  ['wildcard permission rule "*": allow', (m) => { m.agent.permission['*'] = 'allow'; }, /^permission\.\* is a wildcard rule/],
  ['wildcard permission rule "*": ask', (m) => { m.agent.permission['*'] = 'ask'; }, /^permission\.\* is a wildcard rule/],
  ['glob-suffixed wildcard "tool_*": allow', (m) => { m.agent.permission['tool_*'] = 'allow'; }, /^permission\.tool_\* is a wildcard rule/],
  ['patch permission allowed', (m) => { m.agent.permission.patch = 'allow'; }, /^permission\.patch grants an unrecognised capability/],
  ['multiedit permission allowed', (m) => { m.agent.permission.multiedit = 'allow'; }, /^permission\.multiedit grants an unrecognised capability/],
  ['apply_patch permission allowed', (m) => { m.agent.permission.apply_patch = 'allow'; }, /^permission\.apply_patch grants an unrecognised capability/],
  ['github permission allowed', (m) => { m.agent.permission.github = 'allow'; }, /^permission\.github grants an unrecognised capability/],
  ['render.opencode.permission wildcard allow', (m) => { m.render.opencode.permission = { ...m.agent.permission, '*': 'allow' }; }, /^render\.opencode\.permission\.\* is a wildcard rule/],
  ['render.agent-mcp.permissions wildcard allow', (m) => { m.render['agent-mcp'].permissions = { '*': 'allow' }; }, /^render\.agent-mcp\.permissions\.\* is a wildcard rule/],
  ['agent.tools declares dispatch', (m) => { m.agent.tools.push('dispatch'); }, /agent\.tools declares "dispatch"/],
  ['agent.tools declares shell', (m) => { m.agent.tools.push('shell'); }, /agent\.tools declares "shell"/],
  ['agent.tools declares agent-catalog (dispatch capability)', (m) => { m.agent.tools.push('agent-catalog'); }, /agent\.tools declares "agent-catalog"/],
  ['agent.tools declares multiedit', (m) => { m.agent.tools.push('multiedit'); }, /agent\.tools declares "multiedit"/],
  ['render.claude.tools declares Task', (m) => { m.render.claude.tools.push('Task'); }, /render\.claude\.tools declares "Task"/],
  ['render.claude.tools declares WebFetch', (m) => { m.render.claude.tools.push('WebFetch'); }, /render\.claude\.tools declares "WebFetch"/],
  ['permission.task as an allow-list map (spawns a writer)', (m) => { m.agent.permission.task = { '*': 'deny', typescript: 'allow' }; }, /^permission\.task delegates to typescript/],
  ['render.opencode.permission.task as an allow-list map', (m) => { m.render.opencode.permission = { ...m.agent.permission, task: { debug: 'allow' } }; }, /^render\.opencode\.permission\.task delegates to debug/],
  ['render.agent-mcp.permissions.allowedAgents', (m) => { m.render['agent-mcp'].permissions = { allowedAgents: ['typescript'] }; }, /permissions\.allowedAgents delegates to other agents/],
  ['render.agent-mcp.permissions.allowedAgents as a non-array', (m) => { m.render['agent-mcp'].permissions = { allowedAgents: 'typescript' }; }, /permissions\.allowedAgents delegates to other agents/],
  ['nativeTooling.fs.permissions wildcard allow', (m) => { m.render['agent-mcp'].nativeTooling = { fs: { readOnly: true, permissions: { 'fs.*': 'allow' } } }; }, /fs\.permissions\.fs\.\* is not "deny"/],
  ['nativeTooling.fs.permissions move_file allowed', (m) => { m.render['agent-mcp'].nativeTooling = { fs: { readOnly: true, permissions: { 'fs.move_file': 'ask' } } }; }, /fs\.permissions\.fs\.move_file is not "deny"/],
  ['nativeTooling unknown native member', (m) => { m.render['agent-mcp'].nativeTooling = { git: true }; }, /nativeTooling\.git grants an unrecognised native member/],
  ['claudecli provider allowedBuiltinTools grants Bash', (m) => { m.render['agent-mcp'].provider = { type: 'claudecli', allowedBuiltinTools: ['Read', 'Bash'] }; }, /allowedBuiltinTools declares "Bash"/],
  ['claudecli provider allowedBuiltinTools grants Write', (m) => { m.render['agent-mcp'].provider = { type: 'claudecli', allowedBuiltinTools: ['Write'] }; }, /allowedBuiltinTools declares "Write"/],
]) {
  test(`cac771f8 AC2 hardening: ${label} is rejected`, () => {
    const m = structuredClone(manifest);
    mutate(m);
    assertFinding(checkReadOnly(m), expected, label);
  });
}

test('cac771f8 AC2 hardening: read-only grants stay accepted (allow-list is not over-strict)', () => {
  const m = structuredClone(manifest);
  m.agent.tools.push('list', 'Glob');
  m.agent.permission.list = 'allow';
  m.agent.permission.external_directory = 'allow';
  m.render['agent-mcp'].permissions = { allowedAgents: [] };
  m.render['agent-mcp'].provider = { type: 'claudecli', allowedBuiltinTools: ['Read', 'Grep', 'Glob'] };
  m.render['agent-mcp'].nativeTooling = { fs: { readOnly: true, permissions: { 'fs.read_file': 'allow', 'fs.list_directory': 'ask', 'fs.search_files': 'allow', 'fs.write_file': 'deny' } } };
  assert.deepEqual(checkReadOnly(m), []);
});

// A null/garbled field must yield a NAMED `malformed:` finding, never a thrown TypeError.
for (const [label, mutate, expected] of [
  ['render.opencode.permission: null', (m) => { m.render.opencode.permission = null; }, /^malformed: render\.opencode\.permission must be an object \(got null\)/],
  ['render.agent-mcp.permissions: null', (m) => { m.render['agent-mcp'].permissions = null; }, /^malformed: render\.agent-mcp\.permissions must be an object \(got null\)/],
  ['agent.permission: null', (m) => { m.agent.permission = null; }, /^malformed: agent\.permission must be an object \(got null\)/],
  ['agent.permission: array', (m) => { m.agent.permission = []; }, /^malformed: agent\.permission must be an object \(got an array\)/],
  ['agent.tools: a string (would iterate characters)', (m) => { m.agent.tools = 'read'; }, /^malformed: agent\.tools must be an array \(got string\)/],
  ['agent.tools: null', (m) => { m.agent.tools = null; }, /^malformed: agent\.tools must be an array \(got null\)/],
  ['render.claude.tools: an object', (m) => { m.render.claude.tools = { 0: 'Read' }; }, /^malformed: render\.claude\.tools must be an array/],
  ['render.claude: null', (m) => { m.render.claude = null; }, /^malformed: render\.claude must be an object \(got null\)/],
  ['render: null', (m) => { m.render = null; }, /^malformed: render must be an object \(got null\)/],
  ['agent: null', (m) => { m.agent = null; }, /^malformed: agent must be an object \(got null\)/],
  ['render.agent-mcp.nativeTooling: null', (m) => { m.render['agent-mcp'].nativeTooling = null; }, /^malformed: render\.agent-mcp\.nativeTooling must be an object \(got null\)/],
  ['nativeTooling.fs.permissions: null', (m) => { m.render['agent-mcp'].nativeTooling = { fs: { readOnly: true, permissions: null } }; }, /^malformed: render\.agent-mcp\.nativeTooling\.fs\.permissions must be an object/],
  ['provider.allowedBuiltinTools: a string', (m) => { m.render['agent-mcp'].provider = { type: 'claudecli', allowedBuiltinTools: 'Bash' }; }, /^malformed: render\.agent-mcp\.provider\.allowedBuiltinTools must be an array/],
]) {
  test(`cac771f8 AC2 hardening: ${label} is a named malformed finding, not a crash`, () => {
    const m = structuredClone(manifest);
    mutate(m);
    let findings;
    assert.doesNotThrow(() => { findings = checkReadOnly(m); });
    assertFinding(findings, expected, label);
  });
}

test('cac771f8 AC2 hardening: a non-object manifest is a malformed finding (null, array, number)', () => {
  for (const bad of [null, [], 7, 'x']) {
    assert.deepEqual(checkReadOnly(bad), [`malformed: manifest must be an object (got ${bad === null ? 'null' : Array.isArray(bad) ? 'an array' : typeof bad})`]);
  }
});

test('cac771f8 AC2 hardening: CLI exit codes 0 ok / 1 violation / 2 unreadable / 3 malformed, and never a stack trace', async () => {
  const { spawnSync } = await import('node:child_process');
  const { mkdtempSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const script = join(here, 'check-readonly.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'review-ro-cli-'));
  const run = (content) => {
    const f = join(dir, `m-${Math.random().toString(36).slice(2)}.json`);
    writeFileSync(f, content);
    return spawnSync(process.execPath, [script, f], { encoding: 'utf8' });
  };
  const ok = run(JSON.stringify(manifest));
  assert.equal(ok.status, 0);
  const violation = structuredClone(manifest);
  violation.agent.permission['*'] = 'allow';
  const v = run(JSON.stringify(violation));
  assert.equal(v.status, 1);
  assert.match(v.stderr, /wildcard rule/);
  const unreadable = run('{not json');
  assert.equal(unreadable.status, 2);
  assert.match(unreadable.stderr, /cannot read/);
  const nullPerm = structuredClone(manifest);
  nullPerm.render.opencode.permission = null;
  const mal = run(JSON.stringify(nullPerm));
  assert.equal(mal.status, 3);
  assert.match(mal.stderr, /MALFORMED[\s\S]*render\.opencode\.permission must be an object \(got null\)/);
  for (const r of [v, unreadable, mal]) assert.doesNotMatch(r.stderr, /TypeError|\n\s+at /, 'no stack trace');
  assert.equal(run('null').status, 3);
});

test('cac771f8 AC2 hardening: the shipped review manifest passes its own check via the CLI path (exit 0, no stderr)', async () => {
  const { spawnSync } = await import('node:child_process');
  const r = spawnSync(process.execPath, [join(here, 'check-readonly.mjs')], { encoding: 'utf8' });
  assert.equal(r.status, 0);
  assert.equal(r.stderr, '');
});

// ---- AC2 -------------------------------------------------------------------------------
test('2f81569f T11.AC2 blind template carries only the diff placeholder and the word Review', () => {
  const t = rd('templates/blind.tmpl');
  assert.deepEqual(placeholders(t), ['diff']);
  assert.equal(residue(t), 'Review');
});

test('2f81569f T11.AC2 blind-deep template adds only specification and tests, never reasoning/rationale/AC/prior state', () => {
  const t = rd('templates/blind-deep.tmpl');
  assert.deepEqual(placeholders(t).sort(), ['diff', 'specification', 'tests']);
  assert.equal(residue(t), 'Review');
  assert.doesNotMatch(t, /reason|rationale|previous|prior|notes|criteria/i);
});

test('2f81569f T11.AC2 blind templates carry no file path to read beyond the diff', () => {
  for (const f of ['templates/blind.tmpl', 'templates/blind-deep.tmpl']) {
    const t = rd(f).replace(/\{\{\w+\}\}/g, '');
    assert.doesNotMatch(t, /[\w.-]+\/[\w.-]+|\.\w{1,5}\b|~|file:/, `${f} names a path`);
  }
});

test('2f81569f T11.AC2 blind and blind-deep modes make NO tool calls; static mode may read', () => {
  const blind = prose.slice(prose.indexOf('## Blind modes'), prose.indexOf('## Output'));
  assert.match(blind, /make NO tool calls/);
  assert.match(blind, /judge only what is in the brief/);
  assert.match(blind, /blind and blind-deep/);
  assert.match(blind, /specification and tests/);
  assert.match(prose, /Static mode uses only Read, Grep, and Glob/);
  assert.ok(prose.indexOf('Static mode uses only Read') <prose.indexOf('## Blind modes'));
});

test('review 0.2.0 blind accepts a diff by absolute file path: Read only that file, never a path the diff names', () => {
  const t = rd('templates/blind-ref.tmpl');
  assert.deepEqual(placeholders(t), ['diffPath']);
  assert.equal(residue(t), 'Review');
  const blind = prose.slice(prose.indexOf('## Blind modes'), prose.indexOf('## Output'));
  assert.match(blind, /Sole exception, blind only: .*one absolute path to a diff file, Read that file/);
  assert.match(blind, /open nothing else; never Grep or Glob/);
  assert.match(blind, /Never open a path the diff names/);
  assert.match(blind, /REFUSED: diff file unreadable/);
  assert.match(prose, /one absolute path to a diff file, nothing else \| \*\*blind\*\*/);
  assert.doesNotMatch(prose.slice(prose.indexOf('| First line exactly `Review`, then one diff, then'), prose.indexOf('| Anything else')), /path/); // blind-deep stays inline-only
});

test('2f81569f T11.AC2 blind-deep refuses UNLABELED implementer rationale in specification or tests', () => {
  const blind = prose.slice(prose.indexOf('## Blind modes'), prose.indexOf('## Output'));
  assert.match(blind, /whether or not it is labeled/);
  for (const w of ['unlabeled rationale', 'commit-message rationale', 'test comments explaining']) assert.match(blind, new RegExp(w));
  assert.match(blind, /refuse on any hit/);
});

test('2f81569f T11.AC2 static mode at Deep rigor refuses implementer reasoning (roles.md SR independence)', () => {
  const roles = rd('../../skills/workspace-standards/standards/testing/roles.md');
  assert.match(roles.slice(roles.indexOf('## role: static-reviewer')), /at Deep it does not receive the implementer's reasoning/);
  const st = prose.slice(prose.indexOf('## Static mode'), prose.indexOf('## Blind modes'));
  assert.match(st, /rigor: deep/);
  assert.match(st, /REFUSED: static deep brief carries implementer reasoning/);
  assert.match(prose, /optional `rigor: deep`/);
});

test('2f81569f T11.AC2 output contract names severities, file:line form, and verdict', () => {
  for (const s of ['blocker', 'major', 'minor', 'nit']) assert.match(prose, new RegExp(s));
  assert.match(prose, /<file>:<line>/);
  assert.match(prose, /verdict: approve/);
  assert.match(prose, /REFUSED: blind brief carries/);
});

// ---- AC3 -------------------------------------------------------------------------------
const sha = (p) => createHash('sha256').update(readFileSync(join(here, p))).digest('hex');

// ---- AC4 -------------------------------------------------------------------------------
test('2f81569f T11.AC4 manifest declares claude, opencode and agent-mcp with matching versions and concrete model pin', () => {
  assert.deepEqual([...manifest.install.hosts].sort(), ['agent-mcp', 'claude', 'codex', 'opencode']); // every host the agent surfaces on (owner direction)
  assert.equal(manifest.render.opencode.mode, 'all');
  assert.match(manifest.render.opencode.model, /^[\w-]+\/[\w.-]+$/);
  assert.equal(manifest.render.claude.version, `v${manifest.version}`);
  assert.equal(JSON.parse(rd('package.json')).version, manifest.version);
  assert.equal(manifest.entrypoint, 'review.md');
  assert.doesNotMatch(prose.slice(0, 4), /^---/); // prose only: host header is generated
  assert.deepEqual(manifest.dependencies ?? [], []);
});

// ---- AC5 -------------------------------------------------------------------------------
test('2f81569f T11.AC5 declares roles-covered:<ID> capabilities that validate against workspace-standards roles.md', () => {
  const schema = JSON.parse(readFileSync(new URL('../../skills/workspace-standards/schemas/roles-covered.schema.json', import.meta.url), 'utf8'));
  const entry = new RegExp(schema.$defs.capabilityEntry.pattern);
  const caps = (manifest.capabilities ?? []).filter((c) => c.startsWith('roles-covered:'));
  assert.ok(caps.length > 0);
  for (const c of caps) assert.match(c, entry);
  const ids = caps.map((c) => c.slice('roles-covered:'.length));
  assert.equal(new Set(ids).size, ids.length);
  const roles = readFileSync(new URL('../../skills/workspace-standards/standards/testing/roles.md', import.meta.url), 'utf8');
  const sr = roles.slice(roles.indexOf('## role: static-reviewer'), roles.indexOf('## role: auditor'));
  for (const id of ids) assert.ok(sr.includes(`- ${id}:`), `${id} is a static-reviewer obligation`);
  assert.deepEqual(ids, ['SR.1', 'SR.2', 'SR.3', 'SR.4']);
  assert.equal(manifest.agent['roles-covered'], undefined); // agent schema rejects unknown keys
});

test('2f81569f T11.AC5 blind-deep receives specification and tests and refuses implementer reasoning (D22)', () => {
  assert.match(prose, /blind-deep/);
  assert.match(prose, /specification and tests/);
  assert.match(prose, /implementer's reasoning/);
});

test('2f81569f T11.AC5 every declared SR id has a checklist line in review.md, and static mode names the SR.2 red run and SR.4 planning record', () => {
  const ids = manifest.capabilities.filter((c) => c.startsWith('roles-covered:')).map((c) => c.slice('roles-covered:'.length));
  const st = prose.slice(prose.indexOf('## Static mode'), prose.indexOf('## Blind modes'));
  for (const id of ids) assert.match(st, new RegExp(`^- \\*\\*${id.replace('.', '\\.')}\\b`, 'm'), `${id} has a checklist line`);
  assert.match(st, /SR\.2 · §6\.5.*recorded red run on a failed assertion/);
  assert.match(st, /SR\.4 · G12.*planning record is present/);
});

// ---- review correction (blind-review C2) ----------------------------------------------------
test('2f81569f T11 review.md: static-tools sentence is well formed and the +start rule covers a context first line', () => {
  assert.doesNotMatch(prose, /Static mode may read:/);
  assert.match(prose, /Static mode uses only Read, Grep, and Glob; Read every cited file before judging it\./);
  assert.match(prose, /`\+start` is the number of the hunk's first body line, whether that line is context or added/);
  assert.match(prose, /removed \(`-`\) lines are never counted/);
});

test('0.3.0 blind accepts one git range plus one absolute repo path: only the allowlisted git-diff forms, exact 3-line shape, REFUSED beyond it', () => {
  const t = rd('templates/blind-range.tmpl');
  assert.deepEqual(placeholders(t).sort(), ['range', 'repoPath']);
  assert.equal(residue(t), 'Review');
  assert.match(prose, /line 2 one git range `<base>\.\.\.<head>`, line 3 one absolute repo path, nothing else \| \*\*blind\*\* \(git range\)/);
  const blind = prose.slice(prose.indexOf('## Blind modes'), prose.indexOf('## Output'));
  assert.match(blind, /Second exception, blind only: .*`git -C <path> --no-pager diff --no-ext-diff --no-textconv <range>`/);
  assert.match(blind, /`--name-only`/);
  assert.match(blind, /-- <file>/);
  assert.match(blind, /has no fourth line/);
  assert.match(blind, /first Bash call is the range form with nothing added from the brief; a fourth line .* gets `REFUSED: blind brief carries <what>` and no Bash call at all/);
  assert.match(blind, /redirect, pipe/);
  assert.match(blind, /Never open a path the diff names/);
  assert.match(blind, /REFUSED: diff file unreadable/); // v0.2.0 file-path form kept
  assert.doesNotMatch(prose, /carries a git range/); // the 0.2.0 refusal of a range is gone
  assert.doesNotMatch(prose.slice(prose.indexOf('| First line exactly `Review`, then one diff, then'), prose.indexOf('| Anything else')), /range|path/); // blind-deep stays inline-only
});
