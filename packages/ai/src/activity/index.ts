// SPDX-License-Identifier: AGPL-3.0-only

// The read-only Activity log: runs joined with the commands they issued and the threads they touched.
// This folder's part of the `ai` module (see ../contribution.ts); add commands, entities, jobs
// and routes here, not in module.ts.
import type { AiPart } from '../contribution.ts';
import { activityRoutes } from './routes.ts';

export const activityPart: AiPart = () => ({
  routes: activityRoutes(),
});

export {
  activityEntries,
  assertReadableThread,
  listActivity,
  runDetail,
  type ActivityFilter,
} from './read.ts';
export { teachTarget, type TeachTarget } from './teach.ts';
