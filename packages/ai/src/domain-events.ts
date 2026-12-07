// SPDX-License-Identifier: AGPL-3.0-only

// The `ai` module's sink for mail's domain events (composition passes it to the mail module as
// `domainEvents`): in the ingest transaction, the events are written to `public.domain_events`
// and the mailbox's drain job `ai.pipeline:<mailboxId>` is ensured beside any running one, so an
// event committed while a drain runs still gets a queued successor. Mail calls it holding the
// organization's change-log lock, so the drain's advisory lock is always taken second.
import { insertDomainEvents } from '@cophrase/db';
import { ensureMailboxJobTx, type DomainEventSink } from '@cophrase/mail';
import { AI_PIPELINE_JOB } from './ids.ts';

export const aiDomainEventSink: DomainEventSink = {
  async write(tx, mailbox, events) {
    await insertDomainEvents(tx, events);
    await ensureMailboxJobTx(tx, AI_PIPELINE_JOB, mailbox, { besideRunning: true });
  },
};
