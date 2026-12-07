// SPDX-License-Identifier: AGPL-3.0-only

// The caller's own mailbox with its adapter, for an account feature's provider call (outside
// any transaction). Owner only: account settings belong to the account's owner, not to members
// a module granted rights on the mailbox.
import type { MailboxCapabilities } from '@cophrase/contracts';
import type { Database } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import type { MailAdapter } from '@cophrase/mail-providers';
import { ServerError } from '@cophrase/server';
import type { ComposeDeps } from '../compose.ts';
import { ownMailbox } from '../identities/commands.ts';
import { withPriority } from '../sync/adapters.ts';
import { loadMailbox } from '../sync/engine.ts';
import { providerFailure, refuseFeature } from './errors.ts';

interface Owner {
  organizationId: Parameters<typeof ownMailbox>[1]['organizationId'];
  userId: Id<'usr'>;
}

/**
 * Runs `fn` with the adapter of the caller's mailbox when its stored capabilities include
 * `capability`; refuses otherwise (`not_found` for someone else's, `capability_unavailable` for
 * a grant without the scope or an account that needs reconnecting).
 */
export async function withAccountAdapter<T>(
  deps: ComposeDeps,
  db: Database,
  owner: Owner,
  mailboxId: Id<'mbx'>,
  capability: keyof Pick<MailboxCapabilities, 'autoReplies' | 'contactsWrite'>,
  fn: (adapter: MailAdapter) => Promise<T>,
): Promise<T> {
  const own = await ownMailbox(db, owner, mailboxId);
  if (!own) throw new ServerError('not_found', 'Mailbox not found', { id: mailboxId });
  const mailbox = await loadMailbox(db, mailboxId);
  if (!mailbox) throw new ServerError('not_found', 'Mailbox not found', { id: mailboxId });
  if (mailbox.provider === 'imap') refuseFeature('unavailable', 'This account has no such setting');
  if (mailbox.status === 'reconnect_required') {
    refuseFeature('reconnect_required', 'The account needs to be reconnected');
  }
  if (!mailbox.capabilities[capability])
    refuseFeature('not_granted', 'The account did not grant this');
  const engine = deps.options.sync?.engine;
  if (!engine) refuseFeature('unavailable', 'This server does not reach mail providers');
  try {
    // A user is waiting: ahead of background sync in the mailbox's token bucket.
    return await withPriority(async () => fn(await engine.adapterFor(db, mailbox)));
  } catch (error) {
    providerFailure(error);
  }
}
