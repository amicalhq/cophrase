// SPDX-License-Identifier: AGPL-3.0-only

// Test support for skills, briefs and chat: a Gmail-shaped mailbox with system labels, messages
// with stored bodies, the server's in-process command runner wrapped to record each command and
// the provenance it was issued with, and a scripted calendar.
import type {
  CalendarAvailability,
  CalendarEventDetail,
  CalendarInstance,
  CommandResponse,
} from '@cophrase/contracts';
import type { Id } from '@cophrase/ids';
import { createMailbox, upsertBodies, upsertFolders, upsertMessages } from '@cophrase/mail';
import type { RequestContext } from '@cophrase/server';
import { sql } from 'drizzle-orm';
import type { SkillCalendar, SkillProvenance, SkillServices } from '../src/skills/index.ts';
import type { Harness } from './helpers.ts';

type ProviderMessage = Parameters<typeof upsertMessages>[2][number];
type ProviderFolder = Parameters<typeof upsertFolders>[2][number];

export const SELF = 'me@example.test';

const FOLDERS: ProviderFolder[] = (
  [
    ['INBOX', 'inbox'],
    ['SENT', 'sent'],
    ['TRASH', 'trash'],
    ['SPAM', 'spam'],
  ] as const
).map(([providerId, systemId]) => ({
  providerId,
  name: providerId,
  parentProviderId: null,
  type: 'system',
  systemId,
  isFolder: false,
}));

export interface MailFixture {
  providerMessageId: string;
  providerThreadId?: string;
  subject?: string;
  from?: { name?: string; email: string };
  text?: string | null;
  html?: string | null;
  internalDate: Date;
  /** When it was stored (synced); defaults to `internalDate` (synced on arrival). */
  createdAt?: Date;
  folders?: string[];
}

export interface Mail {
  mailboxId: Id<'mbx'>;
  /** Stores messages (and their bodies); returns provider id → message id. */
  store(...fixtures: MailFixture[]): Promise<Map<string, Id<'msg'>>>;
  threadOf(messageId: Id<'msg'>): Promise<Id<'thr'>>;
}

/**
 * A Gmail-shaped mailbox with its system folders; with `mailboxId`, an existing (for example
 * restored) mailbox whose folders are stored again, as a re-sync would.
 */
export async function seedMailbox(h: Harness, existing?: { mailboxId: Id<'mbx'> }): Promise<Mail> {
  const { db } = h.handle;
  const mailboxId =
    existing?.mailboxId ??
    (await db.transaction((tx) =>
      createMailbox(tx, {
        organizationId: h.identity.organizationId,
        ownerUserId: h.identity.userId,
        provider: 'gmail',
        address: SELF,
        capabilities: {
          multiLabel: true,
          categories: false,
          folders: false,
          serverSearch: true,
          write: false,
        },
        authMethod: 'oauth',
        status: 'ready',
      }),
    ));
  const ref = { id: mailboxId, organizationId: h.identity.organizationId };
  await db.transaction((tx) => upsertFolders(tx, ref, FOLDERS));
  return {
    mailboxId,
    async store(...fixtures) {
      const batch: ProviderMessage[] = fixtures.map((f) => ({
        providerMessageId: f.providerMessageId,
        providerThreadId: f.providerThreadId ?? `t-${f.providerMessageId}`,
        rfcMessageId: `<${f.providerMessageId}@example.test>`,
        inReplyTo: null,
        references: [],
        from: f.from ?? { name: 'Alice Example', email: 'alice@example.test' },
        to: [{ email: SELF }],
        cc: [],
        bcc: [],
        replyTo: [],
        subject: f.subject ?? `Subject ${f.providerMessageId}`,
        snippet: (f.text ?? '').slice(0, 100),
        internalDate: f.internalDate,
        unread: true,
        starred: false,
        draft: false,
        attachments: [],
        sizeEstimate: 1000,
        providerVersion: null,
        placements: (f.folders ?? ['INBOX']).map((folderProviderId) => ({ folderProviderId })),
      }));
      const result = await db.transaction((tx) => upsertMessages(tx, ref, batch));
      await db.transaction((tx) =>
        upsertBodies(
          tx,
          ref,
          fixtures
            .filter((f) => f.text != null || f.html != null)
            .map((f) => ({
              providerMessageId: f.providerMessageId,
              text: f.text ?? null,
              html: f.html ?? null,
            })),
        ),
      );
      for (const f of fixtures) {
        const id = result.messageIds.get(f.providerMessageId);
        if (!id) continue;
        await db.execute(
          sql`update mail.messages set created_at = ${(f.createdAt ?? f.internalDate).toISOString()}::timestamptz where id = ${id}`,
        );
      }
      return result.messageIds;
    },
    async threadOf(messageId) {
      const { messages } = await import('@cophrase/mail/schema');
      const { eq } = await import('drizzle-orm');
      const [row] = await db
        .select({ threadId: messages.threadId })
        .from(messages)
        .where(eq(messages.id, messageId));
      return row!.threadId!;
    },
  };
}

export function requestContext(h: Harness): RequestContext {
  return {
    deployment: 'embedded',
    userId: h.identity.userId,
    organizationId: h.identity.organizationId,
    actor: `user:${h.identity.userId}`,
    authMethod: 'local',
    role: 'owner',
  };
}

export interface RecordedCommand {
  type: string;
  payload: unknown;
  internal: SkillProvenance;
  response: CommandResponse;
  replayed: boolean;
}

/** The server's in-process runner (`ModuleApi.runCommand`), recording each call. */
export function recordingRunner(h: Harness): {
  services: Pick<SkillServices, 'runCommand'>;
  calls: RecordedCommand[];
} {
  const calls: RecordedCommand[] = [];
  return {
    calls,
    services: {
      async runCommand(request, ctx, internal) {
        const outcome = await h.ai.deps.api().runCommand(request, ctx, internal);
        calls.push({
          type: request.type,
          payload: request.payload,
          internal,
          response: outcome.response,
          replayed: outcome.replayed,
        });
        return outcome;
      },
    },
  };
}

export function fakeCalendar(
  instances: CalendarInstance[] = [],
  availability: Partial<CalendarAvailability> = {},
  /** Instance details by `${eventId}|${instanceKey}`. */
  details: Record<string, CalendarEventDetail> = {},
): SkillCalendar & { ranges: { from: Date; to: Date }[] } {
  const ranges: { from: Date; to: Date }[] = [];
  return {
    ranges,
    event(_ctx, eventId, instanceKey) {
      return Promise.resolve(details[`${eventId}|${instanceKey}`] ?? null);
    },
    instances(_ctx, range) {
      ranges.push(range);
      return Promise.resolve(instances);
    },
    availability(_ctx, range) {
      ranges.push(range);
      return Promise.resolve({
        timeZone: 'America/New_York',
        workingHours: null,
        busy: [],
        partial: false,
        ...availability,
      } as CalendarAvailability);
    },
  };
}

export function instance(
  overrides: Partial<CalendarInstance> & Pick<CalendarInstance, 'eventId' | 'summary'>,
): CalendarInstance {
  return {
    instanceKey: `${overrides.eventId}:0`,
    calendarId: 'cal_01jc0000000000000000000000',
    mailboxId: 'mbx_01jc0000000000000000000000',
    eventType: 'default',
    status: 'confirmed',
    location: null,
    start: { instant: '2026-11-05T15:00:00.000Z', timeZone: 'America/New_York' },
    end: { instant: '2026-11-05T15:30:00.000Z', timeZone: 'America/New_York' },
    originalStart: null,
    recurring: false,
    seriesEditable: true,
    organizer: null,
    selfResponse: 'accepted',
    attendeeCount: 2,
    conference: null,
    transparency: 'opaque',
    visibility: 'default',
    busyOnly: false,
    readThrough: false,
    ...overrides,
  } as CalendarInstance;
}
