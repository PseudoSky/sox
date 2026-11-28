/**
 * Pure operator-store env key rules for apps/sox tests (BL-e9ebcfb6). No side effects: imported by
 * vitest.setup.ts (which applies them) and by the spec (which asserts they were applied).
 * Duplicated from memory-core's test-env-scrub.ts on purpose — apps/sox has no workspace edge to
 * memory-core; bl-e9ebcfb6-operator-store-env-scrub.spec.ts pins the two rule sets together.
 */
export const OPERATOR_STORE_ENV_KEYS: readonly string[] = [
  'SOX_PROXY_BACKEND',
  'SOX_PROXY_BACKEND_SOCKET',
  'SOX_PROXY_BACKEND_SCHEMA',
  'SOX_AUTO_BACKUP_DIR',
];
export const HOST_CONFIG_ENV_PREFIX = 'SOX_CONFIG_';

export function isOperatorStoreEnvKey(key: string): boolean {
  return key.startsWith(HOST_CONFIG_ENV_PREFIX) || OPERATOR_STORE_ENV_KEYS.includes(key);
}

