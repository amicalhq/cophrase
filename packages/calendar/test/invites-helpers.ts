// SPDX-License-Identifier: AGPL-3.0-only

// Test setup for invitations: the calendar module (S) and the invites module on one mail engine
// whose mail adapter is an in-memory fake (messages, their invitation parts, read counts), the
// Google and Graph calendar fakes behind one recording fetch, and mail ingest driven directly
// (`upsertMessages` + `afterMessagesStored`, as the sync engine stores a batch).
import { loadServerConfig } from '@cophrase/config';
import type { MailboxCapabilities, MailboxService } from '@cophrase/contracts';
import { type DatabaseHandle, type LocalIdentity } from '@cophrase/db';
import { newId, type Id } from '@cophrase/ids';
import {
  afterMessagesStored,
  createMailModule,
  createMailSync,
  createMailbox,
  upsertFolders,
  upsertMessages,
  type MailboxRow,
  type MailSync,
} from '@cophrase/mail';
import {
  ProviderError,
  type MailAdapter,
  type ProviderAttachment,
  type ProviderMessage,
} from '@cophrase/mail-providers';
import type { CalendarAdapter, CalendarAdapterContext } from '@cophrase/mail-providers/calendar';
import { createGoogleCalendarAdapter } from '@cophrase/mail-providers/google-calendar';
import { GoogleCalendarFake } from '@cophrase/mail-providers/google-calendar/fake';
import { createGraphCalendarAdapter } from '@cophrase/mail-providers/graph-calendar';
import {
  FAKE_GRAPH_CALENDAR_BASE_URL,
  GraphCalendarFake,
} from '@cophrase/mail-providers/graph-calendar/fake';
import { createServer, type JobContext, localServerIdentity } from '@cophrase/server';
import { sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { createHash, generateKeyPairSync, sign as cryptoSign, type KeyObject } from 'node:crypto';
import {
  createCalendarInvitesModule,
  createCalendarModule,
  type CalendarComposition,
  type CalendarInvitesComposition,
  type CalendarInvitesOptions,
} from '../src/index.ts';
import { resolveTimeZone } from '../src/time/index.ts';
import { FIXED_NOW, FakeCredentials, freshIdentity } from './helpers.ts';

export interface FakeMessage {
  message: ProviderMessage;
  /** Bytes of attachment parts by `providerRef`. */
  parts: Map<string, Uint8Array>;
  /** The raw source, for an adapter that serves it (IMAP); none: `getRawMessage` is absent. */
  raw?: string;
}

/** The mail adapter: only what invitations read (`getMessages`, `getAttachment`). */
export class FakeMail {
  readonly messages = new Map<string, FakeMessage>();
  attachmentReads = 0;
  rawReads = 0;
  /** Thrown by the next `getAttachment`, once. */
  failNextAttachment: Error | null = null;

  adapter(mailbox: MailboxRow): MailAdapter {
    const capabilities = mailbox.capabilities;
    const target = {
      provider: mailbox.provider,
      capabilities,
      getMessages: (ids: string[]) =>
        Promise.resolve(
          ids.flatMap((id) => (this.messages.get(id) ? [this.messages.get(id)!.message] : [])),
        ),
      getAttachment: (id: string, attachment: ProviderAttachment) => {
        this.attachmentReads += 1;
        if (this.failNextAttachment) {
          const error = this.failNextAttachment;
          this.failNextAttachment = null;
          return Promise.reject(error);
        }
        const bytes = this.messages.get(id)?.parts.get(attachment.providerRef);
        return bytes
          ? Promise.resolve(bytes)
          : Promise.reject(new ProviderError('not_found', 'no such part'));
      },
      close: () => Promise.resolve(),
      ...(mailbox.provider === 'imap'
        ? {
            getRawMessage: (id: string, options: { maxBytes: number }) => {
              this.rawReads += 1;
              const raw = this.messages.get(id)?.raw;
              if (raw === undefined) return Promise.resolve(null);
              const bytes = Buffer.from(raw, 'latin1');
              return Promise.resolve(bytes.byteLength > options.maxBytes ? null : bytes);
            },
          }
        : {}),
    };
    // Nothing else is called on this path; optional methods read as absent.
    return target as unknown as MailAdapter;
  }
}

export const MAIL_CAPABILITIES: MailboxCapabilities = {
  multiLabel: true,
  categories: false,
  folders: false,
  serverSearch: true,
  write: true,
  send: true,
  calendar: { read: true, write: true, conference: null, sendUpdatesChoice: true },
};

export interface InviteMailbox {
  id: Id<'mbx'>;
  organizationId: Id<'org'>;
  address: string;
  provider: 'gmail' | 'microsoft' | 'imap';
}

export interface InviteHarness {
  handle: DatabaseHandle;
  identity: LocalIdentity;
  credentials: FakeCredentials;
  mail: FakeMail;
  google: GoogleCalendarFake;
  graph: GraphCalendarFake;
  /** Hosts every calendar request went to. */
  hosts: string[];
  sync: MailSync;
  calendar: CalendarComposition;
  invites: CalendarInvitesComposition;
  app: FastifyInstance;
  notified: string[];
  warnings: Array<{ obj: object; message?: string }>;
  addMailbox(
    provider: 'gmail' | 'microsoft' | 'imap',
    options?: {
      services?: MailboxService[];
      capabilities?: Partial<MailboxCapabilities>;
      /** IMAP server host (`imap.mail.me.com`: iCloud, whose receiver is trusted). */
      imapHost?: string;
    },
  ): Promise<InviteMailbox>;
  /** Stores messages as the sync engine does (upsert, then the ingest hooks). */
  deliver(mailbox: InviteMailbox, batch: FakeMessage[]): Promise<void>;
  runCalendarSync(mailbox: InviteMailbox): Promise<void>;
  runInvites(mailbox: InviteMailbox): Promise<void>;
  /** Moves the harness clock forward (it starts at FIXED_NOW). */
  advanceClock(ms: number): void;
  /** One run of the invites job, whatever it queues next. */
  runInvitesOnce(mailbox: InviteMailbox): Promise<void>;
  queuedInviteJobs(mailbox: InviteMailbox): Promise<number>;
  get<T = unknown>(url: string): Promise<{ status: number; body: T }>;
  command<T = unknown>(
    type: string,
    payload: unknown,
  ): Promise<{
    commandId: Id<'cmd'>;
    status: string;
    result?: T;
    error?: { code: string; details?: { reason?: string } };
  }>;
  close(): Promise<void>;
}

const FOLDERS = [
  { providerId: 'INBOX', name: 'Inbox', systemId: 'inbox' as const },
  { providerId: 'SPAM', name: 'Spam', systemId: 'spam' as const },
  { providerId: 'TRASH', name: 'Trash', systemId: 'trash' as const },
  { providerId: 'SENT', name: 'Sent', systemId: 'sent' as const },
];

export async function createInviteHarness(
  handle: DatabaseHandle,
  options: { invites?: Partial<CalendarInvitesOptions> } = {},
): Promise<InviteHarness> {
  let clock = FIXED_NOW;
  const now = () => clock;
  const identity = await freshIdentity(handle);
  const credentials = new FakeCredentials();
  const mail = new FakeMail();
  const google = new GoogleCalendarFake({
    accessToken: null,
    now,
    address: `g${newId('usr').slice(4)}@example.com`,
  });
  const graph = new GraphCalendarFake({
    accessToken: null,
    now,
    address: `o${newId('usr').slice(4)}@example.com`,
  });
  const hosts: string[] = [];
  const graphHost = new URL(FAKE_GRAPH_CALENDAR_BASE_URL).host;
  const fetch: typeof globalThis.fetch = (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    hosts.push(url.host);
    return url.host === graphHost ? graph.fetch(input, init) : google.fetch(input, init);
  };
  const sync = createMailSync({
    credentials,
    now,
    createAdapter: (mailbox) => mail.adapter(mailbox),
    // The production budgets would pace the fakes in real time.
    buckets: {
      gmail: { capacity: 1_000_000, refillPerSecond: 1_000_000 },
      microsoft: { capacity: 1_000_000, refillPerSecond: 1_000_000 },
      imap: { capacity: 1_000_000, refillPerSecond: 1_000_000 },
    },
    calendarBuckets: { gmail: { capacity: 1_000_000, refillPerSecond: 1_000_000 } },
  });
  const resolveZone = (name: string) => resolveTimeZone(name);
  const create = (mailbox: MailboxRow, context: CalendarAdapterContext): CalendarAdapter =>
    mailbox.provider === 'gmail'
      ? createGoogleCalendarAdapter(context, { resolveZone, sleep: () => Promise.resolve() })
      : createGraphCalendarAdapter(context, {
          baseUrl: FAKE_GRAPH_CALENDAR_BASE_URL,
          resolveZone,
          address: mailbox.address,
          now,
          sleep: () => Promise.resolve(),
        });
  const adapters = { fetch, create };
  const calendar = createCalendarModule({ sync, now, adapters, runBudgetMs: 60_000 });
  const invites = createCalendarInvitesModule({ sync, now, adapters, ...options.invites });
  const serverConfig = loadServerConfig({ NODE_ENV: 'test' });
  const app = await createServer({
    config: serverConfig,
    db: handle.db,
    modules: [createMailModule({ sync }), calendar.module, invites.module],
    deployment: 'embedded',
    serverIdentity: localServerIdentity('embedded', {}, identity),
  });
  const notified: string[] = [];
  const warnings: Array<{ obj: object; message?: string }> = [];
  const log = {
    debug: () => {},
    info: () => {},
    warn: (obj: object, message?: string) =>
      warnings.push({ obj, ...(message ? { message } : {}) }),
    error: () => {},
  };
  const jobContext = (kind: string, mailbox: InviteMailbox): JobContext =>
    ({
      db: handle.db,
      job: {
        id: newId('job'),
        kind,
        payload: { mailboxId: mailbox.id },
        attempts: 0,
        leaseToken: 'lease',
      },
      signal: new AbortController().signal,
      log,
      notifyChanges: (_org: Id<'org'>, seq: string) => notified.push(seq),
      modules: [],
      runCommand: () => Promise.reject(new Error('no command runner in this test')),
      publish: () => {},
      deriveCommandId: () => Promise.reject(new Error('no command ids in this test')),
    }) as unknown as JobContext;

  const harness: InviteHarness = {
    handle,
    identity,
    credentials,
    mail,
    google,
    graph,
    hosts,
    sync,
    calendar,
    invites,
    app,
    notified,
    warnings,
    async addMailbox(provider, mailboxOptions = {}) {
      const address =
        provider === 'gmail'
          ? google.address
          : provider === 'microsoft'
            ? graph.address
            : `i${newId('usr').slice(4)}@example.com`;
      const services =
        mailboxOptions.services ?? (provider === 'imap' ? ['mail'] : ['mail', 'calendar']);
      const capabilities: MailboxCapabilities = {
        ...MAIL_CAPABILITIES,
        ...(provider === 'imap' ? { calendar: undefined } : {}),
        ...mailboxOptions.capabilities,
      };
      const id = await handle.db.transaction(async (tx) => {
        const created = await createMailbox(tx, {
          organizationId: identity.organizationId,
          ownerUserId: identity.userId,
          provider,
          address,
          capabilities,
          services,
          authMethod: provider === 'imap' ? 'password' : 'oauth',
          status: 'ready',
          ...(mailboxOptions.imapHost
            ? {
                providerConfig: {
                  imap: { host: mailboxOptions.imapHost, port: 993, security: 'tls' as const },
                },
              }
            : {}),
        });
        await upsertFolders(
          tx,
          { id: created, organizationId: identity.organizationId },
          FOLDERS.map((f) => ({ ...f, parentProviderId: null, type: 'system', isFolder: false })),
        );
        return created;
      });
      credentials.setOAuth(id);
      return { id, organizationId: identity.organizationId, address, provider };
    },
    async deliver(mailbox, batch) {
      for (const item of batch) mail.messages.set(item.message.providerMessageId, item);
      const messages = batch.map((item) => item.message);
      await handle.db.transaction(async (tx) => {
        const ref = { id: mailbox.id, organizationId: mailbox.organizationId };
        const result = await upsertMessages(tx, ref, messages, { incremental: true });
        await afterMessagesStored(tx, ref, {
          messages,
          messageIds: result.messageIds,
          insertedIds: result.insertedIds,
          incremental: true,
        });
      });
    },
    async runCalendarSync(mailbox) {
      for (let i = 0; i < 10; i += 1) {
        await handle.db.execute(
          sql`delete from public.jobs where kind = 'calendar.sync' and status = 'queued'
            and payload->>'mailboxId' = ${mailbox.id}`,
        );
        await calendar.sync!.handle(jobContext('calendar.sync', mailbox));
        const due: unknown = await handle.db.execute(
          sql`select run_at from public.jobs where kind = 'calendar.sync' and status = 'queued'
            and payload->>'mailboxId' = ${mailbox.id}`,
        );
        const rows = (due as { rows: Array<{ run_at: Date | string }> }).rows;
        const runAt = rows[0] ? new Date(rows[0].run_at).getTime() : Infinity;
        if (runAt > FIXED_NOW + 1000) return;
      }
    },
    async runInvites(mailbox) {
      for (let i = 0; i < 20; i += 1) {
        await handle.db.execute(
          sql`delete from public.jobs where kind = 'calendar.invites' and status = 'queued'
            and payload->>'mailboxId' = ${mailbox.id}`,
        );
        await invites.job!.handle(jobContext('calendar.invites', mailbox));
        if ((await harness.queuedInviteJobs(mailbox)) === 0) return;
      }
      throw new Error('invites job did not settle');
    },
    advanceClock(ms) {
      clock += ms;
    },
    async runInvitesOnce(mailbox) {
      await invites.job!.handle(jobContext('calendar.invites', mailbox));
    },
    async queuedInviteJobs(mailbox) {
      const result: unknown = await handle.db.execute(
        sql`select count(*)::int as n from public.jobs where kind = 'calendar.invites'
          and status = 'queued' and payload->>'mailboxId' = ${mailbox.id}`,
      );
      return (result as { rows: Array<{ n: number }> }).rows[0]!.n;
    },
    async get(url) {
      const response = await app.inject({ method: 'GET', url });
      return { status: response.statusCode, body: response.json() };
    },
    async command(type, payload) {
      const commandId = newId('cmd');
      const response = await app.inject({
        method: 'POST',
        url: '/v1/commands',
        payload: { id: commandId, type, payload },
      });
      return { ...response.json<object>(), commandId } as never;
    },
    async close() {
      await app.close();
    },
  };
  return harness;
}

// ---------------------------------------------------------------------------------------------
// Fixtures

export const CRLF = '\r\n';

export interface IcsOptions {
  method?: string;
  uid?: string;
  sequence?: number;
  organizer?: string;
  attendees?: string[];
  recurrenceId?: string;
  extra?: string[];
}

export function icsText(options: IcsOptions = {}): string {
  return [
    'BEGIN:VCALENDAR',
    'PRODID:-//Test//EN',
    'VERSION:2.0',
    `METHOD:${options.method ?? 'REQUEST'}`,
    'BEGIN:VEVENT',
    `UID:${options.uid ?? 'uid-1@example.com'}`,
    'DTSTAMP:20261104T100000Z',
    `SEQUENCE:${options.sequence ?? 0}`,
    'DTSTART:20261110T150000Z',
    'DTEND:20261110T160000Z',
    'SUMMARY:Planning',
    ...(options.recurrenceId ? [`RECURRENCE-ID:${options.recurrenceId}`] : []),
    `ORGANIZER;CN=Olga:mailto:${options.organizer ?? 'olga@example.com'}`,
    ...(options.attendees ?? []).map((a) => `ATTENDEE;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:${a}`),
    ...(options.extra ?? []),
    'END:VEVENT',
    'END:VCALENDAR',
    '',
  ].join(CRLF);
}

let counter = 0;

export interface InviteMessageOptions {
  from?: string;
  authenticated?: boolean;
  folders?: string[];
  method?: 'REQUEST' | 'CANCEL' | 'REPLY' | 'COUNTER' | 'PUBLISH';
  ics?: string | Uint8Array;
  /** Declared size of the part (defaults to the real one). */
  size?: number;
  graphEventMessage?: string;
  internalDate?: Date;
  /** The captured headers instead of a Gmail-style result. */
  capturedHeaders?: { name: string; value: string }[];
  /** A raw source signed with this DKIM key (`signedRaw`), served to IMAP's raw read. */
  dkim?: DkimSigner;
}

/** An invitation message with its part, as a capturing adapter reports it. */
export function inviteMessage(to: string, options: InviteMessageOptions = {}): FakeMessage {
  counter += 1;
  const id = `inv-${counter}-${newId('msg').slice(4, 12)}`;
  const from = options.from ?? 'olga@example.com';
  const bytes =
    typeof options.ics === 'string'
      ? new TextEncoder().encode(options.ics)
      : (options.ics ?? new TextEncoder().encode(icsText({ attendees: [to] })));
  const domain = from.slice(from.indexOf('@') + 1);
  const message: ProviderMessage = {
    providerMessageId: id,
    providerThreadId: `t-${id}`,
    rfcMessageId: `<${id}@example.com>`,
    inReplyTo: null,
    references: [],
    from: { name: 'Olga', email: from },
    to: [{ email: to }],
    cc: [],
    bcc: [],
    replyTo: [],
    subject: 'Invitation: Planning',
    snippet: 'You are invited',
    internalDate: options.internalDate ?? new Date(FIXED_NOW - 60_000),
    unread: true,
    starred: false,
    draft: false,
    placements: (options.folders ?? ['INBOX']).map((folderProviderId) => ({ folderProviderId })),
    attachments: [],
    sizeEstimate: 2000,
    providerVersion: null,
    capturedHeaders: options.capturedHeaders ?? [
      {
        name: 'Authentication-Results',
        // Gmail's receiver names itself; Outlook's results carry no authserv-id.
        value: `${options.graphEventMessage ? '' : 'mx.google.com; '}dmarc=${options.authenticated === false ? 'fail' : 'pass'} header.from=${domain}`,
      },
    ],
    calendarMethod: options.method ?? 'REQUEST',
    calendarPart: options.graphEventMessage
      ? { kind: 'graph_event_message', meetingMessageType: options.graphEventMessage }
      : {
          kind: 'part',
          attachment: {
            providerRef: `part:${id}`,
            filename: 'invite.ics',
            mimeType: 'text/calendar',
            size: options.size ?? bytes.byteLength,
            contentId: null,
            inline: false,
          },
        },
  };
  return {
    message,
    parts: new Map([[`part:${id}`, bytes]]),
    ...(options.dkim
      ? { raw: signedRaw(options.dkim, from, to, new TextDecoder().decode(bytes)) }
      : {}),
  };
}

export interface DkimSigner {
  domain: string;
  selector: string;
  key: KeyObject;
}

/** A DKIM key and its DNS record (`<selector>._domainkey.<domain>`). */
export function dkimKey(domain: string, selector = 's1') {
  const pair = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const p = pair.publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
  return {
    signer: { domain, selector, key: pair.privateKey } satisfies DkimSigner,
    name: `${selector}._domainkey.${domain}`,
    record: `v=DKIM1; k=rsa; p=${p}`,
  };
}

const relaxed = (name: string, value: string) =>
  `${name.toLowerCase()}:${value
    .replace(/\r?\n(?=[ \t])/g, '')
    .replace(/[ \t]+/g, ' ')
    .trim()}`;

/** A raw invitation message with one relaxed/relaxed DKIM signature (From, To, Subject, MIME). */
export function signedRaw(signer: DkimSigner, from: string, to: string, ics: string): string {
  const boundary = 'b1';
  const body = [
    `--${boundary}`,
    'Content-Type: text/plain; charset=utf-8',
    '',
    'You are invited',
    `--${boundary}`,
    'Content-Type: text/calendar; method=REQUEST; charset=utf-8',
    '',
    ...ics.split(/\r?\n/).filter((line) => line !== ''),
    `--${boundary}--`,
    '',
  ].join(CRLF);
  const bh = createHash('sha256').update(body, 'latin1').digest('base64');
  const headers: [string, string][] = [
    ['From', `Olga <${from}>`],
    ['To', to],
    ['Subject', 'Invitation: Planning'],
    ['MIME-Version', '1.0'],
    ['Content-Type', `multipart/mixed; boundary="${boundary}"`],
  ];
  const signature = `v=1; a=rsa-sha256; c=relaxed/relaxed; d=${signer.domain}; s=${signer.selector}; h=from:to:subject:mime-version:content-type; bh=${bh}; b=`;
  const data = [
    ...headers.map(([name, value]) => `${relaxed(name, value)}${CRLF}`),
    relaxed('DKIM-Signature', signature),
  ].join('');
  const b = cryptoSign('sha256', Buffer.from(data), signer.key).toString('base64');
  return [
    `DKIM-Signature: ${signature}${b}`,
    ...headers.map(([name, value]) => `${name}: ${value}`),
    '',
    body,
  ].join(CRLF);
}
