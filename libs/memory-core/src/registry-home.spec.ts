/**
 * The registry path follows HOME at call time. Resolved once at import, a later
 * HOME (a test sandbox, a harness) was ignored and the write landed in the
 * import-time user's real registry.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readRegistry, writeRegistry } from './recall.js';

describe('registry path', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('follows HOME changes made after import', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'registry-home-'));
    try {
      vi.stubEnv('HOME', home);
      writeRegistry('project', '/x/project.db');
      expect(JSON.parse(fs.readFileSync(path.join(home, '.memory', 'registry.json'), 'utf8'))).toEqual({
        project: '/x/project.db',
      });
      expect(readRegistry()).toEqual({ project: '/x/project.db' });
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});
