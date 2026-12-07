// SPDX-License-Identifier: AGPL-3.0-only

// Refreshes a mailbox's send-as identities (`mail.identities:<mailboxId>`) on link and daily:
// Gmail `settings.sendAs.list` (accepted aliases only, signatures imported read-only), the Graph
// primary address, and for IMAP the mailbox's own address (user identities are kept as they
// are). refresh.ts applies the list. Calls take the mailbox bucket's background lane.
//
// Scheduling: every mailbox, personal or delegated, that is syncing, ready or in error keeps one
// queued job. The scheduler recreates a lost one (`orphaned`, due at once: right after a link,
// within its 60 s round); each run queues its successor a day later. Transient provider errors
// throw (the runner backs off); a credential failure waits an hour (the sync job marks the
// mailbox for reconnecting meanwhile, and a re-link brings the refresh back); anything else
// waits until the next day.
//
// The first run per mailbox also backfills the owner's contacts from mail synced before contacts
// were recorded live (src/contacts/backfill.ts), once per user, whether or not the provider call
// succeeded.
import type { Database } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import { ProviderError, type ProviderIdentity } from '@cophrase/mail-providers';
import { eq, sql } from 'drizzle-orm';
import { ChangeBuffer } from '../change-buffer.ts';
import type { ComposeJobDeps } from '../compose.ts';
import { backfillContactsOnce, ensureContactsSince } from '../contacts/backfill.ts';
import { mailboxes } from '../schema.ts';
import {
  IDENTITIES_JOB,
  ensureMailboxJobTx,
  noLiveJob,
  type SelfHealingJob,
} from '../sync/schedule.ts';
import { rowsOf } from '../threads.ts';
import { applyIdentities, primaryIdentity, type RefreshMailbox } from './refresh.ts';
import { importSanitizer } from './sanitizer.ts';

/** Change-log actor for identity refreshes. */
export const IDENTITIES_ACTOR = 'system:mail-identities';

export const REFRESH_INTERVAL_MS = 24 * 3_600_000;
const CREDENTIAL_RETRY_MS = 3_600_000;

/** Mailbox states the refresh runs in. */
const ACTIVE = ['syncing', 'ready', 'error'] as const;

function mailboxIdOf(value: unknown): Id<'mbx'> {
  const mailboxId = (value as { mailboxId?: unknown } | null)?.mailboxId;
  if (typeof mailboxId !== 'string' || !mailboxId.startsWith('mbx_')) {
    throw new Error('identities job without a mailbox id');
  }
  return mailboxId as Id<'mbx'>;
}

/** Queues the mailbox's next refresh unless another job already exists (one per mailbox). */
function scheduleNext(
  db: Database,
  mailbox: { id: Id<'mbx'>; organizationId: Id<'org'> },
  runAt: Date,
  selfId: Id<'job'>,
): Promise<void> {
  return db.transaction((tx) =>
    ensureMailboxJobTx(tx, IDENTITIES_JOB, mailbox, { runAt, exceptJobId: selfId }),
  );
}

const TRANSIENT = new Set<ProviderError['code']>(['rate_limited', 'network', 'provider']);
const CREDENTIAL = new Set<ProviderError['code']>(['auth_expired', 'auth_revoked']);

export function createIdentitiesJob(deps: ComposeJobDeps): SelfHealingJob {
  return {
    kind: IDENTITIES_JOB,
    definition: {
      maxAttempts: 20,
      async handle({ db, job, signal, notifyChanges, log }) {
        const mailboxId = mailboxIdOf(job.payload);
        const [row] = await db.select().from(mailboxes).where(eq(mailboxes.id, mailboxId));
        if (!row || !(ACTIVE as readonly string[]).includes(row.status)) return;
        const mailbox: RefreshMailbox = {
          id: row.id,
          organizationId: row.organizationId,
          address: row.address,
          displayName: row.displayName,
          ownerUserId: row.ownerType === 'user' ? row.ownerUserId : null,
        };

        let listed: ProviderIdentity[] | null = null;
        let failure: Error | null = null;
        try {
          const adapter = await deps.engine.adapterFor(db, row);
          listed = adapter.listIdentities
            ? await adapter.listIdentities()
            : [primaryIdentity(mailbox)];
        } catch (error) {
          failure = error instanceof Error ? error : new Error(String(error));
        }
        signal.throwIfAborted();

        if (listed) {
          const list = listed;
          const buffer = new ChangeBuffer(row.organizationId, IDENTITIES_ACTOR);
          const sanitize = importSanitizer(deps.engine);
          const { seqs, result } = await db.transaction(async (tx) => {
            const applied = await applyIdentities(
              tx,
              mailbox,
              list,
              (change) => buffer.push(change),
              sanitize,
            );
            return { seqs: await buffer.flush(tx), result: applied };
          });
          const last = seqs.at(-1);
          if (last) notifyChanges(row.organizationId, last);
          if (result.incomplete) {
            log.warn(
              { mailboxId: row.id, listed: list.length },
              'identity list lacks the mailbox address: primary added, nothing removed',
            );
          }
        }

        // Contacts backfill: once per user, independent of the provider call.
        if (mailbox.ownerUserId) {
          await backfillContactsOnce(
            db,
            { organizationId: row.organizationId, userId: mailbox.ownerUserId },
            { signal },
          );
        }

        if (failure !== null) {
          const code = failure instanceof ProviderError ? failure.code : null;
          if (code && TRANSIENT.has(code)) throw failure;
          log.warn({ mailboxId: row.id, code: code ?? 'error' }, 'identity refresh failed');
          const credential = code !== null && CREDENTIAL.has(code);
          await scheduleNext(
            db,
            mailbox,
            new Date(deps.now() + (credential ? CREDENTIAL_RETRY_MS : REFRESH_INTERVAL_MS)),
            job.id,
          );
          return;
        }
        await scheduleNext(db, mailbox, new Date(deps.now() + REFRESH_INTERVAL_MS), job.id);
      },
    },
    async orphaned(db) {
      // When contacts started being recorded live, per organization (contacts/backfill.ts).
      await ensureContactsSince(db);
      const result = await db.execute(sql`
        select m.id, m.organization_id as "organizationId" from mail.mailboxes m
        where m.status in (${sql.join(
          ACTIVE.map((status) => sql`${status}`),
          sql`, `,
        )})
          and ${noLiveJob(IDENTITIES_JOB, 'mailboxId', sql`m.id`)}`);
      return rowsOf<{ id: Id<'mbx'>; organizationId: Id<'org'> }>(result).map((mailbox) => ({
        key: { field: 'mailboxId' as const, value: mailbox.id },
        organizationId: mailbox.organizationId,
      }));
    },
  };
}
