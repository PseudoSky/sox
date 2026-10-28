/**
 * The file `apigen-cli serve` is pointed at by the real-process specs. It re-exports the production `client.ts`
 * untouched and, before any operation runs, swaps the registry for the deterministic fake flavor
 * (`test/helpers/fake-source.ts`) so no store or CLI is needed. Nothing is exported besides the nine operations.
 */
import { configureRegistry, createRegistry } from '../../src/runtime';
import { FAKE_FLAVORS, fakeRuntimeConfig } from '../helpers/fake-source';

configureRegistry(async () => createRegistry({ config: fakeRuntimeConfig(), flavors: FAKE_FLAVORS }));

export * from '../../src/client';
