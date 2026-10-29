/**
 * Failure mode guarded: the launcher's reap kills a process that is not an apigen child of this extension: an editor or
 * `tsx` that merely has `client.ts` in its argv, another source's `serve`, a pid that was reused between the process
 * table read and the kill, or the launcher itself; and it signals whole process groups of processes it did not spawn.
 * Tier: S (the reaper's process-table read, identity read and kill are injected doubles; the real `ps`/`kill` pair is
 * held by `launcher.e2e.spec.ts` at tier P).
 * Gap statement: a double cannot show that the real `ps` rows have the argv shape asserted here; the e2e spec starts a real
 * `apigen-cli serve` and proves the reap finds and removes it.
 * Cites: item 29965fde (G-5), AC-G73 (zero child processes), AC-G85 (argv shape `<cli bin> serve --source <client.ts> --port <p>`),
 * docs/spec/service-lifecycle.md [inv:singleton].
 * Tags: lifecycle, security
 *
 * Light risk map:
 *   AC-G73 -> a stale apigen pair of this client.ts survives the startup reap; the wrong process dies instead.
 *   AC-G85 -> the match is looser than the spawned argv (client.ts alone) or ignores which CLI served it.
 */
import { describe, expect, it } from 'vitest';
import { reapApigen } from '../src/launcher/reap';
import type { ReapDeps } from '../src/launcher/reap';

const ID = '29965fde';
const CLI = '/repo/node_modules/@adhd/apigen-cli/index.js';
const CLIENT = '/repo/extensions/services/graph-explorer/src/client.ts';
const SERVE = `/usr/bin/node ${CLI} serve --source ${CLIENT} --port 4501`;

interface Row {
  pid: number;
  ppid: number;
  args: string;
  startedAt?: string;
}

function world(rows: Row[], options: { selfPid?: number; reuseAfterSnapshot?: Set<number> } = {}): { deps: ReapDeps; killed: Array<{ pid: number; group: boolean | undefined }> } {
  const killed: Array<{ pid: number; group: boolean | undefined }> = [];
  const deps: ReapDeps = {
    selfPid: options.selfPid ?? 1,
    snapshot: () => rows.map(({ pid, ppid, args }) => ({ pid, ppid, args })),
    identify: (pid) => {
      const row = rows.find((r) => r.pid === pid);
      if (row === undefined) return undefined;
      const reused = options.reuseAfterSnapshot?.has(pid) === true && killed.length > 0;
      return { pid, ppid: row.ppid, startedAt: reused ? 'Thu Jan  1 00:00:09 2026' : (row.startedAt ?? 'Thu Jan  1 00:00:00 2026'), args: row.args };
    },
    kill: async (pid, killOptions) => {
      killed.push({ pid, group: killOptions.group });
      return 'term';
    },
  };
  return { deps, killed };
}
const identity = { cliBin: CLI, clientTs: CLIENT };
const times = { graceMs: 10, killWaitMs: 10 };

describe(`${ID} AC-G73: the reap matches apigen children of this client.ts, not anything that mentions the file`, () => {
  it('kills a stale `<cli bin> serve --source <client.ts>` process', async () => {
    const w = world([{ pid: 500, ppid: 1, args: SERVE }]);
    expect((await reapApigen(identity, times, w.deps)).map((r) => r.pid)).toEqual([500]);
    expect(w.killed.map((k) => k.pid)).toEqual([500]);
  });

  it('also kills the orphaned run child of the pair: `<cli bin> run --type api-fastify --source <client.ts> ...`', async () => {
    const run = `/usr/bin/node ${CLI} run --type api-fastify --source ${CLIENT} --namespace served-client --opt port=56643 --use health`;
    const w = world([{ pid: 501, ppid: 1, args: run }]);
    expect((await reapApigen(identity, times, w.deps)).map((r) => r.pid)).toEqual([501]);
  });

  it('spares an editor, a tsx run and a grep that carry the client.ts path in their argv', async () => {
    const w = world([
      { pid: 600, ppid: 100, args: `vim ${CLIENT}` },
      { pid: 601, ppid: 100, args: `/usr/bin/node /usr/lib/tsx/cli.mjs ${CLIENT}` },
      { pid: 602, ppid: 100, args: `rg serve ${CLIENT}` },
    ]);
    expect(await reapApigen(identity, times, w.deps)).toEqual([]);
    expect(w.killed).toEqual([]);
  });

  it('spares a `serve` of a different source and a different CLI serving this source', async () => {
    const w = world([
      { pid: 610, ppid: 1, args: `/usr/bin/node ${CLI} serve --source /elsewhere/client.ts --port 4502` },
      { pid: 611, ppid: 1, args: `/usr/bin/node /other/apigen-cli/index.js serve --source ${CLIENT} --port 4503` },
      { pid: 612, ppid: 1, args: `/usr/bin/node ${CLI} generate --source ${CLIENT}` },
    ]);
    expect(await reapApigen(identity, times, w.deps)).toEqual([]);
    expect(w.killed).toEqual([]);
  });

  it('never signals the launcher itself, even when its own argv would match', async () => {
    const w = world([{ pid: 77, ppid: 1, args: SERVE }], { selfPid: 77 });
    expect(await reapApigen(identity, times, w.deps)).toEqual([]);
  });

  it('never signals a process group: every kill is group:false', async () => {
    const w = world([
      { pid: 500, ppid: 1, args: SERVE },
      { pid: 501, ppid: 500, args: SERVE },
    ]);
    await reapApigen(identity, times, w.deps);
    expect(w.killed).toEqual([
      { pid: 500, group: false },
      { pid: 501, group: false },
    ]);
  });

  it('re-reads the identity right before each kill: a pid reused since the table read is spared and reported', async () => {
    const w = world(
      [
        { pid: 500, ppid: 1, args: SERVE },
        { pid: 501, ppid: 1, args: SERVE },
      ],
      { reuseAfterSnapshot: new Set([501]) },
    );
    const reaped = await reapApigen(identity, times, w.deps);
    expect(w.killed.map((k) => k.pid)).toEqual([500]);
    expect(reaped).toEqual([
      { pid: 500, outcome: 'term' },
      { pid: 501, outcome: 'identity-changed' },
    ]);
  });
});
