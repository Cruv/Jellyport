import { configDefaults, defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';
export default defineConfig({
  plugins: [react()],
  test: {
    include: ['tests-ts/**/*.test.ts', 'frontend/src/**/*.test.tsx'],
    exclude: [
      ...configDefaults.exclude,
      'tests-ts/reset-auth.test.ts', // until task 2.8
      'tests-ts/backup-verification.test.ts', // until task 2.8
      'tests-ts/source-snapshots.test.ts', // until task 1.4
      'tests-ts/destination-catalogs.test.ts', // until task 1.4
      'tests-ts/jellyfin-backup-schedule.test.ts', // until task 1.4
      'tests-ts/setup-discord.test.ts', // until task 1.5
      'tests-ts/auth.test.ts', // until task 1.6
      'tests-ts/auth-http.test.ts', // until task 1.6
      'tests-ts/security-auth.test.ts', // until task 1.6
      'tests-ts/setup-paths.test.ts', // until task 2.4
      'tests-ts/startup.test.ts', // until task 3.2
      'tests-ts/dev-proxy.test.ts', // until task 3.2
      'tests-ts/ci-runtime.test.ts', // until task 4.5
      'frontend/src/AuthScreen.test.tsx', // until task 4.1
    ],
    testTimeout: 15000,
    hookTimeout: 15000,
  },
});
