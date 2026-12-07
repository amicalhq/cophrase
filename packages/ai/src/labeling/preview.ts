// SPDX-License-Identifier: AGPL-3.0-only

// `GET /v1/ai/labels/:id/preview?limit=20`: the caller's recent mail (their own mailboxes only)
// classified for one AI label, cache first, so the label editor shows `p` per message with
// tick/cross (which call `ai.label.teach`). Calls are `preview` usage: checked against the daily
// ceilings and recorded. One run per preview. When the first call cannot be made (AI paused, a
// ceiling, not configured) the request fails with the reason; a later failure marks the rest
// `failed`.
import { LabelPreviewQuery, type LabelPreview, type LabelResult } from '@cophrase/contracts';
import { idSchema, type Id } from '@cophrase/ids';
import { ServerError, badRequestFromZod, type ModuleApi } from '@cophrase/server';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import type { AiDeps } from '../contribution.ts';
import { AiRuntimeError } from '../runtime/errors.ts';
import { aiConfigured, askLabels, classifyModelKey, labelResults } from './ask.ts';
import { directionSql, visibleAiLabel } from './backfill.ts';
import { loadMessageFacts, rowsOf } from './facts.ts';
import { createRun } from '../runs/index.ts';
import { classifyOnce, finishRun } from './runs.ts';

const Params = z.object({ id: idSchema('lbl') });

export function previewRoutes(deps: AiDeps) {
  return (api: ModuleApi) => {
    api.fastify.get(
      '/v1/ai/labels/:id/preview',
      { config: { apiScope: ['settings', 'read'], summary: 'Preview an AI label on recent mail' } },
      async (request): Promise<LabelPreview> => {
        const ctx = api.context(request);
        const params = Params.safeParse(request.params);
        if (!params.success) throw new ServerError('not_found', 'Label not found');
        const query = LabelPreviewQuery.safeParse(request.query ?? {});
        if (!query.success) throw badRequestFromZod(query.error, 'Invalid preview query');
        const db = api.db;
        const label = await visibleAiLabel(db, ctx, params.data.id);
        const ids = rowsOf<{ id: Id<'msg'> }>(
          await db.execute(sql`
          select m.id from mail.messages m join mail.mailboxes b on b.id = m.mailbox_id
           where m.organization_id = ${ctx.organizationId}
             and b.owner_type = 'user' and b.owner_user_id = ${ctx.userId} and b.status <> 'removing'
             and m.deleted_at is null and not m.draft and m.thread_id is not null
             and not exists (select 1 from mail.message_labels hl join mail.labels hll on hll.id = hl.label_id
               where hl.message_id = m.id and hll.system_id in ('spam', 'trash'))
             and ${directionSql(label.definition.appliesTo)}
           order by m.internal_date desc, m.id desc
           limit ${query.data.limit}`),
        ).map((row) => row.id);

        const now = () => new Date(deps.now());
        const cacheModel = await classifyModelKey(deps, ctx);
        if (!(await aiConfigured(deps, ctx))) {
          throw new ServerError('capability_unavailable', 'AI is not set up', {
            code: 'not_configured',
          });
        }
        const { run } = await createRun(db, ctx, { initiator: 'user', tier: 'classify' }, now());
        const items: LabelPreview['items'] = [];
        const results: LabelResult[] = [];
        let failure: string | undefined;
        for (const messageId of ids) {
          const loaded = await loadMessageFacts(db, ctx.organizationId, messageId);
          if (!loaded.ok || loaded.facts.ownerUserId !== ctx.userId) continue;
          const { facts } = loaded;
          const base = {
            messageId,
            threadId: facts.row.threadId!,
            from: facts.row.addresses.from?.email ?? '',
            subject: facts.row.subject,
          };
          if (failure) {
            items.push({ ...base, p: null, status: 'failed' });
            continue;
          }
          try {
            const { step } = await classifyOnce(
              db,
              run,
              messageId,
              () =>
                askLabels(
                  deps,
                  {
                    organizationId: ctx.organizationId,
                    userId: ctx.userId,
                    deployment: ctx.deployment,
                    runId: run.id,
                    kind: 'preview',
                    notifyChanges: (organizationId, seq) =>
                      api.fastify.cophrase.events.notifyChanges(organizationId, seq),
                  },
                  facts,
                  [label],
                  { useCache: true, cacheModel },
                ),
              now,
            );
            const [result] = labelResults(step, [label], facts.row.threadId);
            if (result) results.push({ ...result, applied: false });
            items.push({
              ...base,
              p: result?.p ?? null,
              status:
                !result || result.p === null
                  ? 'failed'
                  : result.status === 'cached'
                    ? 'cached'
                    : 'ok',
            });
          } catch (error) {
            const code = error instanceof AiRuntimeError ? error.code : 'provider_error';
            if (items.length === 0) {
              await finishRun(db, run, { state: 'failed', errorCode: code, now: now() });
              throw new ServerError(
                code === 'not_configured' || code === 'consent_required'
                  ? 'capability_unavailable'
                  : 'conflict',
                'AI cannot label right now',
                {
                  code,
                  ...(error instanceof AiRuntimeError && error.reason
                    ? { reason: error.reason }
                    : {}),
                },
              );
            }
            failure = code;
            items.push({ ...base, p: null, status: 'failed' });
          }
        }
        await finishRun(db, run, {
          state: failure ? 'failed' : 'succeeded',
          errorCode: failure ?? null,
          labelResults: results,
          now: now(),
        });
        return { labelId: label.id, items };
      },
    );
  };
}
