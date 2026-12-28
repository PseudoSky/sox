/**
 * A parent that hosts enrich children but installs no signal handlers of its own
 * dies from TERM/INT/HUP without running 'exit' hooks. The children must still
 * be killed, and the parent must still die by that signal.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const MODULE = path.join(__dirname, 'enrich-isolation.ts');

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()?.();
});

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function until(pred: () => boolean, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (!pred() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
  return pred();
}

describe('enrich children of a signalled parent with no handlers of its own', () => {
  it.each(['SIGTERM', 'SIGINT', 'SIGHUP'] as const)('%s kills the child and then the parent', async (signal) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'enrich-signal-'));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const pidFile = path.join(dir, 'child.pid');
    const child = path.join(dir, 'child.js');
    // Deliberately survives disconnect (a child blocked in synchronous SQL does not see it).
    fs.writeFileSync(
      child,
      [
        "process.on('message', () => {});",
        'setTimeout(() => process.exit(0), 30000);',
        `require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`,
      ].join('\n'),
    );
    const parent = path.join(dir, 'parent.ts');
    fs.writeFileSync(
      parent,
      [
        `import { runEnrichIsolated, _setEnrichHostForkResolverForTest } from ${JSON.stringify(MODULE)};`,
        `_setEnrichHostForkResolverForTest(() => ({ modulePath: ${JSON.stringify(child)}, execArgv: [] }));`,
        `void runEnrichIsolated(${JSON.stringify(path.join(dir, 'x.db'))}, {} as never, 60000);`,
        'setInterval(() => {}, 1000);',
      ].join('\n'),
    );

    const p = spawn(process.execPath, ['-r', require.resolve('tsx/cjs'), parent], { stdio: 'ignore', cwd: path.resolve(__dirname, '..') });
    cleanups.push(() => p.kill('SIGKILL'));
    const exited = new Promise<NodeJS.Signals | null>((r) => p.once('exit', (_c, s) => r(s)));
    expect(await until(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8') !== '', 20000)).toBe(true);
    const pid = Number(fs.readFileSync(pidFile, 'utf8'));
    cleanups.push(() => { if (alive(pid)) process.kill(pid, 'SIGKILL'); });

    p.kill(signal);

    expect(await exited).toBe(signal);
    expect(await until(() => !alive(pid), 5000), 'enrich child outlived its parent').toBe(true);
  }, 40000);
});
