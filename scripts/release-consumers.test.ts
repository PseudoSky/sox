/**
 * tools/release-consumers.mjs runs inside `release:prepared`, on a GitHub runner
 * that has git and node but no ripgrep.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const SCRIPT = resolve(__dirname, '../tools/release-consumers.mjs');
let root: string;

function write(rel: string, content: unknown): void {
  const path = join(root, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, typeof content === 'string' ? content : JSON.stringify(content));
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'release-consumers-'));
  mkdirSync(join(root, 'tools'));
  copyFileSync(SCRIPT, join(root, 'tools/release-consumers.mjs'));
  write('.gitignore', 'node_modules\ndist\n');
  write('libs/data/core/package.json', { name: '@adhd/sox-core', version: '1.0.0' });
  write('extensions/bundles/b/members/m/package.json', {
    name: '@adhd/sox-member',
    version: '1.0.0',
    dependencies: { '@adhd/sox-core': 'workspace:^' },
  });
  // An ignored build copy that must not be scanned.
  write('libs/data/core/dist/package.json', {
    name: '@adhd/sox-ghost',
    version: '1.0.0',
    dependencies: { '@adhd/sox-core': 'workspace:^' },
  });
  execFileSync('git', ['init', '-q'], { cwd: root });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('release-consumers', () => {
  it('runs with only git on PATH and finds consumers in nested workspace roots', () => {
    const bin = join(root, 'bin');
    mkdirSync(bin);
    const git = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
    symlinkSync(git, join(bin, 'git'));

    const run = spawnSync(
      process.execPath,
      [join(root, 'tools/release-consumers.mjs'), '@adhd/sox-core', '--json'],
      { encoding: 'utf8', env: { PATH: bin } },
    );

    expect(run.stderr).toBe('');
    expect(run.status).toBe(0);
    expect(run.stdout).toContain('@adhd/sox-member');
    expect(run.stdout).not.toContain('@adhd/sox-ghost');
  });
});
