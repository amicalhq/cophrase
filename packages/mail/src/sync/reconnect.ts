// SPDX-License-Identifier: AGPL-3.0-only

// Unreconnected mailboxes (retention and inactivity): a
// mailbox whose access was revoked or stopped working is `reconnect_required`
// (`reconnect_required_since` set by the repository on entering it). Where the workspace's
// limits set `reconnectPurgeAfterDays`, its owner is told at once and again a week or more
// before the date, and then the mailbox goes through the same removal as unlinking it (status
// `removing`, the purge job). Without the server's own mail the purge still comes on its date;
// the app shows the mailbox's state meanwhile. Without a rule nothing happens.
import { organizationScope, type Transaction } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import {
  noticeRecipient,
  type JobContext,
  type JobDefinition,
  type WorkspaceLimitSource,
} from '@cophrase/server';
import { and, asc, eq, gt, isNull } from 'drizzle-orm';
import { mailboxes } from '../schema.ts';

export const RECONNECT_EXPIRY_JOB = 'mail.reconnect_expiry';
/** Actor of the status change that starts the purge. */
export const RECONNECT_EXPIRY_ACTOR = 'system:reconnect-expiry';
/** The last notice goes at least this long before the purge. */
export const PURGE_NOTICE_DAYS = 7;

const DAY_MS = 86_400_000;
const PAGE = 200;

type MailboxRef = { id: Id<'mbx'>; organizationId: Id<'org'> };

export interface ReconnectExpiryResult {
  notified: number;
  purged: number;
}

export interface ReconnectExpiryOptions {
  limits: WorkspaceLimitSource;
  /** Starts the mailbox's removal inside `tx` (the mail sync's `markRemoving`). */
  markRemoving: (tx: Transaction, ref: MailboxRef, actor: string) => Promise<void>;
}

/** One pass over every mailbox waiting for a reconnect. */
export async function runReconnectExpiry(
  ctx: Pick<JobContext, 'db' | 'log' | 'systemMail' | 'signal'>,
  options: ReconnectExpiryOptions,
  now: number,
): Promise<ReconnectExpiryResult> {
  const { db } = ctx;
  const result: ReconnectExpiryResult = { notified: 0, purged: 0 };
  const periods = new Map<Id<'org'>, number | null>();
  const periodOf = async (organizationId: Id<'org'>) => {
    if (!periods.has(organizationId)) {
      const limits = await options.limits.limits(db, organizationId);
      periods.set(organizationId, limits.reconnectPurgeAfterDays ?? null);
    }
    return periods.get(organizationId)!;
  };
  let after = '';
  for (;;) {
    ctx.signal?.throwIfAborted();
    const page = await db
      .select({
        id: mailboxes.id,
        organizationId: mailboxes.organizationId,
        ownerUserId: mailboxes.ownerUserId,
        address: mailboxes.address,
        since: mailboxes.reconnectRequiredSince,
        reconnectNoticeAt: mailboxes.reconnectNoticeAt,
        purgeNoticeAt: mailboxes.purgeNoticeAt,
      })
      .from(mailboxes)
      .where(and(eq(mailboxes.status, 'reconnect_required'), gt(mailboxes.id, after as Id<'mbx'>)))
      .orderBy(asc(mailboxes.id))
      .limit(PAGE);
    for (const row of page) {
      const days = await periodOf(row.organizationId);
      if (days === null) continue;
      const scope = organizationScope(row.organizationId);
      const where = scope.where(
        mailboxes,
        eq(mailboxes.id, row.id),
        eq(mailboxes.status, 'reconnect_required'),
      );
      // Rows that arrived in the status without passing the repository (an import) start now.
      let since = row.since;
      if (!since) {
        since = new Date(now);
        await db
          .update(mailboxes)
          .set({ reconnectRequiredSince: since })
          .where(and(where, isNull(mailboxes.reconnectRequiredSince)));
      }
      const purgeAt = since.getTime() + days * DAY_MS;
      const noticeLead = PURGE_NOTICE_DAYS * DAY_MS;
      const recipient =
        ctx.systemMail && row.ownerUserId
          ? await noticeRecipient(db, {
              organizationId: row.organizationId,
              userId: row.ownerUserId,
            })
          : null;
      const notify = async (event: 'reconnect_required' | 'purge_soon', at: number) => {
        if (!recipient || !ctx.systemMail) return;
        await ctx.systemMail.send({
          kind: 'mailbox-notice',
          to: recipient.email,
          event,
          address: row.address,
          workspaceName: recipient.workspaceName,
          purgeAt: new Date(at),
          url: `${ctx.systemMail.appUrl}/settings/mailboxes`,
        });
        result.notified += 1;
      };
      let purgeNoticeAt = row.purgeNoticeAt;
      if (now >= purgeAt - noticeLead) {
        if (!purgeNoticeAt) {
          // Late (the runner was off): the date moves so the notice still comes a week ahead.
          await notify('purge_soon', Math.max(purgeAt, now + (recipient ? noticeLead : 0)));
          purgeNoticeAt = new Date(now);
          await db
            .update(mailboxes)
            .set({
              purgeNoticeAt,
              ...(row.reconnectNoticeAt ? {} : { reconnectNoticeAt: purgeNoticeAt }),
            })
            .where(where);
        }
      } else if (!row.reconnectNoticeAt) {
        await notify('reconnect_required', purgeAt);
        await db
          .update(mailboxes)
          .set({ reconnectNoticeAt: new Date(now) })
          .where(where);
      }
      const due =
        now >= purgeAt &&
        (!recipient || (purgeNoticeAt !== null && now - purgeNoticeAt.getTime() >= noticeLead));
      if (!due) continue;
      const started = await db.transaction(async (tx) => {
        const [current] = await tx
          .select({ since: mailboxes.reconnectRequiredSince })
          .from(mailboxes)
          .where(where)
          .for('update');
        // Reconnected (or reconnected and lost again) meanwhile: its period starts over.
        if (!current || current.since?.getTime() !== since.getTime()) return false;
        await options.markRemoving(
          tx,
          { id: row.id, organizationId: row.organizationId },
          RECONNECT_EXPIRY_ACTOR,
        );
        return true;
      });
      if (started) {
        result.purged += 1;
        ctx.log.info(
          {
            event: 'mailbox_reconnect_expired',
            mailboxId: row.id,
            organizationId: row.organizationId,
          },
          'unreconnected mailbox purge started',
        );
      }
    }
    if (page.length < PAGE) return result;
    after = page.at(-1)!.id;
  }
}

/** Hourly: the pass on the job's clock. */
export function reconnectExpiryJob(options: ReconnectExpiryOptions): JobDefinition {
  return {
    schedule: { everyMs: 3_600_000 },
    async handle(ctx) {
      const result = await runReconnectExpiry(ctx, options, ctx.now());
      if (result.notified > 0 || result.purged > 0) {
        ctx.log.info({ ...result }, 'unreconnected mailboxes pass');
      }
    },
  };
}
