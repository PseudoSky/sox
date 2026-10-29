/**
 * The launcher's stale-child reap, narrower than `reapBySource` (which kills every same-uid process whose argv carries the
 * token and signals whole process groups). A leftover apigen child is exactly one shape (AC-G85):
 *
 *     <node> <apigen cli bin> serve --source <client.ts> --port <p>
 *
 * and the front's own `run` child (`<node> <apigen cli bin> run --type api-fastify --source <client.ts> ...`, measured with
 * the pinned CLI), so a process is reaped only if its argv carries the CLI bin AND `serve|run ... --source <client.ts>`; an
 * editor, `tsx` or `rg` that merely mentions `client.ts` is left alone. The identity (parent, start time, argv) is read when the candidate is
 * chosen and re-read immediately before each kill, so a pid that was recycled while an earlier victim was winding down is
 * never signalled. No kill is group-wide: a candidate is never assumed to lead a group this launcher owns.
 *
 * Built on the public reaper surface of `@adhd/sox-host-runtime` (`snapshotProcesses`, `readProcessIdentity`, `killAndVerify`,
 * `argvContainsToken`); the library's own `reapBySource` has no argv-shape filter and no identity re-check to opt into.
 */
import { argvContainsToken, killAndVerify, readProcessIdentity, snapshotProcesses } from '@adhd/sox-host-runtime';
import type { KillOptions, KillOutcome, ProcessIdentity, PsProcess } from '@adhd/sox-host-runtime';

export interface ApigenIdentity {
  /** Absolute path of the pinned `@adhd/apigen-cli` entry. */
  readonly cliBin: string;
  /** Absolute path of `client.ts`, the `--source` value. */
  readonly clientTs: string;
}

export interface ReapDeps {
  readonly selfPid: number;
  readonly snapshot: () => PsProcess[];
  readonly identify: (pid: number) => ProcessIdentity | undefined;
  readonly kill: (pid: number, options: KillOptions) => Promise<KillOutcome>;
}

export interface ReapedProcess {
  readonly pid: number;
  /** `identity-changed`: the pid no longer names the process that was chosen, so nothing was signalled. */
  readonly outcome: KillOutcome | 'identity-changed';
}

const REAL: ReapDeps = { selfPid: process.pid, snapshot: snapshotProcesses, identify: readProcessIdentity, kill: killAndVerify };

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** True iff `args` is an apigen `serve` front or `run` child of this `client.ts`, run by this CLI bin. */
export function isApigenProcess(args: string, identity: ApigenIdentity): boolean {
  if (!argvContainsToken(args, identity.cliBin) || !argvContainsToken(args, identity.clientTs)) return false;
  const source = escapeRegExp(identity.clientTs);
  return new RegExp(`\\s(serve\\s+--source\\s+${source}|run\\s(?:.*\\s)?--source\\s+${source})(\\s|$)`).test(args);
}

export async function reapApigen(identity: ApigenIdentity, options: KillOptions, deps: ReapDeps = REAL): Promise<ReapedProcess[]> {
  const chosen: ProcessIdentity[] = [];
  for (const p of deps.snapshot()) {
    if (p.pid === deps.selfPid || !isApigenProcess(p.args, identity)) continue;
    const found = deps.identify(p.pid);
    if (found !== undefined && isApigenProcess(found.args, identity)) chosen.push(found);
  }
  const reaped: ReapedProcess[] = [];
  for (const candidate of chosen) {
    const now = deps.identify(candidate.pid);
    if (now === undefined) {
      reaped.push({ pid: candidate.pid, outcome: 'already-dead' });
      continue;
    }
    if (now.startedAt !== candidate.startedAt || now.args !== candidate.args || now.ppid !== candidate.ppid) {
      reaped.push({ pid: candidate.pid, outcome: 'identity-changed' });
      continue;
    }
    reaped.push({ pid: candidate.pid, outcome: await deps.kill(candidate.pid, { ...options, group: false }) });
  }
  return reaped;
}
