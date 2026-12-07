// SPDX-License-Identifier: AGPL-3.0-only

import { defineConfig } from '@playwright/test';

// Each test launches its own app with a fresh userData directory. Electron instances are
// heavy, so tests run one at a time.
export default defineConfig({
  testDir: './e2e',
  outputDir: './test-results/artifacts',
  fullyParallel: false,
  workers: 1,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  timeout: 90_000,
  expect: { timeout: 15_000 },
  reporter: [['list']],
  use: { trace: 'retain-on-failure' },
});
