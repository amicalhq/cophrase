// SPDX-License-Identifier: AGPL-3.0-only

// `mail.auto_reply.set` and `mail.contact.save`: writes to the account at the provider, on the
// user's click. The provider call runs in `prepare` (outside the transaction); a replayed
// command (same id) answers from the stored result without calling the provider again.
//
// Saving a contact also records its name as `contact_addresses.saved_name` for each of its
// addresses, so autocomplete shows the saved name rather than the last header's.
import {
  COMPOSE_COMMANDS,
  MAIL_COMMANDS,
  SaveContactPayload,
  SetAutoReplyPayload,
  type AutoReplyResponse,
  type ProviderContact,
  type SaveContactResult,
} from '@cophrase/contracts';
import { organizationScope } from '@cophrase/db';
import { defineCommand, type CommandDefinition } from '@cophrase/server';
import { sql } from 'drizzle-orm';
import type { ComposeDeps } from '../compose.ts';
import { contactAddresses } from '../schema.ts';
import { refuseFeature } from './errors.ts';
import { withAccountAdapter } from './mailbox.ts';

export function accountCommands(deps: ComposeDeps): CommandDefinition[] {
  const setAutoReply = defineCommand({
    type: MAIL_COMMANDS.setAutoReply,
    apiScope: 'settings',
    payload: SetAutoReplyPayload,
    async prepare(ctx, payload): Promise<AutoReplyResponse> {
      return withAccountAdapter(
        deps,
        deps.db(),
        ctx,
        payload.mailboxId,
        'autoReplies',
        async (adapter) => {
          if (!adapter.setAutoReply || !adapter.autoReplySupport) {
            refuseFeature('unavailable', 'This account has no automatic replies');
          }
          return {
            autoReply: await adapter.setAutoReply(payload.autoReply),
            supports: adapter.autoReplySupport,
          };
        },
      );
    },
    handle(_ctx, _payload, _tx, prepared) {
      return Promise.resolve(prepared);
    },
  });

  const saveContact = defineCommand({
    type: COMPOSE_COMMANDS.saveContact,
    apiScope: 'settings',
    payload: SaveContactPayload,
    async prepare(ctx, payload): Promise<ProviderContact> {
      return withAccountAdapter(
        deps,
        deps.db(),
        ctx,
        payload.mailboxId,
        'contactsWrite',
        async (adapter) => {
          if (payload.contactId === null) {
            if (!adapter.createContact)
              refuseFeature('unavailable', 'This account has no contacts');
            return adapter.createContact(payload.contact);
          }
          if (!adapter.updateContact) refuseFeature('unavailable', 'This account has no contacts');
          return adapter.updateContact(payload.contactId, payload.contact);
        },
      );
    },
    async handle(ctx, _payload, tx, contact): Promise<SaveContactResult> {
      const savedName = contact.name?.trim() || null;
      const addresses = [...new Set(contact.emails.map((email) => email.trim().toLowerCase()))];
      for (const address of addresses) {
        await tx
          .insert(contactAddresses)
          .values(
            organizationScope(ctx.organizationId).values({
              userId: ctx.userId,
              address,
              savedName,
            }),
          )
          .onConflictDoUpdate({
            target: [
              contactAddresses.organizationId,
              contactAddresses.userId,
              contactAddresses.address,
            ],
            set: { savedName, updatedAt: sql`now()` },
          });
      }
      return { contact };
    },
  });

  return [setAutoReply, saveContact];
}
