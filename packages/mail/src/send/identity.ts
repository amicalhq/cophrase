// SPDX-License-Identifier: AGPL-3.0-only

// Sending never checks whether the From identity is verified: an unverified alias sends, and the
// provider (or SMTP server) refuses it if it must (`identity_refused`, a permanent failure). What
// the send pipeline does report is acceptance: an IMAP identity the user defined becomes
// verified once the SMTP server accepted its first send. Called in the receipt's transaction.
import { organizationScope, trustedScope } from '@cophrase/db';
import type { Transaction } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import { eq, sql } from 'drizzle-orm';
import type { ChangeBuffer } from '../change-buffer.ts';
import { ENTITY, toSendAsAlias, type MailboxRow } from '../mappers.ts';
import { sendAsAliases } from '../schema.ts';

/** The provider accepted a send from `aliasId`: an unverified IMAP identity becomes verified. */
export async function identityAccepted(
  tx: Transaction,
  changes: ChangeBuffer,
  mailbox: Pick<MailboxRow, 'id' | 'organizationId' | 'provider'>,
  aliasId: Id<'sas'> | null,
): Promise<void> {
  if (!aliasId || mailbox.provider !== 'imap') return;
  const [row] = await tx
    .update(sendAsAliases)
    .set({
      verified: true,
      revision: sql`${sendAsAliases.revision} + 1`,
      updatedAt: sql`now()`,
    })
    .where(
      organizationScope(trustedScope(mailbox.organizationId)).where(
        sendAsAliases,
        eq(sendAsAliases.id, aliasId),
        eq(sendAsAliases.mailboxId, mailbox.id),
        eq(sendAsAliases.source, 'user'),
        eq(sendAsAliases.verified, false),
      ),
    )
    .returning();
  if (!row) return;
  changes.push({
    scopeType: 'mailbox',
    scopeId: mailbox.id,
    entity: ENTITY.sendAsAlias,
    entityId: row.id,
    op: 'upsert',
    revision: row.revision,
    data: toSendAsAlias(row),
  });
}
