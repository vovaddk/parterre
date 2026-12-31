import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: 'tests/e2e',
  // Starts a database and the built site for this run only. Run "npm run build" first.
  globalSetup: './tests/e2e/setup.ts',
  fullyParallel: true,
  workers: process.env.CI ? 2 : 3,
  forbidOnly: !!process.env.CI,
  retries: 0,
  timeout: process.env.CI ? 90_000 : 45_000,
  expect: { timeout: process.env.CI ? 15_000 : 8_000 },
  reporter: process.env.CI ? [['list'], ['html', { open: 'never' }]] : 'line',
  use: { baseURL: process.env.E2E_URL, trace: 'retain-on-failure', locale: 'en-GB', viewport: { width: 1280, height: 850 } },
});
