// SPDX-License-Identifier: AGPL-3.0-only

// Embedded deployment helpers: what the local-data backup covers and the post-restore hooks.
import {
  CORE_LOCAL_ONLY_TABLES,
  type DataRecovery,
  type Database,
  type LocalTableRef,
} from '@cophrase/db';
import { orderServerModules } from './server.ts';
import type { ServerModule } from './module.ts';

/** Core's local-only tables, then every module's, in module (dependency) order. */
export function localDataTables(modules: readonly ServerModule[]): LocalTableRef[] {
  return [
    ...CORE_LOCAL_ONLY_TABLES,
    ...orderServerModules(modules, 'embedded').flatMap((module) => module.localData?.tables ?? []),
  ];
}

/** Runs every module's `localData.afterRestore` hook, in module order. */
export async function runAfterRestore(
  modules: readonly ServerModule[],
  db: Database,
  recovery: DataRecovery,
): Promise<void> {
  for (const module of orderServerModules(modules, 'embedded')) {
    await module.localData?.afterRestore?.({ db, recovery });
  }
}
