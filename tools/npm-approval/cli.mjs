/**
 * The approval CLI: the PUBLISHED @adhd/stealth-search, installed from the registry into a cache of its own (never a
 * workspace dependency, never a local checkout). It reuses the passkey store, Chrome profile and CDP port that CLI
 * uses by default.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const CLI_PACKAGE = '@adhd/stealth-search';
/** The first release with `auth`. `--help` is probed as well, so a release without it or its flags is refused. */
export const MIN_VERSION = '0.1.1';
const RANGE = `${CLI_PACKAGE}@>=${MIN_VERSION} <1.0.0`;
const REQUIRED_FLAGS = ['--url', '--click', '--timeout-ms'];

export class PreflightError extends Error {
  constructor(problem, nextStep) {
    super(`${problem}\nNext step: ${nextStep}`);
  }
}

const cacheDir = (env) => join(env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'sox-release', 'stealth-search');

function newEnough(version) {
  const parts = /^(\d+)\.(\d+)\.(\d+)$/.exec(version ?? '');
  if (!parts) return false;
  const min = MIN_VERSION.split('.').map(Number);
  for (let i = 0; i < 3; i++) if (Number(parts[i + 1]) !== min[i]) return Number(parts[i + 1]) > min[i];
  return true;
}

function installed(dir) {
  const root = join(dir, 'node_modules', CLI_PACKAGE);
  const manifest = join(root, 'package.json');
  if (!existsSync(manifest)) return null;
  const { version, bin } = JSON.parse(readFileSync(manifest, 'utf8'));
  const entry = bin?.['stealth-search'];
  return entry ? { version, path: join(root, entry) } : null;
}

/** @returns {{path: string, version: string}} the CLI to answer approvals with; throws PreflightError. */
export function resolveCli(env = process.env) {
  const dir = cacheDir(env);
  let cli = installed(dir);
  if (!cli || !newEnough(cli.version)) {
    mkdirSync(dir, { recursive: true });
    const add = spawnSync('pnpm', ['add', '--dir', dir, '--ignore-workspace', RANGE], {
      cwd: dir,
      encoding: 'utf8',
      env: { ...env, COREPACK_ENABLE_STRICT: '0' },
      timeout: 180_000,
    });
    cli = installed(dir);
    if (add.status !== 0 || !cli || !newEnough(cli.version))
      throw new PreflightError(
        `Could not install ${RANGE} from the npm registry.\n${`${add.stdout}${add.stderr}`.trim().slice(-600)}`,
        `publish ${CLI_PACKAGE} ${MIN_VERSION} or later (it is released from the adhd repo), then run the release again.`,
      );
  }
  const help = spawnSync(process.execPath, [cli.path, 'auth', '--help'], { encoding: 'utf8', env, timeout: 30_000 });
  const missing = REQUIRED_FLAGS.filter((flag) => !help.stdout?.includes(flag));
  if (help.status !== 0 || missing.length)
    throw new PreflightError(
      `${CLI_PACKAGE}@${cli.version} has no usable \`auth\` command (missing: ${missing.join(', ') || 'auth'}).`,
      `publish a ${CLI_PACKAGE} release that has \`auth\`, delete ${dir}, then run the release again.`,
    );
  return cli;
}

/** Only checks the store is there; it is never opened. */
export function assertPasskeyStore() {
  const store = join(homedir(), '.adhd', 'stealth-browser', 'webauthn', 'passkeys.enc');
  if (!existsSync(store))
    throw new PreflightError(
      `No captured passkey: ${store} does not exist.`,
      'do the one-time npm passkey capture (PUBLISHING.md, "Passkey approval"), then run the release again.',
    );
}
