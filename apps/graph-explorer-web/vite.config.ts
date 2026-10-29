import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

/**
 * The production app is served by the graph-explorer launcher (static files + a GET-only `/api` proxy), so the
 * build output is a plain hashed-asset SPA with root-relative URLs and nothing fetched from a CDN. The dev proxy
 * targets the launcher's default loopback port; it exists only for `vite` dev sessions.
 */
export default defineConfig({
  root: __dirname,
  plugins: [react()],
  server: {
    host: '127.0.0.1',
    proxy: { '/api': 'http://127.0.0.1:3199' },
  },
  build: { outDir: 'dist', emptyOutDir: true, sourcemap: false, target: 'es2022' },
});
