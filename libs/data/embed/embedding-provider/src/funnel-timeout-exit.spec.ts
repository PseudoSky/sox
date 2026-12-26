/**
 * A funnel request that TIMED OUT must not keep its consumer alive.
 *
 * The funnel's own timer rejects the caller, but the request used to stay in the dial layer's
 * pending map, which keeps the host socket ref'd. A host that never answers (a hung model load)
 * therefore pinned the consumer for good: memory-server ran on after its stdin closed.
 *
 * Real subprocess consumer, real host, stub private pool whose init never replies.
 * RED observed without the fix: the consumer prints TIMED_OUT and never exits.
 */
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { destroyFunnelDir, funnelEnvVars, makeFunnelDir } from './test-support/funnelHarness.js';

const CLIENT_TS = pathToFileURL(path.join(__dirname, 'funnelClient.ts')).href;
const REPO_ROOT = path.resolve(__dirname, '../../../../..');

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const c of cleanups.splice(0).reverse()) c();
});

describe('FunneledFastembedClient — a timed-out request releases the event loop', () => {
  it('a consumer whose only request timed out exits on its own', async () => {
    const f = makeFunnelDir('sox-funnel-timeout', { initDelayMs: 600_000 });
    cleanups.push(() => destroyFunnelDir(f));
    const script = path.join(f.dir, 'consumer.mjs');
    fs.writeFileSync(
      script,
      [
        `const { FunneledFastembedClient } = await import(${JSON.stringify(CLIENT_TS)});`,
        `const client = new FunneledFastembedClient();`,
        `try {`,
        `  await client.request({ type: 'init', model: 'stub', cacheDir: ${JSON.stringify(f.cache)} }, 8_000);`,
        `} catch (e) {`,
        `  process.stderr.write('TIMED_OUT ' + e.message + '\\n');`,
        `}`,
        '',
      ].join('\n'),
    );

    const child = spawn(process.execPath, [script], {
      cwd: REPO_ROOT,
      env: { ...process.env, ...funnelEnvVars(f) },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    cleanups.push(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    });
    let stderr = '';
    child.stderr.on('data', (d: Buffer) => {
      stderr += d.toString('utf8');
    });
    const code = await new Promise<number | null>((resolve) => {
      const hung = setTimeout(() => resolve(-999), 40_000);
      child.on('exit', (c) => {
        clearTimeout(hung);
        resolve(c);
      });
    });

    expect(stderr).toContain('TIMED_OUT');
    expect(stderr).toContain('timed out after');
    expect(code, `consumer hung after its request timed out; stderr=${stderr}`).toBe(0);
  }, 60_000);
});
