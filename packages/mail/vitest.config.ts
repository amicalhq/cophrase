// SPDX-License-Identifier: AGPL-3.0-only

import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts', 'src/**/*.test.ts'],
    testTimeout: 60_000,
    hookTimeout: 60_000,
    // Each PGlite-backed file peaks near 1.6 GB; one worker keeps the suite under the 2 GB machine budget.
    // `TEST_WORKERS` raises it on a machine with memory to spare (about 1.5 GB per worker).
    maxWorkers: Number(process.env.TEST_WORKERS) || 1,
  },
});
