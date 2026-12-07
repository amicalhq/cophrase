// SPDX-License-Identifier: AGPL-3.0-only

// `mail.unsubscribe {messageId}`: runs only when the user clicks Unsubscribe (nothing else sends
// this command or imports the client). The network work (raw headers, DNS for DKIM keys, the
// POST) happens in `prepare`, outside any transaction; the handler records the outcome (host
// only) in `mail.unsubscribes`. Policy: policy.ts.
import { organizationScope } from '@cophrase/db';
import { MAIL_COMMANDS, UnsubscribePayload, type UnsubscribeResult } from '@cophrase/contracts';
import type { Database } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import { ServerError, defineCommand, type CommandDefinition } from '@cophrase/server';
import { eq } from 'drizzle-orm';
import type { FetchHeadersFn } from '../options.ts';
import { hasMailboxRight } from '../access.ts';
import { readableMessage } from '../read.ts';
import { mailboxes, unsubscribes } from '../schema.ts';
import { trustFor } from '../auth-results.ts';
import { postOneClick, type OneClickClientOptions } from './client.ts';
import type { TxtResolver } from './dkim.ts';
import {
  oneClickVerdict,
  unsubscribeMethod,
  UNSUBSCRIBE_POLICY,
  type OneClickVerdict,
  type ReceiverTrust,
} from './policy.ts';

export interface UnsubscribeOptions {
  /**
   * Per provider: whose `Authentication-Results` a mailbox trusts (src/auth-results.ts). The
   * same overrides apply to sender ingest and remote images.
   */
  trust?: Partial<Record<'gmail' | 'microsoft' | 'imap', ReceiverTrust>>;
  /** Injected for tests: DNS for hosts and for DKIM keys, and the connection. */
  client?: OneClickClientOptions;
  resolveTxt?: TxtResolver;
  now?: () => number;
}

/** A sliding one-minute window per user. */
export class RateLimiter {
  readonly #hits = new Map<string, number[]>();
  readonly limit: number;
  readonly windowMs: number;
  readonly now: () => number;

  constructor(limit: number, windowMs: number, now: () => number) {
    this.limit = limit;
    this.windowMs = windowMs;
    this.now = now;
  }

  take(key: string): boolean {
    const at = this.now();
    const recent = (this.#hits.get(key) ?? []).filter((time) => at - time < this.windowMs);
    if (recent.length >= this.limit) {
      this.#hits.set(key, recent);
      return false;
    }
    recent.push(at);
    this.#hits.set(key, recent);
    return true;
  }
}

interface Prepared {
  result: UnsubscribeResult;
  record: {
    mailboxId: Id<'mbx'>;
    messageId: Id<'msg'>;
    listId: string | null;
    method: 'one_click' | 'browser';
    host: string;
    status: 'requested' | 'confirmed' | 'failed' | 'unknown';
    errorCode: string | null;
  } | null;
}

export function unsubscribeCommand(deps: {
  db: () => Database;
  fetchHeaders?: FetchHeadersFn;
  options?: UnsubscribeOptions;
}): CommandDefinition {
  const options = deps.options ?? {};
  const now = options.now ?? Date.now;
  const limiter = new RateLimiter(UNSUBSCRIBE_POLICY.perUserPerMinute, 60_000, now);

  return defineCommand({
    type: MAIL_COMMANDS.unsubscribe,
    apiScope: 'send',
    payload: UnsubscribePayload,
    async prepare(ctx, payload): Promise<Prepared> {
      const db = deps.db();
      const message = await readableMessage(ctx, db, payload.messageId);
      // Unsubscribing acts for the mailbox at the sender: it takes `draft`, like triage.
      if (!(await hasMailboxRight(ctx, db, message.mailboxId, 'draft'))) {
        throw new ServerError('forbidden', 'You can’t unsubscribe this mailbox', {
          mailboxId: message.mailboxId,
        });
      }
      if (!limiter.take(ctx.userId)) {
        throw new ServerError('rate_limited', 'Too many unsubscribe requests; try again shortly');
      }
      const stored = message.unsubscribe;
      if (!stored) return { result: { method: 'unavailable', reason: 'none' }, record: null };
      let verdict: OneClickVerdict = { kind: 'refused', reason: 'no_one_click' };
      if (stored.oneClick && stored.https) {
        const [mailbox] = await db
          .select({
            provider: mailboxes.provider,
            providerConfig: mailboxes.providerConfig,
            organizationId: mailboxes.organizationId,
          })
          .from(mailboxes)
          .where(organizationScope(ctx).where(mailboxes, eq(mailboxes.id, message.mailboxId)));
        // The headers are re-read from the provider for this click; the stored copy is not
        // trusted for the decision.
        const headers =
          mailbox && deps.fetchHeaders
            ? await deps
                .fetchHeaders({
                  mailboxId: message.mailboxId,
                  organizationId: mailbox.organizationId,
                  messageId: message.id,
                  providerMessageId: message.providerMessageId,
                })
                .catch(() => null)
            : null;
        verdict = mailbox
          ? await oneClickVerdict(headers, trustFor(mailbox), {
              ...(options.resolveTxt ? { resolveTxt: options.resolveTxt } : {}),
              now: new Date(now()),
            })
          : verdict;
      }
      const method = unsubscribeMethod(stored, verdict);
      const base = { mailboxId: message.mailboxId, messageId: message.id, listId: message.listId };
      if (method.kind === 'unavailable') {
        return { result: { method: 'unavailable', reason: method.reason }, record: null };
      }
      const host = method.url.hostname;
      if (method.kind === 'browser') {
        return {
          result: { method: 'browser', url: method.url.toString(), host },
          record: { ...base, method: 'browser', host, status: 'unknown', errorCode: null },
        };
      }
      const outcome = await postOneClick(method.url.toString(), options.client);
      const status = outcome.status;
      return {
        result: { method: 'one_click', status, host },
        record: {
          ...base,
          method: 'one_click',
          host,
          status,
          errorCode: outcome.status === 'failed' ? outcome.code : null,
        },
      };
    },
    async handle(ctx, _payload, tx, prepared: Prepared) {
      if (prepared.record) {
        await tx.insert(unsubscribes).values(
          organizationScope(ctx.organizationId).values({
            userId: ctx.userId,
            ...prepared.record,
          }),
        );
      }
      return prepared.result;
    },
  });
}
