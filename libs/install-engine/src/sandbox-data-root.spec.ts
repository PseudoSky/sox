/**
 * libs/install-engine/src/sandbox-data-root.spec.ts
 *
 * A sandboxed run (SOX_SANDBOX_ROOT) reroutes host placement. Its ledger and ownership index must
 * follow it into the sandbox, so sandbox paths can never be recorded in the real user ledger.
 *
 * ACs:
 *   AC1 SOX_SANDBOX_ROOT alone moves the user data root under the sandbox.
 *   AC2 an explicit SOX_ECOSYSTEM_HOME still wins over the sandbox.
 *   AC3 with neither set, the data root is the real ~/.adhd/sox-ecosystem.
 */
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { userDataRoot } from './data-paths.js';

const KEYS = ['SOX_ECOSYSTEM_HOME', 'SOX_SANDBOX_ROOT'] as const;
let saved: Record<string, string | undefined>;

beforeEach(() => {
  saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
  for (const k of KEYS) delete process.env[k];
});

afterEach(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

describe('user data root under a sandbox', () => {
  it('AC1: SOX_SANDBOX_ROOT alone moves the data root under the sandbox', () => {
    process.env['SOX_SANDBOX_ROOT'] = '/tmp/sandbox-x';
    expect(userDataRoot()).toBe(path.join('/tmp/sandbox-x', '.adhd', 'sox-ecosystem'));
  });

  it('AC2: an explicit SOX_ECOSYSTEM_HOME still wins over the sandbox', () => {
    process.env['SOX_SANDBOX_ROOT'] = '/tmp/sandbox-x';
    process.env['SOX_ECOSYSTEM_HOME'] = '/tmp/data-y';
    expect(userDataRoot()).toBe('/tmp/data-y');
  });

  it('AC3: with neither set the data root is the real home data root', () => {
    expect(userDataRoot()).toBe(path.join(os.homedir(), '.adhd', 'sox-ecosystem'));
  });
});
