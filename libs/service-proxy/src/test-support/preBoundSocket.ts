import * as path from 'node:path';

interface PipeHandle {
  bind(name: string): number;
  fd: number;
}

interface PipeWrap {
  Pipe: new (type: number) => PipeHandle;
  constants: { SERVER: number };
}

/** Never closed: closing would close the fd now owned by the server under test. */
const held: PipeHandle[] = [];

/**
 * A bound UDS socket fd nothing else is watching, as a supervisor hands one to
 * a daemon. Duplicating a listening server's fd via `/proc/self/fd` is not an
 * option: Linux refuses to open a socket that way (ENXIO).
 */
export function preBoundSocket(dir: string, name = 'inherit'): { socketPath: string; fd: number } {
  const socketPath = path.join(dir, `${name}.sock`);
  const { Pipe, constants } = (process as unknown as { binding(n: string): PipeWrap }).binding('pipe_wrap');
  const handle = new Pipe(constants.SERVER);
  const err = handle.bind(socketPath);
  if (err !== 0) throw new Error(`bind ${socketPath} failed: ${err}`);
  held.push(handle);
  return { socketPath, fd: handle.fd };
}
