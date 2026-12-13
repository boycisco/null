import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    environment: 'node',
    passWithNoTests: false,
    // Database integration tests share a single Postgres instance.
    // Parallel test files collide on shared users/wallet addresses.
    // Every integration suite runs sequentially against the same DB.
    fileParallelism: false,
  },
});