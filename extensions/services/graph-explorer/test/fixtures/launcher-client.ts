/**
 * The `--source` the launcher e2e serves. A file of its own (not `served-client.ts`) so that the launcher's startup
 * `reapBySource(<this path>)` can never reach the front that `served.e2e.spec.ts` runs concurrently from that other path.
 * Same content: the production `client.ts` over the deterministic fake flavor.
 */
import { configureRegistry, createRegistry } from '../../src/runtime';
import { FAKE_FLAVORS, fakeRuntimeConfig } from '../helpers/fake-source';

configureRegistry(async () => createRegistry({ config: fakeRuntimeConfig(), flavors: FAKE_FLAVORS }));

export * from '../../src/client';
