/**
 * Small platform helpers the production composition root (`main.ts`) hands to `buildLauncher`, kept out of `main.ts` so a
 * spec can import them without running (or even loading) the entrypoint.
 */
import net from 'node:net';
import { dirname } from 'node:path';

/** A free loopback port for the apigen front. */
export function pickLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as net.AddressInfo;
      probe.close((error) => (error === undefined ? resolve(port) : reject(error)));
    });
  });
}

/**
 * PATH for the apigen child, derived and not read (AC-G36): the directory of the running node first (a global `gitnexus`
 * usually sits beside it), then the usual install prefixes.
 */
export function derivedPath(execPath: string = process.execPath): string {
  return [dirname(execPath), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin'].join(':');
}
