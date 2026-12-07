// SPDX-License-Identifier: AGPL-3.0-only

// The e2e status diagnostics count each module's applied migrations; a module with none (no
// journal table, e.g. one that only adds jobs and hooks) must count 0 instead of failing the call.
import { createTestPglite } from '@cophrase/db/testing';
import { describe, expect, it } from 'vitest';
import { migrationCounts } from './diagnostics.ts';

describe('migrationCounts', () => {
  it('counts applied migrations and answers 0 for a module without a journal', async () => {
    const handle = await createTestPglite();
    try {
      const counts = await migrationCounts(handle.db, ['core', 'calendar-invites']);
      expect(counts.core).toBeGreaterThan(0);
      expect(counts['calendar-invites']).toBe(0);
    } finally {
      await handle.close();
    }
    // A fresh PGlite with every migration, like the database packages' tests (60 s budget).
  }, 60_000);
});
