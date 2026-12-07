// SPDX-License-Identifier: AGPL-3.0-only

// Mail's archive export and import (`dataLifecycle`). Besides
// the tables (tables.ts), a new import is refused when the importing user already has one of the
// archive's mailboxes linked on this server, in any workspace (the same mailbox can't arrive
// twice), listing those addresses, or when a mailbox id is in use. Other
// users' mailboxes are never looked at here: an archive is untrusted input and must not tell who
// else uses an address; linking the same account twice across users follows the normal linking
// rules.
import type { ArchiveManifest } from '@cophrase/contracts';
import type { Executor } from '@cophrase/db';
import {
  tableLifecycle,
  type DataLifecycle,
  type ImportRefusal,
  type Owner,
} from '@cophrase/server';
import { and, eq, inArray, ne, sql } from 'drizzle-orm';
import { mailboxes } from '../schema.ts';
import { MAIL_TABLES } from './tables.ts';

async function admit(
  scope: Owner,
  manifest: ArchiveManifest,
  db: Executor,
): Promise<ImportRefusal | null> {
  if (manifest.mailboxes.length === 0) return null;
  const linked = await db
    .select({
      address: mailboxes.address,
    })
    .from(mailboxes)
    .where(
      and(
        ne(mailboxes.status, 'removing'),
        eq(mailboxes.ownerType, 'user'),
        eq(mailboxes.ownerUserId, scope.userId),
        sql`(${mailboxes.provider}, lower(${mailboxes.address})) in (${sql.join(
          manifest.mailboxes.map(
            (mailbox) => sql`(${mailbox.provider}, lower(${mailbox.address}))`,
          ),
          sql`, `,
        )})`,
      ),
    );
  if (linked.length > 0) {
    return {
      reason: 'mailbox_already_linked',
      details: { addresses: [...new Set(linked.map((row) => row.address.toLowerCase()))].sort() },
    };
  }
  const [taken] = await db
    .select({ id: mailboxes.id })
    .from(mailboxes)
    .where(
      inArray(
        mailboxes.id,
        manifest.mailboxes.map((mailbox) => mailbox.id),
      ),
    )
    .limit(1);
  if (taken) return { reason: 'id_clash', details: { entity: 'mailbox', id: taken.id } };
  return null;
}

const tables = tableLifecycle(MAIL_TABLES);

export const mailArchiveLifecycle: DataLifecycle = { ...tables, admit };
