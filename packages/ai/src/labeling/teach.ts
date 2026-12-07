// SPDX-License-Identifier: AGPL-3.0-only

// `ai.label.teach`: "missed label" (`yes`) or "wrong label" (`no`) from Activity, a label's
// provenance or the preview. It adds a bounded example (from, subject, a 200-character excerpt
// and the provider identity) to one of the caller's own AI labels; the next classify request
// carries it. With `apply`, the label is also applied (`yes`) or removed (`no`) on that message.
//
// That label change is an inner `set_app_labels` command issued from `prepare` (no nested
// commands: `handle` runs in the outer transaction), as the user, under a teach run (origin
// `run:<id>`); the inner id and the run are derived from the outer command id, so a retry of an
// uncommitted outer command replays the inner one, and a committed one replays whole.
//
// Organization labels are refused (`forbidden`, `code: 'organization_label'`): an example copied
// from one user's mail would be shared with every member and sent to the model with their mail.
import { organizationScope } from '@cophrase/db';
import {
  AI_COMMANDS,
  LABEL_EXCERPT_CHARS,
  TeachLabelPayload,
  type ErrorCode,
  type Label,
  type LabelExample,
} from '@cophrase/contracts';
import type { Executor } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import { accessibleMailboxes, addLabelExample } from '@cophrase/mail';
import { labels, messageBodies, messages } from '@cophrase/mail/schema';
import {
  ServerError,
  defineCommand,
  type CommandIdPurpose,
  type RequestContext,
} from '@cophrase/server';
import { eq } from 'drizzle-orm';
import type { AiDeps } from '../contribution.ts';
import { bodyText } from '../runtime/budget.ts';
import { createRun } from '../runs/index.ts';
import { applyAppLabels } from './apply.ts';
import { finishRun, runKeys } from './runs.ts';

export interface TeachResult {
  label: Label;
  /** The inner command that applied or removed the label (`apply`), for its undo toast. */
  commandId: Id<'cmd'> | null;
}

const ORGANIZATION_LABEL = 'organization_label';

/** The caller's own AI label; organization labels `forbidden`, others `not_found`. */
async function ownAiLabel(db: Executor, ctx: RequestContext, labelId: Id<'lbl'>): Promise<void> {
  const [row] = await db
    .select({
      source: labels.source,
      ownerType: labels.ownerType,
      ownerId: labels.ownerId,
      definition: labels.definition,
    })
    .from(labels)
    .where(organizationScope(ctx.organizationId).where(labels, eq(labels.id, labelId)));
  if (row?.source === 'provider') {
    throw new ServerError('forbidden', 'Provider labels are not taught', { labelId });
  }
  if (row?.ownerType === 'organization' && row.ownerId === ctx.organizationId) {
    throw new ServerError('forbidden', 'Organization labels cannot be taught from mail', {
      labelId,
      code: ORGANIZATION_LABEL,
    });
  }
  if (!row || row.ownerType !== 'user' || row.ownerId !== ctx.userId) {
    throw new ServerError('not_found', 'Label not found', { labelId });
  }
  if (row.definition?.kind !== 'ai') {
    throw new ServerError('bad_request', 'Only AI labels can be taught', { labelId });
  }
}

/** The message, when it is in one of the caller's mailboxes. */
async function readableMessage(db: Executor, ctx: RequestContext, messageId: Id<'msg'>) {
  const [row] = await db
    .select()
    .from(messages)
    .where(organizationScope(ctx.organizationId).where(messages, eq(messages.id, messageId)));
  const readable = new Set((await accessibleMailboxes(ctx, db)).map((mailbox) => mailbox.id));
  if (!row || row.deletedAt || row.draft || !readable.has(row.mailboxId)) {
    throw new ServerError('not_found', 'Message not found', { messageId });
  }
  return row;
}

export function teachCommand(deps: AiDeps) {
  return defineCommand({
    type: AI_COMMANDS.teachLabel,
    apiScope: ['settings', 'triage'],
    payload: TeachLabelPayload,
    async prepare(ctx, payload): Promise<{ runId: Id<'run'> | null; commandId: Id<'cmd'> | null }> {
      const db = deps.database();
      await ownAiLabel(db, ctx, payload.labelId);
      const message = await readableMessage(db, ctx, payload.messageId);
      if (!payload.apply) return { runId: null, commandId: null };
      const now = () => new Date(deps.now());
      const { run } = await createRun(
        db,
        ctx,
        {
          initiator: 'user',
          idempotencyKey: runKeys.teach(ctx.commandId),
          inputRefs: [
            {
              messageId: message.id,
              ...(message.threadId ? { threadId: message.threadId } : {}),
              mailboxId: message.mailboxId,
              providerMessageId: message.providerMessageId,
              providerThreadId: message.providerThreadId,
            },
          ],
        },
        now(),
      );
      const yes = payload.verdict === 'yes';
      const host = {
        runCommand: ctx.runCommand,
        deriveCommandId: (
          _organizationId: Id<'org'>,
          purpose: CommandIdPurpose,
          ...parts: [string, ...string[]]
        ) => ctx.deriveCommandId(purpose, ...parts),
      };
      // The change is the user's own (change actor the user), under the teach run's origin.
      const applied = await applyAppLabels(
        host,
        db,
        run,
        'teach',
        [
          {
            messageId: message.id,
            threadId: message.threadId,
            add: yes ? [{ labelId: payload.labelId, assignedBy: 'user' }] : [],
            remove: yes ? [] : [payload.labelId],
          },
        ],
        { now, deployment: ctx.deployment, aiProvenance: false, mode: 'user', ctx },
      );
      if (applied.error) {
        throw new ServerError(applied.error as ErrorCode, 'The label could not be changed');
      }
      return { runId: run.id, commandId: applied.commandIds[0] ?? null };
    },
    async handle(ctx, payload, tx, prepared): Promise<TeachResult> {
      const message = await readableMessage(tx, ctx, payload.messageId);
      const [body] = await tx
        .select({ text: messageBodies.text, html: messageBodies.html })
        .from(messageBodies)
        .where(
          organizationScope(ctx).where(messageBodies, eq(messageBodies.messageId, message.id)),
        );
      const text = body && (body.text?.trim() || body.html) ? bodyText(body, 100) : message.snippet;
      const from = message.addresses.from;
      const example: LabelExample = {
        verdict: payload.verdict,
        from: (from ? (from.name ? `${from.name} <${from.email}>` : from.email) : '').slice(0, 320),
        subject: message.subject.slice(0, 300),
        excerpt: text.slice(0, LABEL_EXCERPT_CHARS),
        ref: { mailboxId: message.mailboxId, providerMessageId: message.providerMessageId },
        addedAt: new Date(deps.now()).toISOString(),
      };
      const added = await addLabelExample(tx, ctx, payload.labelId, example);
      if (!added.ok) {
        throw added.reason === 'organization_label'
          ? new ServerError('forbidden', 'Organization labels cannot be taught from mail', {
              labelId: payload.labelId,
              code: ORGANIZATION_LABEL,
            })
          : new ServerError('not_found', 'Label not found', { labelId: payload.labelId });
      }
      if (prepared.runId) {
        await finishRun(
          tx,
          { id: prepared.runId, organizationId: ctx.organizationId, userId: ctx.userId },
          { state: 'succeeded', now: new Date(deps.now()) },
        );
      }
      return { label: added.label, commandId: prepared.commandId };
    },
  });
}
