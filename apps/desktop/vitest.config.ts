// SPDX-License-Identifier: AGPL-3.0-only

import { defineConfig } from 'vitest/config';

// Unit tests of the internal port protocols; e2e/ holds the Playwright suite.
export default defineConfig({
  test: { include: ['src/**/*.test.ts', 'build/**/*.test.ts'] },
});
