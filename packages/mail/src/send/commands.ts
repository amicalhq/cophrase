// SPDX-License-Identifier: AGPL-3.0-only

// Send commands (`mail.draft.send`, `mail.draft.unsend`) and `mail.thread.set_reminder`.
//
// `mail.draft.send` queues the draft: `state = queued` with `send_at` at the end of the undo
// window (`compose.undoSendSeconds`) or at the scheduled time, and makes sure the mailbox's send
// job runs then. Nothing reaches the provider here. `mail.draft.unsend` takes the same row lock
// the send job's claim takes, so it either finds the draft still `queued` (also after `send_at`
// passed but before a claim) and returns it to editing, or finds it claimed and answers
// `too_late`; the two never both win.
import { organizationScope } from '@cophrase/db';
import {
  COMPOSE_COMMANDS,
  MAIL_COMMANDS,
  SendDraftPayload,
  SetReminderPayload,
  UnsendDraftPayload,
  type SendDraftResult,
  type UnsendDraftResult,
} from '@cophrase/contracts';
import type { Transaction, ScopeOrganizationId } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import { createMessageId } from '@cophrase/mail-providers';
import { ServerError, defineCommand, type CommandDefinition } from '@cophrase/server';
import { and, eq, isNull } from 'drizzle-orm';
import { accessibleMailboxes } from '../access.ts';
import { guardSend, restoreSend, sendAttemptOf, sendAuthorized } from '../access-hooks.ts';
import { lockDraft } from '../drafts/rows.ts';
import { aiProvenance } from '../ai-provenance.ts';
import { ChangeBuffer } from '../change-buffer.ts';
import type { ComposeDeps } from '../compose.ts';
import { latestMessageOf, writeReminder } from '../followup/reminder.ts';
import { toThreadState } from '../mappers.ts';
import type { DraftRow } from '../quote/load.ts';
import { drafts, mailboxes, threadStates, threads } from '../schema.ts';
import { readUserSetting } from '../views.ts';
import { bumpRevision, providerContentPending } from '../drafts/index.ts';
import { recipientProblem } from './message.ts';
import { draftChange, ensureSendJobTx } from './state.ts';
import { draftMirrors } from '../drafts/rows.ts';

/** The caller's live draft, row-locked (the send job's claim takes the same lock), or null. */
export async function lockOwnDraft(
  tx: Transaction,
  ctx: { userId: Id<'usr'>; organizationId: ScopeOrganizationId },
  id: Id<'drf'>,
): Promise<DraftRow | null> {
  const [row] = await tx
    .select()
    .from(drafts)
    .where(
      organizationScope(ctx.organizationId).where(
        drafts,
        eq(drafts.id, id),
        eq(drafts.userId, ctx.userId),
        isNull(drafts.discardedAt),
      ),
    )
    .for('update');
  return row ?? null;
}

export function sendCommands(deps: ComposeDeps): CommandDefinition[] {
  const send = defineCommand({
    type: COMPOSE_COMMANDS.sendDraft,
    apiScope: 'send',
    payload: SendDraftPayload,
    // With `expectedRevision`, the draft is sent only while its content is still that revision
    // (`edited_revision`): exactly what a composer showed or a user approved. Compared under the
    // row lock, so an edit either commits first and is refused here, or waits and unsends.
    supportsExpectedRevision: true,
    async handle(ctx, payload, tx): Promise<SendDraftResult> {
      // The author's own draft, or someone else's a registered send authorizer lets the caller
      // send (none without a module that registers one). Hooks see this command's options.
      const options = payload.options ?? null;
      let allowed = false;
      let draft = await lockOwnDraft(tx, ctx, payload.id);
      if (!draft) {
        const other = await lockDraft(tx, { organizationId: ctx.organizationId }, payload.id);
        if (other && other.discardedAt === null) {
          allowed = await sendAuthorized(tx, sendAttemptOf(ctx, other, options));
          if (allowed) draft = other;
        }
      }
      if (!draft) throw new ServerError('not_found', 'Draft not found', { id: payload.id });
      if (ctx.expectedRevision !== undefined && ctx.expectedRevision !== draft.editedRevision) {
        throw new ServerError('revision_mismatch', 'The draft changed', {
          expectedRevision: ctx.expectedRevision,
          editedRevision: draft.editedRevision,
        });
      }
      if (draft.state !== 'editing' && draft.state !== 'failed') {
        throw new ServerError('conflict', 'Draft is already queued or sent', {
          state: draft.state,
        });
      }
      // The row holds only the provider's metadata until a client opens it: nobody has seen this
      // content, and a send built from the row would be empty. The refusal makes the client load it.
      if (providerContentPending(draft)) {
        throw new ServerError('revision_mismatch', 'The draft changed', {
          editedRevision: draft.editedRevision,
        });
      }
      const readable = allowed ? [] : await accessibleMailboxes(ctx, tx, { right: 'send' });
      if (!allowed && !readable.some((mailbox) => mailbox.id === draft.mailboxId)) {
        // The caller's own draft on a mailbox they may not send from: sendable when a registered
        // send authorizer allows it.
        allowed = await sendAuthorized(tx, sendAttemptOf(ctx, draft, options));
        if (!allowed) {
          throw new ServerError('not_found', 'Mailbox not found', { mailboxId: draft.mailboxId });
        }
      }
      const [mailbox] = await tx
        .select({ capabilities: mailboxes.capabilities, address: mailboxes.address })
        .from(mailboxes)
        .where(
          organizationScope(ctx.organizationId).where(mailboxes, eq(mailboxes.id, draft.mailboxId)),
        );
      if (mailbox?.capabilities.send === false) {
        throw new ServerError('capability_unavailable', 'This account cannot send yet', {
          reason: 'send_not_allowed',
        });
      }
      const problem = recipientProblem(draft);
      if (problem) {
        throw new ServerError('bad_request', problem, { reason: 'invalid_recipient' });
      }
      const now = deps.now();
      let sendAt: Date;
      if (payload.sendAt) {
        // A time already passed sends now (the client's clock may run behind).
        sendAt = new Date(Math.max(Date.parse(payload.sendAt), now));
      } else {
        const compose = await readUserSetting(tx, ctx, 'compose');
        sendAt = new Date(now + compose.undoSendSeconds * 1000);
      }
      const remindAt = payload.remind ? new Date(payload.remind.at) : null;
      if (remindAt && remindAt.getTime() <= sendAt.getTime()) {
        throw new ServerError('bad_request', 'The reminder must come after the send');
      }
      // "Send again" after `outcome_unknown`: the earlier attempt may have gone out under this
      // Message-ID and provider draft. The retry is a new message: a new Message-ID and no link
      // to the old provider draft, so recovery can never mistake the earlier copy for this one.
      const fresh =
        draft.state === 'failed' && draft.failureCode === 'outcome_unknown'
          ? {
              rfcMessageId: createMessageId(
                draft.fromAddress?.email ?? mailbox!.address,
                deps.now(),
              ),
              providerDraftId: null,
              providerRef: null,
              providerVersion: null,
              pushedRevision: null,
              providerSync: 'pending' as const,
            }
          : {};
      // Registered send guards may refuse the send (none without a module that registers one).
      await guardSend(tx, sendAttemptOf(ctx, draft, options));
      const [row] = await tx
        .update(drafts)
        .set({
          // A state change, not an edit (`pushed_revision` follows); a fresh identity after.
          ...bumpRevision(),
          ...fresh,
          state: 'queued',
          sendAt,
          scheduled: payload.sendAt !== undefined,
          // Credited as the sender at the `sent` point (a send authorizer may let the caller
          // send someone else's draft).
          sendRequestedBy: ctx.userId,
          // Kept for the hooks of this send's later paths: undo, and the send job.
          sendOptions: options,
          remindAt,
          sendStartedAt: null,
          sendLeaseToken: null,
          sendAttempts: 0,
          retryAt: null,
          lastErrorCode: null,
          failureCode: null,
          failedAt: null,
        })
        .where(organizationScope(ctx).where(drafts, eq(drafts.id, draft.id)))
        .returning();
      const queued = await draftChange(tx, row!);
      ctx.recordChange(queued);
      for (const copy of await draftMirrors(tx, row!, queued)) ctx.recordChange(copy);
      await ensureSendJobTx(
        tx,
        { id: draft.mailboxId, organizationId: ctx.organizationId },
        sendAt,
      );
      return {
        draftId: draft.id,
        state: 'queued',
        sendAt: sendAt.toISOString(),
        scheduled: row!.scheduled,
      };
    },
  });

  const unsend = defineCommand({
    type: COMPOSE_COMMANDS.unsendDraft,
    apiScope: 'send',
    payload: UnsendDraftPayload,
    async handle(ctx, payload, tx): Promise<UnsendDraftResult> {
      const draft = await lockOwnDraft(tx, ctx, payload.id);
      // Under the row lock: a claim either committed `sending` before us, or waits for us and
      // then finds the draft no longer `queued`.
      if (!draft || draft.state !== 'queued') {
        return { outcome: 'too_late', state: draft?.state ?? null };
      }
      // A calendar reply (iMIP) never returns to editing: it is not a composer draft.
      if (draft.icalEvent) {
        throw new ServerError('conflict', 'A calendar reply cannot be edited', {
          id: payload.id,
          reason: 'calendar_reply',
        });
      }
      const [row] = await tx
        .update(drafts)
        .set({
          state: 'editing',
          sendAt: null,
          scheduled: false,
          retryAt: null,
          lastErrorCode: null,
          sendAttempts: 0,
          sendOptions: null,
          ...bumpRevision(),
        })
        .where(
          organizationScope(ctx).where(
            drafts,
            and(eq(drafts.id, draft.id), eq(drafts.state, 'queued')),
          ),
        )
        .returning();
      // With the options stored when it was queued (read under the lock, before the update).
      await restoreSend(tx, sendAttemptOf(ctx, draft, 'stored'));
      const change = await draftChange(tx, row!);
      ctx.recordChange(change);
      for (const copy of await draftMirrors(tx, row!, change)) ctx.recordChange(copy);
      return {
        outcome: 'unsent',
        draft: change.data as Extract<UnsendDraftResult, { outcome: 'unsent' }>['draft'],
      };
    },
  });

  const setReminder = defineCommand({
    type: MAIL_COMMANDS.setReminder,
    apiScope: 'triage',
    payload: SetReminderPayload,
    async handle(ctx, payload, tx) {
      const [thread] = await tx
        .select({ id: threads.id, mailboxId: threads.mailboxId })
        .from(threads)
        .where(
          organizationScope(ctx.organizationId).where(threads, eq(threads.id, payload.threadId)),
        )
        .for('update');
      // A reminder is the caller's own thread state: reading the thread is enough.
      const readable = await accessibleMailboxes(ctx, tx, { right: 'read' });
      if (!thread || !readable.some((mailbox) => mailbox.id === thread.mailboxId)) {
        throw new ServerError('not_found', 'Thread not found', { threadId: payload.threadId });
      }
      const [current] = await tx
        .select()
        .from(threadStates)
        .where(
          organizationScope(ctx).where(
            threadStates,
            and(eq(threadStates.userId, ctx.userId), eq(threadStates.threadId, thread.id)),
          ),
        )
        .for('update');
      const at = payload.at === null ? null : new Date(payload.at);
      const changes = new ChangeBuffer(ctx.organizationId);
      const row = await writeReminder(
        tx,
        changes,
        {
          userId: ctx.userId,
          threadId: thread.id,
          mailboxId: thread.mailboxId,
          organizationId: ctx.organizationId,
        },
        current,
        at === null
          ? { remindAt: null }
          : {
              remindAt: at,
              ...(payload.ifNoReply !== undefined ? { remindIfNoReply: payload.ifNoReply } : {}),
              // Issued in process by an AI run or an automation: `ai` (never from HTTP).
              remindSetBy: aiProvenance(ctx) ? 'ai' : 'user',
              // A reply after the thread's newest message (the user's, on a sent thread) clears it.
              remindAfterMessageId: await latestMessageOf(tx, ctx.organizationId, thread.id),
            },
      );
      changes.drainTo(ctx.recordChange);
      return row
        ? toThreadState(row)
        : toThreadState({
            userId: ctx.userId,
            threadId: thread.id,
            organizationId: ctx.organizationId,
            mailboxId: thread.mailboxId,
            snoozedUntil: null,
            wokeAt: null,
            doneAt: null,
            screen: null,
            heldSince: null,
            remindAt: null,
            remindIfNoReply: true,
            remindAfterMessageId: null,
            remindSetBy: 'user',
            revision: 0,
            createdAt: new Date(deps.now()),
            updatedAt: new Date(deps.now()),
          });
    },
  });

  return [send, unsend, setReminder];
}
