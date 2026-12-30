/**
 * The approval CLI: the PUBLISHED @adhd/stealth-search, installed from the registry into a cache of its own (never a
 * workspace dependency, never a local checkout). It reuses the passkey store, Chrome profile and CDP port that CLI
 * uses by default.
 *
 * It signs with the maintainer's passkey, so nothing about it floats: cli-lock/ pins the CLI and every dependency
 * under it, with integrity hashes, and the install is frozen to that lockfile.
 */
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const CLI_PACKAGE = '@adhd/stealth-search';
const LOCK_DIR = fileURLToPath(new URL('./cli-lock/', import.meta.url));
const LOCK_FILES = ['package.json', 'pnpm-lock.yaml'];
/** The one version the release runs; cli-lock/package.json is where it is changed. */
export const CLI_VERSION = JSON.parse(readFileSync(join(LOCK_DIR, 'package.json'), 'utf8')).dependencies[CLI_PACKAGE];
const REQUIRED_FLAGS = ['--url', '--click', '--check', '--check-label', '--timeout-ms'];

export class PreflightError extends Error {
  constructor(problem, nextStep) {
    super(`${problem}\nNext step: ${nextStep}`);
  }
}

const cacheDir = (env) => join(env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'sox-release', 'stealth-search');

function installed(dir) {
  const root = join(dir, 'node_modules', CLI_PACKAGE);
  const manifest = join(root, 'package.json');
  if (!existsSync(manifest)) return null;
  const { version, bin } = JSON.parse(readFileSync(manifest, 'utf8'));
  const entry = bin?.['stealth-search'];
  return entry ? { version, path: join(root, entry) } : null;
}

/** True when `dir` was installed from exactly the lock this checkout carries. */
function fromThisLock(dir) {
  return LOCK_FILES.every(
    (file) => existsSync(join(dir, file)) && readFileSync(join(dir, file)).equals(readFileSync(join(LOCK_DIR, file))),
  );
}

/** @returns {{path: string, version: string}} the CLI to answer approvals with; throws PreflightError. */
export function resolveCli(env = process.env) {
  if (!/^\d+\.\d+\.\d+$/.test(CLI_VERSION ?? ''))
    throw new PreflightError(
      `cli-lock/package.json asks for ${CLI_PACKAGE}@${CLI_VERSION}, which is not one exact version.`,
      'pin an exact version and regenerate cli-lock/pnpm-lock.yaml (PUBLISHING.md, "Passkey approval").',
    );
  const dir = cacheDir(env);
  let cli = installed(dir);
  if (cli?.version !== CLI_VERSION || !fromThisLock(dir)) {
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    for (const file of LOCK_FILES) copyFileSync(join(LOCK_DIR, file), join(dir, file));
    const add = spawnSync('pnpm', ['install', '--frozen-lockfile', '--ignore-workspace', '--dir', dir], {
      cwd: dir,
      encoding: 'utf8',
      env: { ...env, COREPACK_ENABLE_STRICT: '0' },
      timeout: 180_000,
    });
    cli = installed(dir);
    if (add.status !== 0 || cli?.version !== CLI_VERSION) {
      // A partial install must not be taken for a good one next time.
      rmSync(dir, { recursive: true, force: true });
      throw new PreflightError(
        `Could not install the locked ${CLI_PACKAGE}@${CLI_VERSION} from the npm registry.\n${`${add.stdout}${add.stderr}`.trim().slice(-600)}`,
        'check that the registry is reachable and serves the locked bytes, then run the release again.',
      );
    }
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
