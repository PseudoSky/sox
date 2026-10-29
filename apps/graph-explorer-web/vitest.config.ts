import { defineConfig } from 'vitest/config';

export default defineConfig({
  root: __dirname,
  test: {
    include: ['src/**/*.spec.ts', 'src/**/*.spec.tsx'],
    environment: 'jsdom',
    globals: false,
    setupFiles: ['src/test/setup.ts'],
    passWithNoTests: false,
    testTimeout: 20000,
    hookTimeout: 20000,
    reporters: ['default', 'json'],
    outputFile: { json: 'test-results/vitest.json' },
  },
});
