import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    pool: 'threads',
    include: ['tests/**/*.test.ts'],
    restoreMocks: true,
    clearMocks: true,
    // Individual tests stay on a tight budget; only the setup hooks are wider.
    // Each integration file creates a database and applies 21 migrations, which
    // legitimately exceeds 10s on a cold Windows filesystem.
    testTimeout: 10_000,
    hookTimeout: 30_000,
    coverage: {
      provider: 'v8',
      reporter: ['text', 'lcov'],
      include: ['src/**/*.ts'],
      exclude: ['src/index.ts', 'src/types/**'],
    },
  },
});
