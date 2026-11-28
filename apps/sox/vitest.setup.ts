/**
 * vitest.setup.ts — apps/sox test setup (BL-e9ebcfb6).
 *
 * Scrubs the operator's host-injected store config (`SOX_CONFIG_*`, `SOX_PROXY_BACKEND*`,
 * `SOX_AUTO_BACKUP_DIR`) from every worker before any spec loads, so a CLI spec that spawns
 * `soxe`/runtime children with `{ ...process.env }` — or reads the env in-process — can never
 * resolve the operator's production store. Rules live in vitest.env-scrub.ts. Mirrors memory-core's `test-env-scrub.ts`
 * (BL-7e5be7e8); the key rules are duplicated here deliberately because apps/sox has no
 * `workspace:*` edge to memory-core and a test-only edge would widen the publish graph.
 * `bl-e9ebcfb6-operator-store-env-scrub.spec.ts` pins the two rule sets together.
 */
import { isOperatorStoreEnvKey } from './vitest.env-scrub.js';

const scrubbed = Object.keys(process.env).filter(isOperatorStoreEnvKey);
for (const key of scrubbed) delete process.env[key];
if (scrubbed.length > 0) {
  process.stderr.write(`[apps/sox vitest.setup] BL-e9ebcfb6: scrubbed inherited operator store config: ${scrubbed.join(', ')}\n`);
}
