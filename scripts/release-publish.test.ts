/**
 * Local release publishes are approved by the published stealth-search CLI (tools/release-publish.mjs).
 *
 * Runs the REAL chain — launcher -> changesets -> pnpm -> npm — against a stub registry on 127.0.0.1 that answers
 * every publish with npm's web-approval challenge, with a stub stealth-search package standing in for the CLI. Nothing
 * here reaches npmjs.com, a browser or a passkey store: HOME, the npm config and the cache are all temporary.
 */
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type Server } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

const ROOT = resolve(__dirname, '..');
const CLI_NAME = '@adhd/stealth-search';
const ROOT_TIMEOUT = 90_000;

/** The stand-in CLI. STUB_MODE picks what `auth` does; every call is appended to STUB_LOG. */
const STUB_CLI = `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args.includes('--help')) {
  const flags = process.env.STUB_HELP ?? '--url <string> (required)\\n  --click <string>\\n  --check <string>\\n  --check-label <string>\\n  --timeout-ms <number>';
  console.log('stealth-search auth\\n\\nOperation flags:\\n  ' + flags);
  process.exit(0);
}
const mode = process.env.STUB_MODE || 'signed';
const url = args[1];
fs.appendFileSync(process.env.STUB_LOG, JSON.stringify({ args, pid: process.pid, preload: (process.env.NODE_OPTIONS || '').includes('preload.cjs') }) + '\\n');
const page = { title: 'Fixture sign-in', text: 'Sign in to continue', controls: [{ text: 'Use security key', selector: '#use-key' }] };
const done = (outcome, extra) => console.log(JSON.stringify({ outcome, finalUrl: url, page, ...extra }));
(async () => {
  if (mode === 'needs_action') return done('needs_action', { hint: 'A password field is showing: the profile is signed out.' });
  if (mode === 'hang') return void setInterval(() => {}, 1000);
  if (mode === 'crash') { console.error('WEBAUTHN_URL_REFUSED: refused ' + url); process.exit(80); }
  if (mode === 'signed_noop') return done('signed');
  if (mode === 'busy_once' && !fs.existsSync(process.env.STUB_LOG + '.busy')) {
    fs.writeFileSync(process.env.STUB_LOG + '.busy', '1');
    console.error('WEBAUTHN_BUSY: another authentication holds the lock');
    process.exit(81);
  }
  await fetch(url, { method: 'POST' });
  done('signed', process.env.STUB_CHECKBOX ? { checkbox: process.env.STUB_CHECKBOX } : {});
})();
`;

interface Tarball {
  version: string;
  bytes: Buffer;
}

/** A registry that challenges every publish for web approval. */
class StubRegistry {
  url = '';
  published: string[] = [];
  existing = new Set<string>();
  cliTarballs: Tarball[] = [];
  classicOtp = false;
  /** Publishes challenged but not yet accepted, and the most there ever were at once. */
  maxInFlight = 0;
  private inFlight = 0;
  private approved = new Set<string>();
  private seq = 0;
  private server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => this.handle(req.method ?? 'GET', req.url ?? '/', req.headers, res));
  });

  async start(): Promise<void> {
    await new Promise<void>((ok) => this.server.listen(0, '127.0.0.1', ok));
    const address = this.server.address();
    if (!address || typeof address === 'string') throw new Error('no port');
    this.url = `http://127.0.0.1:${address.port}`;
  }

  stop(): void {
    this.server.closeAllConnections();
    this.server.close();
  }

  reset(): void {
    this.published = [];
    this.existing.clear();
    this.classicOtp = false;
    this.maxInFlight = 0;
    this.inFlight = 0;
    this.approved.clear();
  }

  private handle(
    method: string,
    url: string,
    headers: Record<string, unknown>,
    res: import('node:http').ServerResponse,
  ): void {
    const path = decodeURIComponent(url.split('?')[0] ?? '/');
    const send = (status: number, body: unknown, extra: Record<string, string> = {}) => {
      res.writeHead(status, { 'content-type': 'application/json', ...extra });
      res.end(JSON.stringify(body));
    };
    if (path === '/-/whoami') return send(200, { username: 'fixture' });
    if (path.startsWith('/auth/')) {
      this.approved.add(path.slice('/auth/'.length));
      return send(200, {});
    }
    if (path.startsWith('/done/')) {
      const id = path.slice('/done/'.length);
      return this.approved.has(id)
        ? send(200, { token: `otp-${id}` })
        : send(202, {}, { 'retry-after': '1' });
    }
    // The registry's own layout: a frozen install derives the URL from name and version.
    if (path.startsWith(`/${CLI_NAME}/-/`)) {
      const found = this.cliTarballs.find((t) => path.endsWith(`${t.version}.tgz`));
      if (!found) return send(404, {});
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      return void res.end(found.bytes);
    }
    const name = path.slice(1);
    if (method === 'GET' && name === CLI_NAME && this.cliTarballs.length) {
      const versions = Object.fromEntries(
        this.cliTarballs.map((t) => [
          t.version,
          {
            name: CLI_NAME,
            version: t.version,
            bin: { 'stealth-search': 'bin/cli.js' },
            dist: {
              tarball: `${this.url}/${CLI_NAME}/-/stealth-search-${t.version}.tgz`,
              integrity: `sha512-${createHash('sha512').update(t.bytes).digest('base64')}`,
            },
          },
        ]),
      );
      const latest = this.cliTarballs[this.cliTarballs.length - 1]?.version;
      return send(200, { name: CLI_NAME, 'dist-tags': { latest }, versions });
    }
    if (method === 'GET') return send(404, { error: 'Not found' });
    if (method === 'PUT') {
      if (this.existing.has(name))
        return send(403, {
          error: 'You cannot publish over the previously published versions: 1.0.0.',
        });
      if (this.classicOtp)
        return send(401, { error: 'You must provide a one-time pass.' }, { 'www-authenticate': 'OTP' });
      const otp = String(headers['npm-otp'] ?? '');
      if (otp.startsWith('otp-') && this.approved.has(otp.slice(4))) {
        this.published.push(name);
        this.inFlight -= 1;
        return send(201, { ok: true });
      }
      const id = String(++this.seq);
      this.inFlight += 1;
      this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
      return send(
        401,
        { authUrl: `${this.url}/auth/${id}`, doneUrl: `${this.url}/done/${id}` },
        { 'www-authenticate': 'OTP' },
      );
    }
    return send(404, {});
  }
}

const registry = new StubRegistry();
let scratch: string;
let dirs: { home: string; cache: string; work: string; log: string; npmrc: string; repo: string };

function write(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

function writeCliPackage(dir: string, version: string): void {
  write(
    join(dir, 'package.json'),
    JSON.stringify({ name: CLI_NAME, version, bin: { 'stealth-search': 'bin/cli.js' } }),
  );
  write(join(dir, 'bin/cli.js'), STUB_CLI);
  chmodSync(join(dir, 'bin/cli.js'), 0o755);
}

function tarball(version: string): Tarball {
  const dir = mkdtempSync(join(scratch, 'tar-'));
  writeCliPackage(join(dir, 'package'), version);
  execFileSync('tar', ['-czf', 'cli.tgz', 'package'], { cwd: dir });
  return { version, bytes: readFileSync(join(dir, 'cli.tgz')) };
}

const launcher = () => join(dirs.repo, 'tools/release-publish.mjs');
const lockDir = () => join(dirs.repo, 'tools/npm-approval/cli-lock');

/** A copy of the launcher whose CLI lock names the stub registry's bytes for `locked`. */
function checkout(locked: Tarball): void {
  mkdirSync(join(dirs.repo, 'tools'), { recursive: true });
  cpSync(join(ROOT, 'tools/release-publish.mjs'), launcher());
  cpSync(join(ROOT, 'tools/npm-approval'), join(dirs.repo, 'tools/npm-approval'), { recursive: true });
  symlinkSync(join(ROOT, 'node_modules'), join(dirs.repo, 'node_modules'));
  const id = `${CLI_NAME}@${locked.version}`;
  write(
    join(lockDir(), 'package.json'),
    JSON.stringify({ name: 'cli-lock', private: true, dependencies: { [CLI_NAME]: locked.version } }),
  );
  write(
    join(lockDir(), 'pnpm-lock.yaml'),
    [
      "lockfileVersion: '9.0'",
      'settings:',
      '  autoInstallPeers: true',
      '  excludeLinksFromLockfile: false',
      'importers:',
      '  .:',
      '    dependencies:',
      `      '${CLI_NAME}':`,
      `        specifier: ${locked.version}`,
      `        version: ${locked.version}`,
      'packages:',
      `  '${id}':`,
      `    resolution: {integrity: sha512-${createHash('sha512').update(locked.bytes).digest('base64')}}`,
      '    hasBin: true',
      'snapshots:',
      `  '${id}': {}`,
      '',
    ].join('\n'),
  );
}

/** Where the launcher keeps its copy of the published CLI. */
const installedCli = () =>
  join(dirs.cache, 'sox-release/stealth-search/node_modules', CLI_NAME);

function environment(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) => !/^(npm_|pnpm_|CI$|GITHUB_|NODE_OPTIONS|NODE_AUTH_TOKEN|NPM_|SOX_)/i.test(key),
    ),
  );
  return {
    ...inherited,
    HOME: dirs.home,
    XDG_CACHE_HOME: dirs.cache,
    XDG_DATA_HOME: join(dirs.home, 'data'),
    XDG_CONFIG_HOME: join(dirs.home, 'config'),
    COREPACK_HOME: process.env['COREPACK_HOME'] ?? join(homedir(), '.cache/node/corepack'),
    PATH: [join(ROOT, 'node_modules/.bin'), process.env['PATH']].join(delimiter),
    npm_config_userconfig: dirs.npmrc,
    npm_config_registry: registry.url,
    npm_config_fetch_retries: '0',
    npm_config_update_notifier: 'false',
    // The fixture names a pnpm version; neither corepack nor pnpm may go and fetch another one from the stub.
    npm_config_manage_package_manager_versions: 'false',
    COREPACK_ENABLE_STRICT: '0',
    STUB_LOG: dirs.log,
    ...extra,
  };
}

interface Run {
  code: number | null;
  output: string;
}

function release(args: string[] = [], extra: Record<string, string> = {}): Promise<Run> {
  return new Promise((done, fail) => {
    const child = spawn(process.execPath, [launcher(), ...args], {
      cwd: dirs.work,
      env: environment(extra),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout.on('data', (d) => (output += d));
    child.stderr.on('data', (d) => (output += d));
    const hung = setTimeout(() => {
      child.kill('SIGKILL');
      fail(new Error(`release hung:\n${output}`));
    }, 60_000);
    child.on('close', (code) => {
      clearTimeout(hung);
      done({ code, output });
    });
  });
}

function calls(): Array<{ args: string[]; pid: number; preload: boolean }> {
  if (!existsSync(dirs.log)) return [];
  return readFileSync(dirs.log, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
}

function workspace(names: string[]): void {
  write(
    join(dirs.work, 'package.json'),
    JSON.stringify({ name: 'fixture', private: true, packageManager: 'pnpm@10.11.1' }),
  );
  write(join(dirs.work, 'pnpm-workspace.yaml'), "packages:\n  - 'packages/*'\n");
  write(join(dirs.work, 'pnpm-lock.yaml'), "lockfileVersion: '9.0'\n");
  write(
    join(dirs.work, '.changeset/config.json'),
    JSON.stringify({ changelog: false, commit: false, access: 'public', baseBranch: 'main' }),
  );
  for (const name of names)
    write(
      join(dirs.work, 'packages', name, 'package.json'),
      JSON.stringify({ name: `@fixture/${name}`, version: '1.0.0' }),
    );
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], {
      cwd: dirs.work,
      stdio: 'ignore',
    });
  git('init', '-b', 'main');
  git('add', 'package.json', 'pnpm-workspace.yaml', 'packages');
  git('commit', '-m', 'fixture', '--no-verify');
}

const passkeys = () => join(dirs.home, '.adhd/stealth-browser/webauthn/passkeys.enc');

beforeAll(async () => {
  await registry.start();
});
afterAll(() => registry.stop());

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), 'release-publish-'));
  dirs = {
    home: join(scratch, 'home'),
    cache: join(scratch, 'cache'),
    work: join(scratch, 'work'),
    log: join(scratch, 'cli.log'),
    npmrc: join(scratch, 'npmrc'),
    repo: join(scratch, 'repo'),
  };
  registry.reset();
  const published = tarball('0.1.2');
  registry.cliTarballs = [published];
  checkout(published);
  write(dirs.npmrc, `//${new URL(registry.url).host}/:_authToken=fixture-token\n`);
  write(passkeys(), 'not a real store');
  mkdirSync(dirs.work, { recursive: true });
});
afterEach(() => rmSync(scratch, { recursive: true, force: true }));

describe('local release approval', { timeout: ROOT_TIMEOUT }, () => {
  it('publishes with no one-time code, installing the published CLI and clicking the security-key button', async () => {
    workspace(['a']);
    const run = await release();

    expect(run.output).toContain('packages published successfully');
    expect(run.code).toBe(0);
    expect(registry.published).toEqual(['@fixture/a']);
    expect(run.output).toContain('release: publishes approved by passkey: 1');
    expect(existsSync(join(installedCli(), 'bin/cli.js'))).toBe(true);
    const [call] = calls();
    expect(call?.args[0]).toBe('auth');
    expect(call?.args[1]).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/auth\/\d+$/);
    expect(call?.args.slice(2)).toEqual([
      '--click',
      '#main > div:nth-of-type(2) > section:nth-of-type(1) > div:nth-of-type(1) > button:nth-of-type(1)',
      // Ticks npm's "do not challenge again" box, so later publishes in the window need no approval.
      '--check',
      '#cooldownOptin_didOptForCooldown',
      '--check-label',
      'Do not challenge',
      '--timeout-ms',
      '120000',
    ]);
    // The CLI shares the default store, profile and port, and does not inherit the npm hook.
    expect(call?.preload).toBe(false);
    expect(run.output).not.toContain('/auth/');
    expect(run.output).not.toContain('fixture-token');
  });

  it('keeps publishes running side by side while approvals are answered', async () => {
    workspace(['a', 'b', 'c']);
    const run = await release();

    expect(run.code).toBe(0);
    expect([...registry.published].sort()).toEqual(['@fixture/a', '@fixture/b', '@fixture/c']);
    expect(calls()).toHaveLength(3);
    expect(registry.maxInFlight).toBeGreaterThan(1);
  });

  it('waits its turn when the CLI reports another approval holds the browser', async () => {
    workspace(['a']);
    const run = await release([], { STUB_MODE: 'busy_once' });

    expect(run.code).toBe(0);
    expect(calls()).toHaveLength(2);
  });

  it('treats a version npm already holds as skipped', async () => {
    workspace(['a']);
    registry.existing.add('@fixture/a');
    const run = await release();

    expect(run.code).toBe(0);
    expect(calls()).toHaveLength(0);
  });

  it('takes an approval selector override', async () => {
    workspace(['a']);
    const run = await release([], { SOX_NPM_APPROVE_CLICK: '#other' });

    expect(run.code).toBe(0);
    expect(calls()[0]?.args).toContain('#other');
  });

  it('takes overrides for the cooldown checkbox and reports what the CLI did with it', async () => {
    workspace(['a']);
    const run = await release([], {
      SOX_NPM_APPROVE_CHECK: '#other-box',
      SOX_NPM_APPROVE_CHECK_LABEL: 'Remember me',
      STUB_CHECKBOX: 'checked',
    });

    expect(run.code).toBe(0);
    expect(calls()[0]?.args).toEqual(expect.arrayContaining(['#other-box', 'Remember me']));
    expect(run.output).toContain('release: publishes approved by passkey: 1');
    expect(run.output).toContain('release:   cooldown checkbox: checked');
  });

  it('refuses a one-time code', async () => {
    workspace(['a']);
    const run = await release(['--otp', '123456']);

    expect(run.code).not.toBe(0);
    expect(registry.published).toEqual([]);
    expect(run.output).not.toContain('123456');
  });
});

describe('CI', { timeout: ROOT_TIMEOUT }, () => {
  it('runs plain changeset publish: no CLI, no passkey store, no hook', async () => {
    workspace(['a']);
    registry.cliTarballs = [];
    rmSync(passkeys());
    const run = await release([], { CI: 'true' });

    // The stub challenges every publish; with token auth and no hook npm reports EOTP and stops by itself.
    expect(run.output).toContain('EOTP');
    expect(run.code).not.toBe(0);
    expect(calls()).toHaveLength(0);
    expect(existsSync(installedCli())).toBe(false);
  });

  it('skips the preflight', async () => {
    workspace(['a']);
    registry.cliTarballs = [];
    rmSync(passkeys());
    const run = await release(['--check'], { CI: 'true' });

    expect(run.code).toBe(0);
  });
});

describe('failures are fast, explained and publish nothing', { timeout: ROOT_TIMEOUT }, () => {
  const refused = async (run: Run, ...expected: string[]) => {
    for (const text of expected) expect(run.output).toContain(text);
    expect(run.code).not.toBe(0);
    expect(registry.published).toEqual([]);
  };

  it('CLI not on the registry', async () => {
    workspace(['a']);
    registry.cliTarballs = [];
    await refused(await release(['--check']), '@adhd/stealth-search', 'Next step');
  });

  it('CLI whose published bytes differ from the lock', async () => {
    workspace(['a']);
    const swapped = tarball('0.1.2');
    registry.cliTarballs = [{ version: '0.1.2', bytes: Buffer.concat([swapped.bytes, Buffer.from('x')]) }];
    await refused(await release(['--check']), 'Wanted "sha512-', 'Next step');
    expect(existsSync(installedCli())).toBe(false);
  });

  it('a lock that names a range instead of one version', async () => {
    workspace(['a']);
    write(join(lockDir(), 'package.json'), JSON.stringify({ dependencies: { [CLI_NAME]: '^0.1.2' } }));
    await refused(await release(['--check']), 'not one exact version', 'Next step');
  });

  it('CLI without the auth command or its flags', async () => {
    workspace(['a']);
    await refused(
      await release(['--check'], { STUB_HELP: '--url <string>' }),
      '--click',
      'Next step',
    );
  });

  it('installs the locked version although the registry has a newer one', async () => {
    workspace(['a']);
    registry.cliTarballs = [...registry.cliTarballs, tarball('0.9.0')];
    const run = await release(['--check']);

    expect(run.code).toBe(0);
    expect(JSON.parse(readFileSync(join(installedCli(), 'package.json'), 'utf8')).version).toBe('0.1.2');
  });

  it.each(['0.1.0', '0.9.0'])('a cached %s is replaced by the locked version', async (cached) => {
    workspace(['a']);
    writeCliPackage(installedCli(), cached);
    const run = await release(['--check']);

    expect(run.code).toBe(0);
    expect(JSON.parse(readFileSync(join(installedCli(), 'package.json'), 'utf8')).version).toBe('0.1.2');
  });

  it('no captured passkey', async () => {
    workspace(['a']);
    rmSync(passkeys());
    await refused(await release(['--check']), 'passkey', 'Next step');
  });

  it('no npm session', async () => {
    workspace(['a']);
    writeFileSync(dirs.npmrc, '');
    await refused(await release(['--check']), 'npm login', 'Next step');
  });

  it('the page needs a human: prints its title, hint and buttons, and stops the other publishes', async () => {
    workspace(['a', 'b', 'c']);
    const run = await release([], { STUB_MODE: 'needs_action' });

    await refused(run, 'Fixture sign-in', 'signed out', 'Use security key: #use-key', 'Next step');
    expect(run.output).not.toContain('/auth/');
  });

  it('the approval never returns', async () => {
    workspace(['a', 'b']);
    const run = await release([], {
      STUB_MODE: 'hang',
      SOX_NPM_APPROVE_TIMEOUT_MS: '500',
      SOX_NPM_APPROVE_GRACE_MS: '500',
    });

    await refused(run, 'did not finish', 'Next step');
    for (const { pid } of calls()) expect(() => process.kill(pid, 0)).toThrow();
  });

  it('the CLI errors out: its message is shown without the approval link', async () => {
    workspace(['a']);
    const run = await release([], { STUB_MODE: 'crash' });

    await refused(run, 'WEBAUTHN_URL_REFUSED', 'Next step');
    expect(run.output).not.toContain('/auth/');
  });

  it('signed, but npm never receives the approval', async () => {
    workspace(['a']);
    const run = await release([], { STUB_MODE: 'signed_noop', SOX_NPM_APPROVE_SETTLE_MS: '2000' });

    await refused(run, 'npm did not accept', 'Next step');
  });

  it('npm asks for a typed code instead of a link', async () => {
    workspace(['a']);
    registry.classicOtp = true;
    const run = await release();

    await refused(run, 'no approval link', 'Next step');
    expect(calls()).toHaveLength(0);
  });

  it('npm neither finishes nor asks: the publish deadline ends it', async () => {
    workspace(['a']);
    const run = await release([], {
      STUB_MODE: 'hang',
      SOX_NPM_PUBLISH_DEADLINE_MS: '3000',
    });

    await refused(run, 'deadline', 'Next step');
  });
});

describe('dry run', { timeout: ROOT_TIMEOUT }, () => {
  it('lists what would publish and publishes nothing', async () => {
    workspace(['a', 'b']);
    const run = await release(['--dry-run']);

    expect(run.code).toBe(0);
    expect(run.output).toContain('@fixture/a@1.0.0');
    expect(run.output).toContain('@fixture/b@1.0.0');
    expect(registry.published).toEqual([]);
    expect(calls()).toHaveLength(0);
  });
});

describe('wiring', () => {
  const scripts = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).scripts as Record<string, string>;

  it('release:prepared preflights before any build and publishes through the launcher', () => {
    const steps = (scripts['release:prepared'] ?? '').split('&&').map((s) => s.trim());
    expect(steps.indexOf('node tools/release-publish.mjs --check')).toBe(1);
    expect(steps[steps.length - 1]).toBe('node tools/release-publish.mjs');
    expect(scripts['release:prepared']).not.toContain('changeset publish');
  });
});

describe('the committed CLI lock', () => {
  // The install runs outside this repository, where a different pnpm may be the default and reject the lockfile.
  it('names the package manager that wrote the lockfile', () => {
    const manifest = (path: string) => JSON.parse(readFileSync(join(ROOT, path), 'utf8'));
    expect(manifest('tools/npm-approval/cli-lock/package.json').packageManager).toBe(
      manifest('package.json').packageManager,
    );
  });

  it('pins one exact version, with an integrity hash for every package under it', () => {
    const dir = join(ROOT, 'tools/npm-approval/cli-lock');
    const version = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).dependencies[CLI_NAME];
    const lock = readFileSync(join(dir, 'pnpm-lock.yaml'), 'utf8');
    const packages = lock.slice(lock.indexOf('\npackages:'), lock.indexOf('\nsnapshots:'));
    const entries = packages.match(/^  \S.*:$/gm) ?? [];

    expect(version).toMatch(/^\d+\.\d+\.\d+$/);
    expect(packages).toContain(`'${CLI_NAME}@${version}':`);
    expect(entries.length).toBeGreaterThan(1);
    expect(packages.match(/integrity: sha512-/g)).toHaveLength(entries.length);
  });
});
