// SPDX-License-Identifier: AGPL-3.0-only

// Activity endpoints (read-only):
//
// - `GET /v1/ai/activity?threadId=&ruleId=&state=&cursor=&limit=` → `ActivityPage`
// - `GET /v1/ai/threads/:id/activity?cursor=&limit=` → `ActivityPage` for one readable thread
// - `GET /v1/ai/runs/:id` → `ActivityRunDetail`
//
// Every answer holds only the caller's runs; another user's run, or a thread the caller cannot
// read, answers 404 exactly like a missing one.
import { ActivityQuery, type ActivityPage, type ActivityRunDetail } from '@cophrase/contracts';
import { idSchema } from '@cophrase/ids';
import { badRequestFromZod, ServerError, type ModuleApi } from '@cophrase/server';
import { z } from 'zod';
import { listActivity, runDetail } from './read.ts';

const RunParams = z.object({ id: idSchema('run') });
const ThreadParams = z.object({ id: idSchema('thr') });
const ThreadQuery = ActivityQuery.omit({ threadId: true });

export function activityRoutes() {
  return (api: ModuleApi) => {
    api.fastify.get(
      '/v1/ai/activity',
      { config: { apiScope: 'read', summary: 'AI activity' } },
      async (request): Promise<ActivityPage> => {
        const ctx = api.context(request);
        const query = ActivityQuery.safeParse(request.query);
        if (!query.success) throw badRequestFromZod(query.error, 'Invalid activity query');
        return listActivity(api.db, ctx, query.data);
      },
    );

    api.fastify.get(
      '/v1/ai/threads/:id/activity',
      { config: { apiScope: 'read', summary: 'AI activity on a thread' } },
      async (request): Promise<ActivityPage> => {
        const ctx = api.context(request);
        const params = ThreadParams.safeParse(request.params);
        // A malformed id is as missing as an unknown one.
        if (!params.success) throw new ServerError('not_found', 'Thread not found');
        const query = ThreadQuery.safeParse(request.query);
        if (!query.success) throw badRequestFromZod(query.error, 'Invalid activity query');
        return listActivity(api.db, ctx, { ...query.data, threadId: params.data.id });
      },
    );

    api.fastify.get(
      '/v1/ai/runs/:id',
      { config: { apiScope: 'read', summary: 'One AI run' } },
      async (request): Promise<ActivityRunDetail> => {
        const ctx = api.context(request);
        const params = RunParams.safeParse(request.params);
        if (!params.success) throw new ServerError('not_found', 'No such run');
        const detail = await runDetail(api.db, ctx, params.data.id);
        if (!detail) throw new ServerError('not_found', 'No such run');
        return detail;
      },
    );
  };
}
