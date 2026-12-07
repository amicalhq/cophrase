// SPDX-License-Identifier: AGPL-3.0-only

// `mail.message.set_app_labels` (internal): the labeling pass writes app-label memberships per
// message through the in-process runner (filter labels as `rule`, AI labels as `ai` with the run
// and confidence). Only `ModuleApi.runCommand` can issue it: `POST /v1/commands` does not know
// the type, and the handler refuses a context without provenance too. Memberships are local
// (no write-back op), recorded next to `app_label_assignments` rows, the touched threads are
// recomputed (thread labels, label counts, the feed), and effects are stored so
// `mail.command.undo` reverts it like any label change.
import { organizationScope } from '@cophrase/db';
import { MAIL_COMMANDS, SetAppLabelsPayload, type TriageResult } from '@cophrase/contracts';
import { ServerError, defineCommand } from '@cophrase/server';
import { eq, inArray } from 'drizzle-orm';
import { accessibleMailboxes } from '../access.ts';
import { ChangeBuffer } from '../change-buffer.ts';
import { labels, messages } from '../schema.ts';
import { loadAppLabels, TriageRun, type Skipped } from '../triage/run.ts';

export const setAppLabels = defineCommand({
  type: MAIL_COMMANDS.setAppLabels,
  apiScope: 'triage',
  payload: SetAppLabelsPayload,
  internalOnly: true,
  async handle(ctx, payload, tx): Promise<TriageResult> {
    if (!ctx.internal) {
      throw new ServerError('forbidden', 'App labels are set by the labeling pass only');
    }
    const runOrigin = payload.runId ? `run:${payload.runId}` : null;
    const hasAi = payload.messages.some((message) =>
      message.add.some((entry) => entry.assignedBy === 'ai'),
    );
    // AI provenance names the run that issued the command, never another one.
    if ((hasAi || payload.runId) && ctx.internal.origin !== runOrigin) {
      throw new ServerError('forbidden', 'The run id must be the command origin’s run', {
        runId: payload.runId ?? null,
      });
    }

    const labelIds = [
      ...new Set(
        payload.messages.flatMap((message) => [
          ...message.add.map((entry) => entry.labelId),
          ...message.remove,
        ]),
      ),
    ];
    const appLabels = await loadAppLabels(tx, ctx.organizationId, ctx.userId);
    const unknown = labelIds.filter((id) => !appLabels.has(id));
    if (unknown.length > 0) {
      // Provider labels are never written by the labeling pass.
      const provider = await tx
        .select({ id: labels.id })
        .from(labels)
        .where(
          organizationScope(ctx.organizationId).where(
            labels,
            eq(labels.source, 'provider'),
            inArray(labels.id, unknown),
          ),
        );
      if (provider.length > 0) {
        throw new ServerError('forbidden', 'Provider labels cannot be set as app labels', {
          labelIds: provider.map((row) => row.id),
        });
      }
    }
    // A label deleted since the run decided (or another user's): skipped as `not_found`, not fatal.
    const missing = new Set(unknown);

    // The user's readable, live messages; drafts take no app labels.
    const wanted = [...new Set(payload.messages.map((message) => message.messageId))];
    const readable = new Set((await accessibleMailboxes(ctx, tx)).map((mailbox) => mailbox.id));
    const rows = await tx
      .select({ id: messages.id, mailboxId: messages.mailboxId, draft: messages.draft })
      .from(messages)
      .where(organizationScope(ctx.organizationId).where(messages, inArray(messages.id, wanted)));
    const usable = new Set(
      rows.filter((row) => readable.has(row.mailboxId) && !row.draft).map((row) => row.id),
    );
    const skipped: Skipped[] = wanted
      .filter((id) => !usable.has(id))
      .map((id) => ({ id, reason: 'not_found' }));
    for (const id of missing) skipped.push({ id, reason: 'not_found' });

    const now = new Date();
    const changes = new ChangeBuffer(ctx.organizationId, ctx.actor);
    const run = new TriageRun(tx, {
      organizationId: ctx.organizationId,
      userId: ctx.userId,
      commandId: ctx.commandId,
      runId: payload.runId ?? null,
      commandAt: now,
      dueAt: now,
      changes,
    });
    await run.lock({ messageIds: [...usable] });
    let changed = 0;
    for (const message of payload.messages) {
      const state = run.messages.get(message.messageId);
      if (!state || !usable.has(message.messageId)) continue;
      if (!state.row.threadId) {
        skipped.push({ id: message.messageId, reason: 'not_found' });
        continue;
      }
      for (const entry of message.add) {
        if (missing.has(entry.labelId)) continue;
        const applied = await run.stage(
          { type: 'label', messageId: message.messageId, labelId: entry.labelId, present: true },
          {
            assignedBy: entry.assignedBy,
            runId: payload.runId ?? null,
            confidence: entry.confidence ?? null,
          },
        );
        if (applied) changed += 1;
      }
      for (const labelId of message.remove) {
        if (missing.has(labelId)) continue;
        const removed = await run.stage({
          type: 'label',
          messageId: message.messageId,
          labelId,
          present: false,
        });
        if (removed) changed += 1;
      }
    }
    await run.finish();
    // Refused by the privacy invariant: reported, so the labeling pass can tell it from a no-op.
    for (const refused of run.refused) skipped.push({ id: refused.messageId, reason: 'forbidden' });
    // The server appends these with the command id (and the internal change actor).
    changes.drainTo(ctx.recordChange);
    return { affected: changed, skipped: dedupe(skipped) };
  },
});

function dedupe(skipped: Skipped[]): Skipped[] {
  const seen = new Set<string>();
  return skipped.filter((entry) => !seen.has(entry.id) && seen.add(entry.id));
}
