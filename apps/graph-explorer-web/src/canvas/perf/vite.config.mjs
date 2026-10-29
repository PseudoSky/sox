// Scratch build for the tier-P harness: the output goes to a directory the caller names (never `dist/`).
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

const here = dirname(fileURLToPath(import.meta.url));
export default defineConfig({
  root: here,
  plugins: [react()],
  build: { outDir: process.env.GX_PERF_OUT ?? resolve(here, 'out/build'), emptyOutDir: true, sourcemap: false, target: 'es2022', minify: true },
  server: { fs: { allow: [resolve(here, '../../..')] } },
});
