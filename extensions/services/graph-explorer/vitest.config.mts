import { resolve } from 'node:path';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['extensions/services/graph-explorer/test/**/*.spec.ts'],
    environment: 'node',
    // Per-worker telemetry composition root (BL-404): the e2e's traced catches must not hit the unlabelled-fallback tripwire.
    setupFiles: [resolve(__dirname, 'test/helpers/telemetry-setup.ts')],
    root: resolve(__dirname, '../../..'),
    // Several files spawn apigen hosts, which must be ready within apigen's fixed 15 s.
    fileParallelism: false,
    testTimeout: 120_000,
    hookTimeout: 120_000,
  },
});
