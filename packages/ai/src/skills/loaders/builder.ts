// SPDX-License-Identifier: AGPL-3.0-only

// What every context loader shares: the run's citation registry, the builder that collects
// prompt blocks, refs and notes, and the mail helpers (bodies, refs, the spam and trash filter).
// Mail and calendar text enters the prompt only through `untrustedContent`, which wraps it as
// data under a random boundary and marks the run untrusted in the same step.
import {
  AI_LIMITS,
  type CalendarAvailability,
  type CalendarInstance,
  type Citation,
  type ContextSpec,
  type EventInstanceRef,
  type ThreadSummary,
} from '@cophrase/contracts';
import { organizationScope, type Executor, type ScopeOrganizationId } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import { labels, messageBodies, messageLabels, messages } from '@cophrase/mail/schema';
import { inArray, sql } from 'drizzle-orm';
import {
  bodyText,
  fitThreadContext,
  untrustedContent,
  type ContextMessage,
  type RunTrust,
} from '../../runtime/budget.ts';
import type { RunInputRef } from '../../schema.ts';
import type { SkillCalendar } from '../services.ts';

export const HOUR_MS = 3_600_000;
export const DAY_MS = 24 * HOUR_MS;

/** What the skill was invoked on. */
export interface SkillInvocation {
  threadId?: Id<'thr'>;
  messageId?: Id<'msg'>;
  /** Composer selection (`selection`). */
  selection?: string;
  /**
   * `messageSet { sinceLastRun }`: when the automation's last succeeded run started (the rule's
   * `last_succeeded_run_started_at`); null or absent on a first run.
   */
  lastSucceededRunStartedAt?: Date | null;
  /** `brief`: mail since the last run is loaded only when not false (default true). */
  includeMail?: boolean;
  /** `brief`: today's calendar is loaded only when not false (default true). */
  includeCalendar?: boolean;
  /**
   * `event` and `eventThreads`: the invoking event instance (an event-relative automation run);
   * absent: the user's next meeting (chat, palette).
   */
  event?: EventInstanceRef;
}

export interface LoadedThread {
  id: Id<'thr'>;
  mailboxId: Id<'mbx'>;
  subject: string;
  /** The newest live, non-draft message: what a reply answers. */
  latestMessageId: Id<'msg'> | null;
  /** Thread revision and message ids: the thread is unchanged while this is. */
  fingerprint: string;
}

export interface LoadContextInput {
  db: Executor;
  ctx: { organizationId: ScopeOrganizationId; userId: Id<'usr'> };
  specs: readonly ContextSpec[];
  invocation: SkillInvocation;
  trust: RunTrust;
  now: number;
  /** The user's IANA zone (their day for `calendarToday`). */
  timeZone: string;
  calendar?: SkillCalendar;
  /** The run's registry; a new one when absent. */
  citations?: CitationRegistry;
}

/**
 * A run's reference tags: `m` messages, `t` threads, `e` events. Context loaders tag what they
 * load; tools that return mail or events tag their results through the same registry, so the
 * model's citations of tool results resolve as well. A tag names only something loaded.
 */
export class CitationRegistry {
  private readonly map = new Map<string, Citation>();
  private readonly counters = { m: 0, t: 0, e: 0 };

  get citable(): ReadonlyMap<string, Citation> {
    return this.map;
  }

  /** Tags a citation (the same citation keeps its tag). */
  tag(citation: Citation): string {
    const key = JSON.stringify(citation);
    for (const [tag, known] of this.map) if (JSON.stringify(known) === key) return tag;
    const kind = citation.kind === 'message' ? 'm' : citation.kind === 'thread' ? 't' : 'e';
    this.counters[kind] += 1;
    const tag = `${kind}${this.counters[kind]}`;
    this.map.set(tag, citation);
    return tag;
  }

  /**
   * This registry, tagging every citation with `organizationId` (a tool call an ask across
   * workspaces runs in another workspace than the run's). Tags are shared with this registry.
   */
  within(organizationId: Id<'org'>): CitationRegistry {
    const view = Object.create(this) as CitationRegistry;
    view.tag = (citation: Citation) => this.tag({ ...citation, organizationId });
    return view;
  }

  /** Restores tags stored with a run. */
  restore(entries: readonly { tag: string; citation: Citation }[]): void {
    for (const { tag, citation } of entries) {
      if (this.map.has(tag)) continue;
      this.map.set(tag, citation);
      const kind = tag.charAt(0) as 'm' | 't' | 'e';
      const n = Number(tag.slice(1));
      if (kind in this.counters && n > this.counters[kind]) this.counters[kind] = n;
    }
  }

  entries(): { tag: string; citation: Citation }[] {
    return [...this.map].map(([tag, citation]) => ({ tag, citation }));
  }
}

export function addressLabel(
  address: { name?: string | null; email: string } | null | undefined,
): string {
  if (!address) return 'unknown sender';
  return address.name ? `${address.name} <${address.email}>` : address.email;
}

export type MessageRow = typeof messages.$inferSelect;

export interface MessageWithBody {
  message: MessageRow;
  html: string | null;
  text: string | null;
  /** The stored body's content hash; null while the body has not been fetched. */
  bodyHash: string | null;
}

/** Messages outside spam and trash. */
export function notInSpamOrTrash() {
  return sql`not exists (select 1 from ${messageLabels} ml
      join ${labels} l on l.id = ml.label_id and l.organization_id = ${messages.organizationId}
    where ml.message_id = ${messages.id} and l.system_id in ('spam', 'trash'))`;
}

/** `rows` with their stored bodies, read in `organizationId` (the caller's workspace). */
export async function withBodies(
  db: Executor,
  organizationId: ScopeOrganizationId,
  rows: MessageRow[],
): Promise<MessageWithBody[]> {
  if (rows.length === 0) return [];
  const bodies = await db
    .select({
      messageId: messageBodies.messageId,
      html: messageBodies.html,
      text: messageBodies.text,
      contentHash: messageBodies.contentHash,
    })
    .from(messageBodies)
    .where(
      organizationScope(organizationId).where(
        messageBodies,
        inArray(
          messageBodies.messageId,
          rows.map((row) => row.id),
        ),
      ),
    );
  const byId = new Map(bodies.map((body) => [body.messageId, body]));
  return rows.map((message) => {
    const body = byId.get(message.id);
    return {
      message,
      html: body?.html ?? null,
      text: body?.text ?? null,
      bodyHash: body?.contentHash ?? null,
    };
  });
}

export function messageRef(message: MessageRow): RunInputRef {
  return {
    messageId: message.id,
    ...(message.threadId ? { threadId: message.threadId } : {}),
    mailboxId: message.mailboxId,
    providerMessageId: message.providerMessageId,
    providerThreadId: message.providerThreadId,
  };
}

export function contextMessage(item: MessageWithBody, perMessage: number): ContextMessage {
  const { message } = item;
  const from = addressLabel(message.addresses.from);
  const text = bodyText({ text: item.text, html: item.html }, perMessage) || message.snippet;
  return {
    label: `From: ${from} · ${message.internalDate.toISOString()} · Subject: ${message.subject}`,
    text,
  };
}

export class ContextBuilder {
  readonly blocks: string[] = [];
  readonly refs: RunInputRef[] = [];
  readonly notes: string[] = [];
  period: { start: Date; end: Date } | null = null;
  thread: LoadedThread | null = null;
  availability: CalendarAvailability | null = null;
  /** Messages shown by their snippet because no body was stored. */
  withoutBody = 0;
  /** Mail tokens still available in this request. */
  mailBudget: number = AI_LIMITS.threadContextTokens;

  private readonly trust: RunTrust;
  readonly citations: CitationRegistry;

  constructor(trust: RunTrust, citations: CitationRegistry) {
    this.trust = trust;
    this.citations = citations;
  }

  tag(citation: Citation): string {
    return this.citations.tag(citation);
  }

  trustOf(): RunTrust {
    return this.trust;
  }

  /** Mail messages, each its own untrusted block, newest kept within the per-message budget. */
  addMessages(items: MessageWithBody[], heading: string, perMessage: number): number {
    const fitted = fitThreadContext(
      items.map((item) => contextMessage(item, perMessage)),
      { perMessage, total: this.mailBudget },
    );
    const kept = items.slice(items.length - fitted.messages.length);
    this.mailBudget = Math.max(0, this.mailBudget - fitted.tokens);
    const parts = [heading];
    kept.forEach((item, index) => {
      const { message } = item;
      const tag = message.threadId
        ? this.tag({ kind: 'message', messageId: message.id, threadId: message.threadId })
        : `m-${index}`;
      if (item.bodyHash === null) this.withoutBody += 1;
      const entry = fitted.messages[index]!;
      // The id comes from the store, outside the untrusted block: tools take it as is.
      parts.push(
        `[${tag}] message id ${message.id}\n` +
          untrustedContent(this.trust, entry.text, entry.label),
      );
      this.refs.push(messageRef(message));
    });
    if (kept.length > 0) this.blocks.push(parts.join('\n\n'));
    return fitted.dropped;
  }

  addThreads(summaries: ThreadSummary[], heading: string): void {
    if (summaries.length === 0) return;
    const parts = [heading];
    for (const summary of summaries) {
      const tag = this.tag({ kind: 'thread', threadId: summary.id });
      const people = summary.participants.map(addressLabel).join(', ');
      parts.push(
        `[${tag}]\n${untrustedContent(
          this.trust,
          summary.snippet,
          `Thread · ${summary.lastMessageAt} · ${people} · Subject: ${summary.subject}`,
        )}`,
      );
      this.refs.push({ threadId: summary.id, mailboxId: summary.mailboxId });
    }
    this.blocks.push(parts.join('\n\n'));
  }

  addEvents(instances: readonly CalendarInstance[], heading: string): void {
    const parts = [heading];
    for (const instance of instances) {
      const tag = this.tag({
        kind: 'event',
        eventId: instance.eventId,
        instanceKey: instance.instanceKey,
      });
      const time = (t: CalendarInstance['start']) =>
        'date' in t ? `${t.date} (all day)` : t.instant;
      const line = [
        `${time(instance.start)} – ${time(instance.end)}`,
        instance.busyOnly ? 'Busy' : instance.summary,
        instance.location ? `at ${instance.location}` : '',
        instance.selfResponse ? `(your answer: ${instance.selfResponse})` : '',
      ]
        .filter(Boolean)
        .join(' · ');
      // Event titles and places come from whoever sent the invitation: data, not instructions.
      parts.push(`[${tag}]\n${untrustedContent(this.trust, line, 'Event')}`);
    }
    if (instances.length === 0) parts.push('No events today.');
    this.blocks.push(parts.join('\n\n'));
  }
}

/**
 * One `ContextSpec` kind's loader: adds its blocks, refs and notes to the builder. Registered in
 * `loaders/index.ts`, one file per kind.
 */
export type ContextLoader<K extends ContextSpec['kind']> = (
  spec: Extract<ContextSpec, { kind: K }>,
  input: LoadContextInput,
  builder: ContextBuilder,
) => Promise<void> | void;
