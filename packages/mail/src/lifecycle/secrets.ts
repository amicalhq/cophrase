// SPDX-License-Identifier: AGPL-3.0-only

// `mail.mailbox.transfer_password`: an IMAP mailbox brought in without its credential (by an
// import, for example) gets its password as its own command, sealed here under this server's
// keys. Only for the caller's IMAP mailbox that the host says still awaits it
// (`LinkingOptions.awaitsPassword`); sync then logs in with it as usual (a wrong password ends
// in `reconnect_required`, like any refused login).
import { ARCHIVE_SECRET_COMMANDS, TransferMailboxPasswordPayload } from '@cophrase/contracts';
import { organizationScope } from '@cophrase/db';
import { ServerError, defineCommand, requirePerson } from '@cophrase/server';
import { eq } from 'drizzle-orm';
import {
  SECRET_KIND,
  insertSecret,
  newSecretRef,
  seal,
  type PasswordSecret,
} from '../broker/secrets.ts';
import { SELF_BROKER } from '../broker/self-broker.ts';
import { defaultScheduleSync } from '../linking/oauth-flow.ts';
import type { LinkingOptions, AwaitsPassword } from '../linking/options.ts';
import { setMailboxStatus } from '../repository.ts';
import { mailboxes } from '../schema.ts';

export function transferPasswordCommand(options: LinkingOptions, awaited: AwaitsPassword) {
  const scheduleSync = options.scheduleSync ?? defaultScheduleSync;
  return defineCommand({
    type: ARCHIVE_SECRET_COMMANDS.transferMailboxPassword,
    // A secret for imported data: a person only, never a token.
    apiScope: 'person',
    payload: TransferMailboxPasswordPayload,
    secretPayloadFields: ['password', 'smtpPassword'],
    async prepare(ctx, payload) {
      requirePerson(ctx);
      const ref = newSecretRef({
        organizationId: ctx.organizationId,
        owner: ctx.userId,
        kind: SECRET_KIND.imapPassword,
      });
      const secret: PasswordSecret = {
        v: 1,
        password: payload.password,
        ...(payload.smtpPassword ? { smtpPassword: payload.smtpPassword } : {}),
      };
      return seal(options.broker.cipher, ref, secret);
    },
    async handle(ctx, payload, tx, sealed) {
      const [mailbox] = await tx
        .select()
        .from(mailboxes)
        .where(
          organizationScope(ctx.organizationId).where(
            mailboxes,
            eq(mailboxes.id, payload.mailboxId),
            eq(mailboxes.ownerType, 'user'),
            eq(mailboxes.ownerUserId, ctx.userId),
          ),
        )
        .for('update');
      if (!mailbox || mailbox.provider !== 'imap') {
        throw new ServerError('not_found', 'No such IMAP mailbox');
      }
      if (mailbox.credentialRef !== null || mailbox.status !== 'reconnect_required') {
        throw new ServerError('conflict', 'This mailbox already has its password');
      }
      // Only a mailbox the host says still awaits its password.
      const caller = { organizationId: ctx.organizationId, userId: ctx.userId };
      if (!(await awaited(tx, caller, mailbox.id))) {
        throw new ServerError('not_found', 'No IMAP mailbox awaits this');
      }
      const secretId = await insertSecret(tx, sealed);
      await tx
        .update(mailboxes)
        .set({ credentialBroker: SELF_BROKER, credentialRef: secretId, authMethod: 'password' })
        .where(organizationScope(ctx).where(mailboxes, eq(mailboxes.id, mailbox.id)));
      const ref = { id: mailbox.id, organizationId: ctx.organizationId };
      await setMailboxStatus(tx, ref, 'connecting', { actor: ctx.actor });
      await scheduleSync(tx, ref);
      return { mailboxId: mailbox.id };
    },
  });
}
