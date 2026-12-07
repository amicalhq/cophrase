// SPDX-License-Identifier: AGPL-3.0-only

// Writing the domain-event outbox (`public.domain_events`, see schema/platform.ts). Rows are
// written in the transaction of the change they describe; a module drains them per `key`.
import type { Id } from '@cophrase/ids';
import type { Executor } from './database.ts';
import { domainEvents } from './schema/platform.ts';

export interface NewDomainEvent {
  organizationId: Id<'org'>;
  /** Dotted, prefixed with the writing module's id (`mail.received`). */
  type: string;
  /** The drain partition (`mailbox:<id>`). */
  key: string;
  /** What happened to (for mail `{ messageId, threadId }`). */
  subject: Record<string, unknown>;
  occurredAt?: Date;
}

/** Inserts pending events in the given order (ids are time-ordered, so id order is write order). */
export async function insertDomainEvents(
  db: Executor,
  events: readonly NewDomainEvent[],
): Promise<void> {
  for (let index = 0; index < events.length; index += 500) {
    await db.insert(domainEvents).values(
      events.slice(index, index + 500).map((event) => ({
        organizationId: event.organizationId,
        type: event.type,
        key: event.key,
        subject: event.subject,
        ...(event.occurredAt ? { occurredAt: event.occurredAt } : {}),
      })),
    );
  }
}
