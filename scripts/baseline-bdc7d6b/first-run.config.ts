import { defineConfig } from '@playwright/test';
import profiles from './playwright.config';

const baseline = process.env.FIRST_RUN_BASELINE === '1';
export default defineConfig({
  ...profiles,
  testDir: baseline ? '.' : '../../e2e',
  testMatch: baseline ? 'media-admin-first-run-baseline.spec.ts' : 'media-admin-first-run.spec.ts',
  outputDir: baseline ? './results' : '../../build/first-run-results',
});
