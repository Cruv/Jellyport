import { configDefaults, defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';
export default defineConfig({
  plugins: [react()],
  test: {
    include: ['tests-ts/**/*.test.ts', 'frontend/src/**/*.test.tsx'],
    exclude: [
      ...configDefaults.exclude,
      'tests-ts/startup.test.ts', // until task 3.2
      'tests-ts/dev-proxy.test.ts', // until task 3.2
      'tests-ts/ci-runtime.test.ts', // until task 4.5
      'frontend/src/AuthScreen.test.tsx', // until task 4.1
    ],
    // Nothing a test does leaves this machine, and a test that tries fails.
    setupFiles: ['tests-ts/fixtures/no-outside-setup.ts'],
    globalSetup: ['tests-ts/fixtures/no-outside-run.ts'],
    testTimeout: 15000,
    hookTimeout: 15000,
  },
});
