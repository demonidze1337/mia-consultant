import { defineConfig } from 'vitest/config';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  resolve: {
    alias: {
      '@mia/core': path.resolve(__dirname, 'packages/core/src/index.ts'),
      '@mia/integrations': path.resolve(__dirname, 'packages/integrations/src/index.ts'),
      '@mia/channels': path.resolve(__dirname, 'packages/channels/src/index.ts'),
    },
  },
  test: {
    environment: 'node',
    include: ['packages/*/src/**/*.test.ts', 'packages/*/tests/**/*.test.ts', 'apps/*/src/**/*.test.ts', 'apps/*/tests/**/*.test.ts'],
    testTimeout: 15000,
  },
});
