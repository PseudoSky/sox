/**
 * The single spawn chokepoint (AC-G22, AC-G23, AC-G26).
 *
 * Every query the adapter runs goes through `CypherRunner.run`, which:
 *  - refuses an already-aborted signal before anything else (no process, no queue slot);
 *  - re-checks the read-only allowlist (before spawn);
 *  - spawns `<command> cypher -r <repo> <query>` with `shell:false` and no stdin;
 *  - kills the child's whole process group (it is spawned detached, so it leads its own group and a wrapper script's
 *    grandchildren die with it) on timeout (E_SOURCE_TIMEOUT), on abort (the abort reason) and when the output outgrows
 *    `maxOutputBytes`, and never leaves a timer or poll interval behind;
 *  - bounds concurrency so a wide window cannot fork a process per chunk;
 *  - captures stdout through a temporary FILE, not a pipe: gitnexus 1.6.5 prints with a single `fs.writeSync(1, text)`,
 *    which on a pipe writes at most the 64 KiB pipe buffer and silently drops the rest (measured: a 145,949-byte result
 *    arrived as exactly 65,536 bytes). A file descriptor on a regular file is written completely. The file is decoded
 *    once as UTF-8 and always removed.
 */
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { closeSync, mkdtempSync, openSync, rmSync, statSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createGraphSourceError } from '../../contract/errors';
import type { GraphSourceError } from '../../contract/errors';
import { ABORT_CODE, ABORT_MESSAGE, abortedError } from './abort';
import { assertReadOnlyCypher } from './allowlist';
import { mapProcessFailure } from './parse';

export interface RunnerConfig {
  /** Executable name or path of the GitNexus CLI. */
  command: string;
  /** GitNexus repo name passed as `-r`. */
  repo: string;
  /** Per-query wall-clock budget; the child is killed when it is exceeded. */
  timeoutMs: number;
  /** Most concurrent children. */
  maxConcurrent: number;
  /** A result file larger than this is a runaway: the child is killed while it runs and the call fails. */
  maxOutputBytes: number;
  /** How often the growing output file is size-checked while the child runs (default 250 ms). */
  outputPollMs?: number;
  /** Receives non-fatal problems (a temp directory that could not be removed). Default: `process.emitWarning`. */
  onWarning?: (message: string, cause: unknown) => void;
}

const STDERR_CAP = 16 * 1024;
const DEFAULT_OUTPUT_POLL_MS = 250;

const oversize = (size: number, limit: number): GraphSourceError =>
  createGraphSourceError('E_INTERNAL', `gitnexus cypher produced ${size} bytes (limit ${limit})`, { hint: 'Lower the page size; every adapter result is meant to be bounded.' });
const unreadable = (cause: unknown): GraphSourceError => createGraphSourceError('E_INTERNAL', 'cannot read the gitnexus output file', { cause });

/** Size-checked read: a file past the limit is never loaded, and the read does not block the event loop. */
function readOutput(path: string, limit: number): Promise<string> {
  return stat(path).then(
    ({ size }) => (size > limit ? Promise.reject(oversize(size, limit)) : readFile(path, 'utf8').catch((cause: unknown) => Promise.reject(unreadable(cause)))),
    (cause: unknown) => Promise.reject(unreadable(cause)),
  );
}

export class CypherRunner {
  private active = 0;
  private issued = 0;
  private readonly waiters: Array<() => void> = [];

  constructor(private readonly config: RunnerConfig) {}

  /** Number of children spawned so far (the conformance `queryCount` probe). */
  get queryCount(): number {
    return this.issued;
  }

  async run(query: string, signal: AbortSignal): Promise<string> {
    if (signal.aborted) throw createGraphSourceError(ABORT_CODE, ABORT_MESSAGE, { cause: signal.reason });
    // A NUL byte cannot be passed in argv (node's spawn throws); it is a bad request, never an unavailable source.
    if (query.includes('\u0000')) throw createGraphSourceError('E_BAD_REQUEST', 'query contains a NUL byte', { hint: 'Ids and cursor positions must not contain control characters.' });
    assertReadOnlyCypher(query);
    await this.acquire(signal);
    try {
      if (signal.aborted) throw createGraphSourceError(ABORT_CODE, ABORT_MESSAGE, { cause: signal.reason });
      return await this.exec(query, signal);
    } finally {
      this.release();
    }
  }

  private acquire(signal: AbortSignal): Promise<void> {
    if (this.active < this.config.maxConcurrent) {
      this.active += 1;
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      const onAbort = (): void => {
        const at = this.waiters.indexOf(grant);
        if (at >= 0) this.waiters.splice(at, 1);
        reject(abortedError(signal));
      };
      const grant = (): void => {
        signal.removeEventListener('abort', onAbort);
        this.active += 1;
        resolve();
      };
      signal.addEventListener('abort', onAbort, { once: true });
      this.waiters.push(grant);
    });
  }

  private release(): void {
    this.active -= 1;
    this.waiters.shift()?.();
  }

  private exec(query: string, signal: AbortSignal): Promise<string> {
    const { command, repo, timeoutMs, maxOutputBytes } = this.config;
    const pollMs = this.config.outputPollMs ?? DEFAULT_OUTPUT_POLL_MS;
    return new Promise<string>((resolve, reject) => {
      this.issued += 1;
      let dir: string;
      try {
        dir = mkdtempSync(join(tmpdir(), 'sox-gx-'));
      } catch (cause) {
        reject(createGraphSourceError('E_INTERNAL', 'cannot create a temporary directory for gitnexus output', { cause }));
        return;
      }
      const outPath = join(dir, 'stdout');
      const cleanup = (): void => {
        try {
          rmSync(dir, { recursive: true, force: true });
        } catch (cause) {
          this.warn(`could not remove ${dir}`, cause);
        }
      };
      let child: ChildProcess;
      let fd: number;
      try {
        fd = openSync(outPath, 'w');
      } catch (cause) {
        cleanup();
        reject(createGraphSourceError('E_INTERNAL', 'cannot create the gitnexus output file', { cause }));
        return;
      }
      try {
        child = spawn(command, ['cypher', '-r', repo, query], { shell: false, detached: true, stdio: ['ignore', fd, 'pipe'], windowsHide: true });
      } catch (cause) {
        closeSync(fd);
        cleanup();
        reject(createGraphSourceError('E_SOURCE_UNAVAILABLE', `cannot start '${command}'`, { cause }));
        return;
      }
      closeSync(fd); // the child holds its own descriptor

      const err: Buffer[] = [];
      let errBytes = 0;
      let settled = false;
      let timer: NodeJS.Timeout | undefined;
      let poll: NodeJS.Timeout | undefined;
      let statWarned = false;

      /** Ends the run's bookkeeping exactly once; false when another path already settled it. */
      const settle = (): boolean => {
        if (settled) return false;
        settled = true;
        if (timer !== undefined) clearTimeout(timer);
        if (poll !== undefined) clearInterval(poll);
        signal.removeEventListener('abort', onAbort);
        return true;
      };
      const finish = (outcome: () => void): void => {
        if (!settle()) return;
        try {
          outcome();
        } finally {
          cleanup();
        }
      };
      const kill = (): void => this.killTree(child);
      const onAbort = (): void => {
        finish(() => {
          kill();
          reject(abortedError(signal));
        });
      };

      timer = setTimeout(() => {
        finish(() => {
          kill();
          reject(
            createGraphSourceError('E_SOURCE_TIMEOUT', `gitnexus cypher exceeded ${timeoutMs} ms and was killed`, {
              hint: 'Request a smaller window (lower depth or maxNodes) or raise query_timeout_ms.',
            }),
          );
        });
      }, timeoutMs);
      signal.addEventListener('abort', onAbort, { once: true });
      // The cap is enforced while the child runs: a runaway result must not fill the disk until the timeout fires.
      poll = setInterval(() => {
        let size: number;
        try {
          size = statSync(outPath).size;
        } catch (cause) {
          if (!statWarned) this.warn(`cannot size ${outPath}`, cause);
          statWarned = true;
          return;
        }
        if (size > maxOutputBytes) {
          finish(() => {
            kill();
            reject(oversize(size, maxOutputBytes));
          });
        }
      }, pollMs);
      poll.unref();

      child.stderr?.on('data', (chunk: Buffer) => {
        if (errBytes < STDERR_CAP) {
          err.push(chunk);
          errBytes += chunk.length;
        }
      });
      child.on('error', (cause: NodeJS.ErrnoException) => {
        finish(() => {
          reject(
            createGraphSourceError('E_SOURCE_UNAVAILABLE', cause.code === 'ENOENT' ? `'${command}' was not found on PATH` : `cannot run '${command}': ${cause.message}`, {
              cause,
              hint: 'Install GitNexus (`npm i -g gitnexus`) or set the source `command` to its absolute path.',
            }),
          );
        });
      });
      child.on('close', (code: number | null, closeSignal: NodeJS.Signals | null) => {
        if (code !== 0) {
          finish(() => reject(mapProcessFailure(code, closeSignal, Buffer.concat(err).toString('utf8'))));
          return;
        }
        if (!settle()) return;
        // The process has exited, so the file is final; read it without blocking, then remove the directory.
        readOutput(outPath, maxOutputBytes).then(
          (text) => {
            cleanup();
            resolve(text);
          },
          (error: GraphSourceError) => {
            cleanup();
            reject(error);
          },
        );
      });
    });
  }

  /**
   * SIGKILL to the child's process group (the child is its own group leader because it is spawned detached), so a wrapper
   * script's grandchildren die with it; the direct child alone when there is no pid, no group semantics (Windows), or the
   * group signal fails. A group that is already gone (ESRCH) is the normal race and is not reported.
   */
  private killTree(child: ChildProcess): void {
    const pid = child.pid;
    if (pid !== undefined && process.platform !== 'win32') {
      try {
        process.kill(-pid, 'SIGKILL');
        return;
      } catch (cause) {
        if ((cause as NodeJS.ErrnoException).code !== 'ESRCH') this.warn(`could not signal process group ${pid}; killing the child directly`, cause);
      }
    }
    child.kill('SIGKILL');
  }

  private warn(message: string, cause: unknown): void {
    if (this.config.onWarning !== undefined) this.config.onWarning(message, cause);
    else process.emitWarning(`${message}: ${cause instanceof Error ? cause.message : String(cause)}`);
  }
}
