import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: false,
    environment: 'node',
    include: ['tests/**/*.test.ts', 'infra/test/**/*.test.ts'],
    testTimeout: 30000,
  },
});
