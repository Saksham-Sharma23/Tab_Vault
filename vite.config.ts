// vitest/config re-exports Vite's defineConfig with the `test` key typed.
import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';
import { crx } from '@crxjs/vite-plugin';
import { fileURLToPath, URL } from 'node:url';
import manifest from './manifest.config.ts';

export default defineConfig({
  plugins: [react(), crx({ manifest })],
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
  build: {
    rollupOptions: {
      input: {
        // The dashboard is reached through chrome.tabs.create rather than an
        // action/options manifest key, so CRXJS needs it declared to emit it.
        dashboard: 'src/ui/dashboard/index.html',
        sidepanel: 'src/ui/sidepanel/index.html',
        // Restored tabs navigate here directly, so it must be emitted as its own entry.
        parked: 'src/ui/parked/index.html',
      },
    },
  },
  server: {
    port: 5174,
    strictPort: true,
  },
  test: {
    globals: true,
    environment: 'node',
    include: ['src/**/*.test.{ts,tsx}'],
  },
});
