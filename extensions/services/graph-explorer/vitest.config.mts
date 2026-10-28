import { resolve } from 'node:path';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['extensions/services/graph-explorer/test/**/*.spec.ts'],
    environment: 'node',
    root: resolve(__dirname, '../../..'),
    testTimeout: 120_000,
    hookTimeout: 120_000,
  },
});
