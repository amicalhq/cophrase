// SPDX-License-Identifier: AGPL-3.0-only

// `mail.contact.set_hidden`: "Remove from suggestions" and its undo. Hiding an address the user
// never corresponded with stores a row with zero counts, so it stays hidden once mail arrives
// (recording never touches `hidden_at`). Contacts are not a feed entity: the result is the new
// state, and autocomplete asks the server each time.
import { organizationScope } from '@cophrase/db';
import { COMPOSE_COMMANDS, SetContactHiddenPayload } from '@cophrase/contracts';
import { defineCommand, type CommandDefinition } from '@cophrase/server';
import { sql } from 'drizzle-orm';
import type { ComposeDeps } from '../compose.ts';
import { contactAddresses } from '../schema.ts';

export function contactCommands(deps: ComposeDeps): CommandDefinition[] {
  const setHidden = defineCommand({
    type: COMPOSE_COMMANDS.setContactHidden,
    apiScope: 'settings',
    payload: SetContactHiddenPayload,
    async handle(ctx, payload, tx) {
      const address = payload.address.trim().toLowerCase();
      const hiddenAt = payload.hidden ? new Date(deps.now()) : null;
      if (payload.hidden) {
        await tx
          .insert(contactAddresses)
          .values(
            organizationScope(ctx.organizationId).values({ userId: ctx.userId, address, hiddenAt }),
          )
          .onConflictDoUpdate({
            target: [
              contactAddresses.organizationId,
              contactAddresses.userId,
              contactAddresses.address,
            ],
            set: { hiddenAt, updatedAt: sql`now()` },
          });
      } else {
        await tx.execute(sql`
          update mail.contact_addresses set hidden_at = null, updated_at = now()
          where organization_id = ${ctx.organizationId} and user_id = ${ctx.userId}
            and address = ${address}`);
      }
      return { address, hidden: payload.hidden };
    },
  });
  return [setHidden];
}
