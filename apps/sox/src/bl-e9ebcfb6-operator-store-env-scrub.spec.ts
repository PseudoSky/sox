/**
 * BL-e9ebcfb6 — apps/sox test workers must carry no operator store config.
 *
 * vitest.config.ts injects a decoy SOX_CONFIG_DB_PATH / SOX_AUTO_BACKUP_DIR before setupFiles, so
 * this spec is red on every run if vitest.setup.ts stops scrubbing, not only when an operator
 * shell happens to export those variables.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { isOperatorStoreEnvKey, OPERATOR_STORE_ENV_KEYS, HOST_CONFIG_ENV_PREFIX } from '../vitest.env-scrub.js';

describe('BL-e9ebcfb6: apps/sox workers carry no operator store config', () => {
  it('[BL-e9ebcfb6 wiring] vitest.setup.ts left no SOX_CONFIG_* / SOX_PROXY_BACKEND* / SOX_AUTO_BACKUP_DIR key', () => {
    expect(Object.keys(process.env).filter(isOperatorStoreEnvKey)).toEqual([]);
  });

  it('[BL-e9ebcfb6 parity] key rules match memory-core test-env-scrub.ts', () => {
    // Read as text: importing memory-core by path would break module boundaries / rootDir.
    const src = readFileSync(resolve(__dirname, '../../../libs/memory-core/src/test-env-scrub.ts'), 'utf8');
    const keysBlock = /OPERATOR_STORE_ENV_KEYS: readonly string\[\] = \[([^\]]*)\]/.exec(src)?.[1] ?? '';
    const coreKeys = [...keysBlock.matchAll(/'([A-Z_]+)'/g)].map((m) => m[1]);
    const corePrefix = /HOST_CONFIG_ENV_PREFIX = '([A-Z_]+)'/.exec(src)?.[1];
    expect(coreKeys.length).toBeGreaterThan(0);
    expect([...OPERATOR_STORE_ENV_KEYS]).toEqual(coreKeys);
    expect(HOST_CONFIG_ENV_PREFIX).toBe(corePrefix);
  });
});
