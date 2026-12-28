#!/usr/bin/env node
/**
 * tools/run-guards.mjs — BL-466: wires the `tools/test-bl*.mjs` regression guards
 * (tools/guards-manifest.mjs) to a real trigger (pre-commit hook, nx targets, CI).
 *
 * See SPEC-BL-466.md for the full design and rulings. Summary of the contract:
 *
 *   --tier1                 run Tier 1 (hermetic) guards. Default mode is FILTERED: only guards
 *                            whose `watch` globs (or own script path) intersect the changed-file
 *                            set are run; everything else is reported NOT_APPLICABLE (non-blocking).
 *   --tier2                 run Tier 2 (dist-dependent) guards.
 *   --all                    disable Tier 1 filtering — run every Tier 1 guard unconditionally.
 *   --isolate-worktree       (Tier 2 only) build deps + run isolable guards inside a disposable
 *                            `.worktrees/guards-tier2-<pid>-<iso8601>` worktree, torn down on exit.
 *                            bl231 (isolable:false) is ALWAYS run in place regardless of this flag.
 *   --keep                   (with --isolate-worktree) do not remove the worktree on exit.
 *   --allow-skip             a runner-level SKIP does not fail the exit code (mirrors bl266/bl469).
 *   --base <ref> --head <ref>
 *                            compute the changed-file set from `git diff --name-only <base> <head>`
 *                            instead of `git diff --cached --name-only` (CI context).
 *   --manifest <path>        override the guards manifest module (testing only — BL-466-g fixture).
 *   --cwd <dir>              run git/guard invocations rooted at <dir> instead of process.cwd()
 *                            (testing only).
 *   --build-runner <script>  (testing only, c2e1c0c3) replace `npx nx build <dep>` with
 *                            `node <script> <dep> <cwd>`; exit 0 = built. Lets unit tests prove the
 *                            build prerequisite without spawning a real nx build.
 *   --tree-state-runner <script>  (testing only) replace tools/check-suite-tree-state.mjs for the
 *                            pre-build tree-state notice (stderr, one line, never fails the run).
 *
 * `needsBuild` (guards-manifest.mjs) is honoured by BOTH tiers (c2e1c0c3): a Tier 1 guard that is in
 * scope builds its dependencies once before running, and a failed build is a FAIL (fail-closed — the
 * hook must never read "dist missing" as a pass or as not-applicable).
 * Commit-time cost: a staged extensions/skills|agents|bundles file now triggers
 * `nx build host-registry` from the pre-commit hook (skill-headers guard). A cached build is cheap;
 * a cold one is slower. The build runs once per invocation however many guards share the dependency.
 *
 * Tri-state + NOT_APPLICABLE contract (BL-466-d, BL-466-g, extends BL-469):
 *   PASS            guard process ran, exit 0.
 *   FAIL            guard process ran, exit non-zero.
 *   SKIP            the runner chose not to execute the guard's process at all, even though it was
 *                   in scope (e.g. a Tier 2 `needsBuild` dependency failed to build first). Blocks
 *                   the exit code unless --allow-skip.
 *   N/A             the guard was filtered OUT of scope entirely (Tier 1, unfiltered-diff, --all
 *                   not passed, no watched file changed). Never blocks the exit code.
 *
 * Exit code: non-zero if any FAIL. Non-zero if any SKIP unless --allow-skip. Zero otherwise.
 */

import { spawnSync, execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { withVerifiedGitIndex } from './lib/git-index-scope.mjs';

const TOOLS_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_ROOT = path.resolve(TOOLS_DIR, '..');

// --------------------------------------------------------------------------------------------
// Arg parsing
// --------------------------------------------------------------------------------------------
function parseArgs(argv) {
  const args = {
    tier1: argv.includes('--tier1'),
    tier2: argv.includes('--tier2'),
    all: argv.includes('--all'),
    isolateWorktree: argv.includes('--isolate-worktree'),
    keep: argv.includes('--keep'),
    allowSkip: argv.includes('--allow-skip'),
  };
  const flagVal = (name) => {
    const i = argv.indexOf(name);
    return i !== -1 && argv[i + 1] ? argv[i + 1] : undefined;
  };
  args.base = flagVal('--base');
  args.head = flagVal('--head');
  args.manifest = flagVal('--manifest');
  args.cwd = flagVal('--cwd');
  args.buildRunner = flagVal('--build-runner');
  args.treeStateRunner = flagVal('--tree-state-runner');
  return args;
}

// BL-479 — strip inherited GIT_DIR/GIT_INDEX_FILE/GIT_WORK_TREE/GIT_COMMON_DIR so every git call
// below resolves purely via -C/cwd as intended, never via an ambient env var left set by whatever
// invoked this process (the exact mechanism that let a scratch-fixture guard corrupt the real
// checkout's index — see BL-479).
const SAFE_GIT_ENV = { ...process.env };
delete SAFE_GIT_ENV.GIT_DIR;
delete SAFE_GIT_ENV.GIT_INDEX_FILE;
delete SAFE_GIT_ENV.GIT_WORK_TREE;
delete SAFE_GIT_ENV.GIT_COMMON_DIR;

const args = parseArgs(process.argv.slice(2));
const REPO_ROOT = args.cwd ? path.resolve(args.cwd) : DEFAULT_REPO_ROOT;

if (!args.tier1 && !args.tier2) {
  console.error('usage: node tools/run-guards.mjs (--tier1 | --tier2) [--all] [--isolate-worktree] [--keep] [--allow-skip] [--base <ref> --head <ref>] [--manifest <path>] [--cwd <dir>]');
  process.exit(2);
}

// --------------------------------------------------------------------------------------------
// Manifest loading
// --------------------------------------------------------------------------------------------
async function loadManifest() {
  const manifestPath = args.manifest
    ? path.resolve(args.manifest)
    : path.join(TOOLS_DIR, 'guards-manifest.mjs');
  const mod = await import(pathToFileURL(manifestPath).href);
  return mod.GUARDS;
}

function resolveScript(guard, root = REPO_ROOT) {
  // BL-466 bug fix: a Tier 2 guard run inside an isolated worktree must be invoked from THAT
  // worktree's own copy of the script — the script's internal root-resolution (e.g.
  // `path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')` in bl214/bl313) is
  // derived from the script FILE's own location, not from `cwd`. Resolving against REPO_ROOT
  // unconditionally (the invoking checkout) made a Tier 2 guard run in an isolated worktree look
  // for prebuilt dist/ in the wrong checkout — the one that was never built — and fail for a
  // reason that had nothing to do with the guard's own assertions.
  return path.isAbsolute(guard.script) ? guard.script : path.join(root, 'tools', guard.script);
}

// --------------------------------------------------------------------------------------------
// Changed-file set (for Tier 1 filtering)
// --------------------------------------------------------------------------------------------

// f1dc4926 — a pathspec commit (`git commit -- path`, the mandated form) hands the pre-commit
// hook process a PRIVATE next-index via GIT_INDEX_FILE (F10 in fc2735f0's spec): the SHARED
// `.git/index` can hold another agent's staged paths, and miss the paths actually being
// committed. `SAFE_GIT_ENV` above strips GIT_INDEX_FILE unconditionally for the BL-479 reason
// documented there (an ambient env var must never let a scratch/fixture guard's git calls
// resolve against the invoking checkout). Those two needs conflict; tools/lib/git-index-scope.mjs
// (shared with tools/precommit-lint.mjs) resolves them by only re-admitting GIT_INDEX_FILE when
// it can be PROVEN to belong to REPO_ROOT's own git dir — never blindly.
function gitEnvForChangedFiles(root) {
  return withVerifiedGitIndex({
    root,
    env: SAFE_GIT_ENV,
    indexFile: process.env.GIT_INDEX_FILE,
    label: 'run-guards',
  });
}

// fbdfe55e — a git failure while computing the changed-file set used to be an untraced
// `catch { return []; }`, which fails OPEN: an empty set makes every Tier 1 guard read N/A and
// the hook exits 0 as if nothing needed checking. Trace the error (CLAUDE.md forbids empty
// catches) and fail CLOSED — a hard non-zero exit, never a silent "nothing changed".
function getChangedFiles() {
  try {
    if (args.base && args.head) {
      const out = execFileSync('git', ['-C', REPO_ROOT, 'diff', '--name-only', args.base, args.head], {
        encoding: 'utf8',
        env: SAFE_GIT_ENV,
      });
      return out.split('\n').filter(Boolean);
    }
    const out = execFileSync('git', ['-C', REPO_ROOT, 'diff', '--cached', '--name-only'], {
      encoding: 'utf8',
      env: gitEnvForChangedFiles(REPO_ROOT),
    });
    return out.split('\n').filter(Boolean);
  } catch (err) {
    console.error(
      `run-guards: FATAL — could not compute the changed-file set for Tier 1 filtering (${err.message}). ` +
        'Failing closed: refusing to silently treat this as "nothing changed".',
    );
    if (err.stderr) console.error(String(err.stderr));
    process.exit(1); // never returns — terminates the process; no caller of getChangedFiles() sees a value here.
  }
}

function guardWatchSet(guard) {
  const watch = [...(guard.watch || [])];
  // A guard editing its own script always runs — but only meaningfully for repo-relative
  // scripts; fixture manifests (BL-466-g) use absolute paths and opt out of this by construction.
  if (!path.isAbsolute(guard.script)) {
    watch.push(path.posix.join('tools', guard.script));
  }
  return watch;
}

function matchesDiff(guard, changedFiles) {
  const watch = guardWatchSet(guard);
  return changedFiles.some((f) => watch.some((w) => f === w || f.startsWith(w.replace(/\/$/, '') + '/')));
}

// --------------------------------------------------------------------------------------------
// Guard execution
// --------------------------------------------------------------------------------------------
function runGuardProcess(guard, { cwd, extraArgs = [] } = {}) {
  const script = resolveScript(guard, cwd || REPO_ROOT);
  const t0 = Date.now();
  const res = spawnSync(process.execPath, [script, ...extraArgs], {
    cwd: cwd || REPO_ROOT,
    encoding: 'utf8',
  });
  const ms = Date.now() - t0;
  const status = res.status === 0 ? 'PASS' : 'FAIL';
  if (status === 'FAIL') {
    // Without this a CI failure names the guard and nothing else.
    console.error(`--- ${guard.id} output (tail) ---\n${`${res.stdout || ''}\n${res.stderr || ''}`.slice(-6000)}`);
  }
  return { status, ms, stdout: res.stdout || '', stderr: res.stderr || '', exit: res.status };
}

const results = []; // { id, status, ms, detail }

function record(id, status, detail, ms = 0) {
  results.push({ id, status, detail, ms });
  const msStr = ms ? ` (${ms}ms)` : '';
  console.log(`[${status}] ${id} — ${detail}${msStr}`);
}

// --------------------------------------------------------------------------------------------
// Build prerequisites (shared by Tier 1 and Tier 2)
// --------------------------------------------------------------------------------------------
/**
 * Pre-build evidence (c2e1c0c3 review M2, BL-235/BL-456): `nx build` mutates dist/ and compiles
 * whatever dirty source is on disk, so the commit log must record the dependency set's tree state
 * BEFORE the build runs. One summary line to stderr; informational, never fails the run.
 * `--tree-state-runner <script>` (testing only) replaces tools/check-suite-tree-state.mjs.
 */
function reportTreeState(depName, cwd) {
  const script = args.treeStateRunner
    ? path.resolve(args.treeStateRunner)
    : path.join(TOOLS_DIR, 'check-suite-tree-state.mjs');
  const res = spawnSync(process.execPath, [script, '--project', depName], { cwd, encoding: 'utf8' });
  const line = (res.stdout || '').split('\n').find((l) => l.trim() !== '');
  const summary = line
    ? line.trim()
    : `unavailable (exit ${res.status}): ${(res.stderr || '').split('\n').find((l) => l.trim() !== '') || 'no output'}`;
  console.error(`[NOTICE] pre-build tree-state ${depName}: ${summary}`);
}

function nxBuild(depName, cwd) {
  reportTreeState(depName, cwd);
  const t0 = Date.now();
  const res = args.buildRunner
    ? spawnSync(process.execPath, [path.resolve(args.buildRunner), depName, cwd], { cwd, encoding: 'utf8' })
    : spawnSync('npx', ['nx', 'build', depName], { cwd, encoding: 'utf8' });
  const ms = Date.now() - t0;
  return { ok: res.status === 0, ms, stderr: res.stderr || '', stdout: res.stdout || '' };
}

// Build each unique dep exactly once, per the cwd it will actually be consumed from.
const builtDeps = new Map(); // `${cwd}::${dep}` -> boolean (build ok)
function ensureBuilt(dep, cwd) {
  const key = `${cwd}::${dep}`;
  if (builtDeps.has(key)) return builtDeps.get(key);
  console.log(`[INFO] nx build ${dep} (cwd=${cwd})`);
  const { ok, ms, stderr } = nxBuild(dep, cwd);
  if (!ok) {
    console.error(`[FAIL] build ${dep} — ${stderr.split('\n').slice(-5).join(' | ')}`);
  } else {
    console.log(`[INFO] build ${dep} ok (${ms}ms)`);
  }
  builtDeps.set(key, ok);
  return ok;
}

// --------------------------------------------------------------------------------------------
// Tier 1
// --------------------------------------------------------------------------------------------
async function runTier1(GUARDS) {
  const tier1 = GUARDS.filter((g) => g.tier === 1);
  const changedFiles = args.all ? null : getChangedFiles();

  for (const guard of tier1) {
    if (!args.all) {
      if (!matchesDiff(guard, changedFiles)) {
        record(guard.id, 'N/A', 'not in scope — no watched file changed', 0);
        continue;
      }
    }
    // c2e1c0c3: an in-scope Tier 1 guard with `needsBuild` builds first. The guard itself stays
    // fail-closed on a missing dist; a failed build here is a FAIL, never a skip or a pass.
    let buildOk = true;
    for (const dep of guard.needsBuild || []) {
      if (!ensureBuilt(dep, REPO_ROOT)) buildOk = false;
    }
    if (!buildOk) {
      record(guard.id, 'FAIL', 'a needsBuild dependency failed to build (fail-closed)', 0);
      continue;
    }
    const { status, ms, exit } = runGuardProcess(guard);
    record(guard.id, status, status === 'PASS' ? 'ran, exit 0' : `ran, exit ${exit}`, ms);
  }
}

// --------------------------------------------------------------------------------------------
// Tier 2
// --------------------------------------------------------------------------------------------
function iso8601() {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

/** Derive bl266's driver args for real from memory-server's own build command (Decision 6). */
function buildBl266Args(cwd) {
  const memberRoot = path.join(
    cwd,
    'extensions/bundles/sox-memory-bundle/members/memory-server',
  );
  const projectJsonPath = path.join(memberRoot, 'project.json');
  const projectJson = JSON.parse(fs.readFileSync(projectJsonPath, 'utf8'));
  const buildCmd = projectJson.targets.build.options.commands[0];
  const externalsMatch = [...buildCmd.matchAll(/--external\s+(\S+)/g)].map((m) => m[1]);
  const outdir = path.join(memberRoot, 'dist');
  return [
    '--outdir', outdir,
    '--externals', externalsMatch.join(','),
    '--build-cmd', buildCmd,
    '--typecheck-cmd', 'npx nx run memory-server:typecheck',
    '--source', path.join(memberRoot, 'src/index.ts'),
    '--rebuild-cmd', buildCmd,
  ];
}

async function runTier2(GUARDS) {
  const tier2 = GUARDS.filter((g) => g.tier === 2);
  const isolable = tier2.filter((g) => g.isolable !== false);
  const nonIsolable = tier2.filter((g) => g.isolable === false);

  let worktreeDir = null;
  const runCwdFor = (guard) => (guard.isolable === false ? REPO_ROOT : (worktreeDir || REPO_ROOT));

  if (args.isolateWorktree) {
    const branch = `guards-tier2-${process.pid}-${iso8601()}`;
    worktreeDir = path.join(REPO_ROOT, '.worktrees', branch);
    fs.mkdirSync(path.join(REPO_ROOT, '.worktrees'), { recursive: true });
    console.log(`[INFO] creating isolated worktree ${worktreeDir}`);
    const addRes = spawnSync('git', ['worktree', 'add', worktreeDir, '-b', branch, 'HEAD'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      env: SAFE_GIT_ENV,
    });
    if (addRes.status !== 0) {
      console.error(`[FAIL] worktree setup — ${addRes.stderr}`);
      for (const g of tier2) record(g.id, 'SKIP', 'worktree setup failed', 0);
      finishAndExit();
      return;
    }
    console.log('[INFO] pnpm install in isolated worktree');
    const installRes = spawnSync('pnpm', ['install'], { cwd: worktreeDir, encoding: 'utf8' });
    if (installRes.status !== 0) {
      console.error(`[FAIL] pnpm install in worktree — ${installRes.stderr}`);
      for (const g of tier2) record(g.id, 'SKIP', 'worktree pnpm install failed', 0);
      teardownWorktree(worktreeDir);
      finishAndExit();
      return;
    }
  }

  for (const guard of tier2) {
    const cwd = runCwdFor(guard);
    let buildOk = true;
    for (const dep of guard.needsBuild || []) {
      // bl231 never builds — read-only (Decision 4).
      if (guard.id === 'bl231') continue;
      const ok = ensureBuilt(dep, cwd);
      if (!ok) buildOk = false;
    }
    if (!buildOk) {
      record(guard.id, 'SKIP', 'a needsBuild dependency failed to build', 0);
      continue;
    }
    const extraArgs = guard.driverArgs && guard.id === 'bl266' ? buildBl266Args(cwd) : [];
    const { status, ms, exit } = runGuardProcess(guard, { cwd, extraArgs });
    const isolationNote = guard.id === 'bl231'
      ? 'RAN (shared-checkout, read-only)'
      : guard.isolable === false
        ? 'RAN (shared-checkout, read-only)'
        : args.isolateWorktree
          ? 'RAN (isolated)'
          : 'RAN (in-place)';
    record(
      guard.id,
      status,
      `${isolationNote} — ${status === 'PASS' ? 'exit 0' : `exit ${exit}`}`,
      ms,
    );
  }

  if (worktreeDir && !args.keep) {
    teardownWorktree(worktreeDir);
  } else if (worktreeDir) {
    console.log(`[INFO] --keep passed, leaving worktree at ${worktreeDir}`);
  }
}

function teardownWorktree(worktreeDir) {
  console.log(`[INFO] removing isolated worktree ${worktreeDir}`);
  const res = spawnSync('git', ['worktree', 'remove', '--force', worktreeDir], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    env: SAFE_GIT_ENV,
  });
  if (res.status !== 0) {
    console.error(`[WARN] failed to remove worktree ${worktreeDir}: ${res.stderr}`);
  }
}

// --------------------------------------------------------------------------------------------
// Summary + exit
// --------------------------------------------------------------------------------------------
function finishAndExit() {
  const total = results.length;
  const passed = results.filter((r) => r.status === 'PASS').length;
  const failed = results.filter((r) => r.status === 'FAIL').length;
  const skipped = results.filter((r) => r.status === 'SKIP').length;
  const na = results.filter((r) => r.status === 'N/A').length;
  const ran = passed + failed;

  console.log('');
  console.log(
    `${ran}/${total} guards ran, ${passed} passed, ${failed} failed, ${skipped} skipped, ${na} not-applicable`,
  );

  const shouldFail = failed > 0 || (skipped > 0 && !args.allowSkip);
  process.exit(shouldFail ? 1 : 0);
}

// --------------------------------------------------------------------------------------------
// Main
// --------------------------------------------------------------------------------------------
const GUARDS = await loadManifest();

if (args.tier1) {
  await runTier1(GUARDS);
}
if (args.tier2) {
  await runTier2(GUARDS);
}

finishAndExit();
