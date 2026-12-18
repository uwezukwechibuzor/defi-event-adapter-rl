import { defineConfig } from 'vitest/config';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  cacheDir: process.env['VITEST_CACHE_DIR'] ?? 'node_modules/.vite',
  resolve: {
    alias: {
      '@adapter': path.resolve(__dirname, process.env['ADAPTER_PATH'] ?? 'src/adapter.ts'),
    },
  },
  test: {
    testTimeout: 5000,
    pool: 'forks',
    coverage: {
      provider: 'v8',
      include: ['src/**'],
      exclude: ['src/mock-rpc.ts', 'src/index.ts', 'src/types.ts'],
      thresholds: {
        lines: 95,
        branches: 95,
        functions: 95,
        statements: 95,
      },
    },
  },
});
