import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    testTimeout: 15000,
    hookTimeout: 30000,
    // PR-E: a temp folder for the FreeSWITCH writer lock (see the file).
    setupFiles: ['./src/__tests__/setup/writerLockDir.js'],
    // Run integration tests sequentially to avoid DB race conditions
    pool: 'forks',
    poolOptions: { forks: { singleFork: true } },
    coverage: {
      provider: 'v8',
      reporter: ['text', 'html'],
      include: ['src/controllers/**', 'src/middleware/**', 'src/routes/**'],
      exclude: ['src/__tests__/**'],
    },
  },
});
