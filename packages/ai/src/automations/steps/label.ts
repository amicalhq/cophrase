// SPDX-License-Identifier: AGPL-3.0-only

// `label`: adds a label to the triggering thread (`mail.thread.set_labels`). The label must be one
// the owner can use: their own or the organization's app label, or a provider label of a mailbox
// they can read.
import { organizationScope } from '@cophrase/db';
import { MAIL_COMMANDS } from '@cophrase/contracts';
import { accessibleMailboxes } from '@cophrase/mail';
import { labels } from '@cophrase/mail/schema';
import { ServerError } from '@cophrase/server';
import { eq } from 'drizzle-orm';
import type { StepKind } from '../step-kinds.ts';

export const labelStep: StepKind<'label'> = {
  needsThread: () => true,
  async validate(step, { tx, ctx, memo }) {
    const [label] = await tx
      .select({
        source: labels.source,
        ownerType: labels.ownerType,
        ownerId: labels.ownerId,
        mailboxId: labels.mailboxId,
      })
      .from(labels)
      .where(organizationScope(ctx.organizationId).where(labels, eq(labels.id, step.labelId)));
    let usable = false;
    if (label?.source === 'provider') {
      const readable = await memo('readableMailboxes', async () =>
        (await accessibleMailboxes(ctx, tx)).map((mailbox) => mailbox.id),
      );
      usable = label.mailboxId !== null && readable.includes(label.mailboxId);
    } else if (label) {
      usable =
        (label.ownerType === 'user' && label.ownerId === ctx.userId) ||
        (label.ownerType === 'organization' && label.ownerId === ctx.organizationId);
    }
    if (!usable) throw new ServerError('not_found', 'Label not found', { labelId: step.labelId });
  },
  plan: (step, { index, thread }) => ({
    index,
    kind: 'command',
    commandType: MAIL_COMMANDS.setLabels,
    payload: { threadIds: [thread!], add: [step.labelId] },
    threadId: thread!,
  }),
};
