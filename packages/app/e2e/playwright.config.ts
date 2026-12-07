// SPDX-License-Identifier: AGPL-3.0-only

import { defineConfig, devices } from '@playwright/test';

// `E2E_PORT` lets parallel checkouts run their own dev page instead of reusing another's.
const PORT = Number(process.env.E2E_PORT ?? 5189);

export default defineConfig({
  testDir: '.',
  outputDir: './test-results/artifacts',
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  reporter: [['list']],
  use: {
    baseURL: `http://localhost:${PORT}`,
    trace: 'retain-on-failure',
    colorScheme: 'light',
    reducedMotion: 'reduce',
  },
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'], viewport: { width: 1280, height: 800 } },
    },
  ],
  webServer: {
    command: `pnpm exec vite dev/ --port ${PORT} --strictPort`,
    url: `http://localhost:${PORT}`,
    cwd: '..',
    reuseExistingServer: !process.env.CI,
    // The API is intercepted in tests; this URL is never actually reached.
    env: { VITE_API_URL: 'http://localhost:4400' },
  },
});
