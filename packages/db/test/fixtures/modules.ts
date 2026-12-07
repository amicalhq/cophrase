// SPDX-License-Identifier: AGPL-3.0-only

import { fileURLToPath } from 'node:url';
import type { MigrationModule } from '../../src/migrations.ts';

export const moduleA: MigrationModule = {
  id: 'module-a',
  migrationsFolder: fileURLToPath(new URL('./module-a/migrations', import.meta.url)),
};

export const moduleB: MigrationModule = {
  id: 'module-b',
  migrationsFolder: fileURLToPath(new URL('./module-b/migrations', import.meta.url)),
  requires: ['module-a'],
};
