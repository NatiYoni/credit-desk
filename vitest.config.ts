import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      // Process entry points. The cluster smoke test and drills run them.
      exclude: ['src/api.ts', 'src/worker.ts', 'src/lifecycle.ts'],
      thresholds: { lines: 90, statements: 90, functions: 90, branches: 80 },
    },
    projects: [
      { test: { name: 'unit', include: ['test/unit/**/*.test.ts'] } },
      {
        test: {
          name: 'integration',
          include: ['test/integration/**/*.test.ts', 'test/hardening/**/*.test.ts'],
          globalSetup: ['test/integration/mysql.ts'],
          testTimeout: 20_000,
          hookTimeout: 60_000,
        },
      },
    ],
  },
});
