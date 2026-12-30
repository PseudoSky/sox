#!/usr/bin/env node
/**
 * The publish step of `pnpm release:prepared`: `changeset publish`.
 *
 * Locally, npm's web approval of each publish is answered with a stored passkey (tools/npm-approval/). With CI set it
 * is plain `changeset publish` and npm authenticates with its token.
 *
 *   node tools/release-publish.mjs             publish what is unpublished
 *   node tools/release-publish.mjs --check     prove approval can work, before anything is built
 *   node tools/release-publish.mjs --dry-run   --check, then list what would publish
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertPasskeyStore, PreflightError, resolveCli } from './npm-approval/cli.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const CHANGESET = join(HERE, '..', 'node_modules', '.bin', 'changeset');
const PRELOAD = join(HERE, 'npm-approval', 'preload.cjs');
const env = { ...process.env };
const inCi = Boolean(env.CI) && env.CI !== 'false';

function run(command, args) {
  return spawnSync(command, args, { encoding: 'utf8', env, timeout: 60_000 });
}

function preflight() {
  assertPasskeyStore();
  const cli = resolveCli(env);
  // The passkey approves a publish; it does not log in.
  const who = run('npm', ['whoami']);
  if (who.status !== 0)
    throw new PreflightError('npm has no session.', 'run `npm login`, then run the release again.');
  console.log(`release: approvals by ${cli.version} of @adhd/stealth-search; npm user ${who.stdout.trim()}`);
  return cli;
}

/** What `changeset publish` would send: public workspace packages whose version the registry lacks. */
function unpublished() {
  const listed = run('pnpm', ['ls', '-r', '--depth', '-1', '--json']);
  if (listed.status !== 0) throw new Error(`pnpm ls failed: ${listed.stderr}`);
  return JSON.parse(listed.stdout)
    .map((p) => JSON.parse(readFileSync(join(p.path, 'package.json'), 'utf8')))
    .filter((m) => m.name && m.version && !m.private)
    .filter((m) => {
      const view = run('npm', ['view', m.name, 'versions', '--json']);
      if (view.status === 0) return ![JSON.parse(view.stdout || '[]')].flat().includes(m.version);
      if (/E404/.test(`${view.stdout}${view.stderr}`)) return true;
      throw new Error(`npm view ${m.name} failed: ${view.stderr}`);
    })
    .map((m) => `${m.name}@${m.version}`);
}

function publish(extraEnv, stdio) {
  return new Promise((resolve) => {
    const child = spawn(CHANGESET, ['publish'], { env: { ...env, ...extraEnv }, stdio });
    child.on('error', (e) => {
      console.error(`release: could not start changeset: ${e.message}`);
      resolve(1);
    });
    child.on('close', (code) => resolve(code ?? 1));
  });
}

/** The release log's record of what the passkey approved. */
function report(file) {
  const approvals = existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean) : [];
  console.log(`release: publishes approved by passkey: ${approvals.length}`);
  for (const line of new Set(approvals)) console.log(`release:   ${line}`);
}

async function main(args) {
  // Arguments are not echoed: one could be a one-time code.
  if (args.length > 1 || (args[0] && !['--check', '--dry-run'].includes(args[0]))) {
    console.error('release: the only options are --check and --dry-run. Publishes are approved by passkey.');
    return 2;
  }
  const [mode] = args;
  if (mode === '--dry-run') {
    if (!inCi) preflight();
    const pending = unpublished();
    console.log(pending.length ? `would publish:\n  ${pending.join('\n  ')}` : 'would publish: nothing');
    return 0;
  }
  if (mode === '--check') {
    if (!inCi) preflight();
    return 0;
  }
  if (inCi) return publish({}, 'inherit');

  const cli = preflight();
  if (!existsSync(CHANGESET)) throw new PreflightError('changesets is not installed.', 'run `pnpm install`.');
  delete env.npm_config_otp;
  delete env.NPM_CONFIG_OTP;
  const runDir = mkdtempSync(join(tmpdir(), 'sox-release-'));
  try {
    // With no terminal on stdin, changesets neither prompts nor publishes one at a time.
    return await publish(
      {
        NODE_OPTIONS: `${env.NODE_OPTIONS ?? ''} --require "${PRELOAD}"`.trim(),
        SOX_APPROVAL_NODE_OPTIONS: env.NODE_OPTIONS ?? '',
        SOX_APPROVAL_CLI: cli.path,
        SOX_APPROVAL_RUN_DIR: runDir,
      },
      ['ignore', 'inherit', 'inherit'],
    );
  } finally {
    report(join(runDir, 'approvals'));
    rmSync(runDir, { recursive: true, force: true });
  }
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  console.error(`release: ${error.message}`);
  process.exitCode = 1;
}
