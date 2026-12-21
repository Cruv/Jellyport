import { defineConfig, devices } from '@playwright/test';
export default defineConfig({
  testDir: '.',
  testMatch: 'media-admin-plan-baseline.spec.ts',
  outputDir: './results',
  retries: 0,
  workers: 1,
  timeout: 90000,
  expect: { timeout: 15000 },
  reporter: 'list',
  use: { serviceWorkers: 'block', screenshot: 'off', trace: 'off' },
  projects: [
    { name: 'desktop', use: { browserName: 'chromium', viewport: { width: 1440, height: 1000 } } },
    { name: 'mobile', use: { browserName: 'chromium', viewport: { width: 400, height: 844 } } },
    { name: 'iphone-portrait', use: { ...devices['iPhone 16 Pro Max'], browserName: 'webkit' } },
    {
      name: 'iphone-landscape',
      use: { ...devices['iPhone 16 Pro Max landscape'], browserName: 'webkit' },
    },
  ],
});
