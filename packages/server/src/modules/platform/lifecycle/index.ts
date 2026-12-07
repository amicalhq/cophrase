// SPDX-License-Identifier: AGPL-3.0-only

// The platform module's archive export and import (`dataLifecycle`).
import { tableLifecycle } from '../../../archive/tables.ts';
import { PLATFORM_TABLES } from './tables.ts';

export const platformArchiveLifecycle = tableLifecycle(PLATFORM_TABLES);
