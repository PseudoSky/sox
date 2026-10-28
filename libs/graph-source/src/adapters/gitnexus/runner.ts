/**
 * The single spawn chokepoint (AC-G22, AC-G23, AC-G26).
 *
 * Every query the adapter runs goes through `CypherRunner.run`, which:
 *  - refuses an already-aborted signal before anything else (no process, no queue slot);
 *  - re-checks the read-only allowlist (before spawn);
 *  - spawns `<command> cypher -r <repo> <query>` with `shell:false` and no stdin;
 *  - kills the child on timeout (E_SOURCE_TIMEOUT) and on abort (the abort reason), and never leaves a timer behind;
 *  - bounds concurrency so a wide window cannot fork a process per chunk;
 *  - captures stdout through a temporary FILE, not a pipe: gitnexus 1.6.5 prints with a single `fs.writeSync(1, text)`,
 *    which on a pipe writes at most the 64 KiB pipe buffer and silently drops the rest (measured: a 145,949-byte result
 *    arrived as exactly 65,536 bytes). A file descriptor on a regular file is written completely. The file is decoded
 *    once as UTF-8 and always removed.
 */
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createGraphSourceError } from '../../contract/errors';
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
  /** A result file larger than this is a runaway: fail rather than read it. */
  maxOutputBytes: number;
  /** Receives non-fatal problems (a temp directory that could not be removed). Default: `process.emitWarning`. */
  onWarning?: (message: string, cause: unknown) => void;
}

const STDERR_CAP = 16 * 1024;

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
        child = spawn(command, ['cypher', '-r', repo, query], { shell: false, stdio: ['ignore', fd, 'pipe'], windowsHide: true });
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

      const finish = (outcome: () => void): void => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        try {
          outcome();
        } finally {
          cleanup();
        }
      };
      const kill = (): void => {
        child.kill('SIGKILL');
      };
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
        finish(() => {
          if (code !== 0) {
            reject(mapProcessFailure(code, closeSignal, Buffer.concat(err).toString('utf8')));
            return;
          }
          let text: string;
          try {
            const size = statSync(outPath).size;
            if (size > maxOutputBytes) {
              reject(createGraphSourceError('E_INTERNAL', `gitnexus cypher produced ${size} bytes (limit ${maxOutputBytes})`, { hint: 'Lower the page size; every adapter result is meant to be bounded.' }));
              return;
            }
            text = readFileSync(outPath, 'utf8');
          } catch (cause) {
            reject(createGraphSourceError('E_INTERNAL', 'cannot read the gitnexus output file', { cause }));
            return;
          }
          resolve(text);
        });
      });
    });
  }

  private warn(message: string, cause: unknown): void {
    if (this.config.onWarning !== undefined) this.config.onWarning(message, cause);
    else process.emitWarning(`${message}: ${cause instanceof Error ? cause.message : String(cause)}`);
  }
}
