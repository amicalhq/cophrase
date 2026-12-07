// SPDX-License-Identifier: AGPL-3.0-only

// Deterministic mail data for the fake server: mailboxes, provider labels and threads,
// with messages and bodies derived from each thread's seed on demand.
import type {
  Address,
  AttachmentMeta,
  Label,
  Mailbox,
  MailboxPreference,
  MailProvider,
  Message,
  SystemLabel,
  ThreadSummary,
} from '@cophrase/contracts';
import type { Id, IdPrefix } from '@cophrase/ids';

/** A small, fast, seedable PRNG (mulberry32). */
export function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const CROCKFORD = '0123456789abcdefghjkmnpqrstvwxyz';

/** A valid TypeID built from a timestamp and two random words, so data is reproducible. */
export function deterministicId<P extends IdPrefix>(
  prefix: P,
  timeMs: number,
  random: () => number,
): Id<P> {
  const time = BigInt(Math.max(0, Math.floor(timeMs))) & ((1n << 48n) - 1n);
  const r = (bits: number) => BigInt(Math.floor(random() * 2 ** Math.min(bits, 32)));
  // UUIDv7 layout: 48-bit time, version 7, 12 random bits, variant 10, 62 random bits.
  let value = time << 80n;
  value |= 7n << 76n;
  value |= r(12) << 64n;
  value |= 2n << 62n;
  value |= (r(30) << 32n) | r(32);
  let out = '';
  for (let i = 0; i < 26; i++) {
    out = CROCKFORD[Number(value & 31n)]! + out;
    value >>= 5n;
  }
  return `${prefix}_${out}`;
}

export interface FakeMailboxSpec {
  provider: MailProvider;
  address: string;
  displayName?: string | null;
  color?: string | null;
  /** Share of generated threads in this mailbox (weights are normalized). */
  weight?: number;
  includeInUnified?: boolean;
  /** The grant allows changes (default true); false models a read-only grant. */
  write?: boolean;
  /** IMAP servers without MOVE or UIDPLUS set this false (read and star only). */
  move?: boolean;
  /** Folder providers only: false models a server with no Archive folder (default true). */
  archiveFolder?: boolean;
  /** The grant allows sending (default true); false models a grant without send scope. */
  send?: boolean;
}

export const DEFAULT_MAILBOXES: readonly FakeMailboxSpec[] = [
  {
    provider: 'gmail',
    address: 'sam@northwind.example',
    displayName: 'Work',
    color: '#3478e5',
    weight: 55,
  },
  {
    provider: 'microsoft',
    address: 'sam.rivera@outlook.example',
    displayName: 'Personal',
    color: '#d9561a',
    weight: 30,
  },
  {
    provider: 'imap',
    address: 'hello@studio.example',
    displayName: 'Studio',
    color: '#2a8a3f',
    weight: 15,
  },
];

const PEOPLE: Address[] = [
  { name: 'Priya Natarajan', email: 'priya@northwind.example' },
  { name: 'Marcus Webb', email: 'marcus.webb@acme.example' },
  { name: 'Lena Fischer', email: 'lena@globex.example' },
  { name: 'Tomás Herrera', email: 'tomas@initech.example' },
  { name: 'Aiko Tanaka', email: 'aiko.tanaka@umbrella.example' },
  { name: 'Grace Okafor', email: 'grace@northwind.example' },
  { name: 'Daniel Kim', email: 'dkim@hooli.example' },
  { name: 'Sofia Rossi', email: 'sofia.rossi@vandelay.example' },
  { name: 'Noah Bennett', email: 'noah@piedpiper.example' },
  { name: 'Hannah Schmidt', email: 'hannah@contoso.example' },
  { name: 'Omar Haddad', email: 'omar.haddad@fabrikam.example' },
  { name: 'Chloé Martin', email: 'chloe@tailspin.example' },
  { name: 'Ravi Shah', email: 'ravi@wayne.example' },
  { name: 'Emma Lindqvist', email: 'emma.l@stark.example' },
  { name: 'Jonas Berg', email: 'jonas@northwind.example' },
  { name: 'Mia Chen', email: 'mia.chen@acme.example' },
  { name: 'Lucas Moreau', email: 'lucas@globex.example' },
  { name: 'Zara Ali', email: 'zara@initech.example' },
  { name: 'Ethan Clarke', email: 'ethan.clarke@hooli.example' },
  { name: 'Isabel Duarte', email: 'isabel@vandelay.example' },
  { name: 'Calendar', email: 'calendar@notifications.example' },
  { name: 'Accounts', email: 'accounts@cloudhost.example' },
  { name: 'The Weekly Digest', email: 'digest@newsletter.example' },
  { name: 'Design Guild', email: 'hello@designguild.example' },
  { name: 'Travel Desk', email: 'trips@traveldesk.example' },
];

/** Senders whose generated mail counts as mailing-list mail (`has:list` in fake search). */
export const LIST_SENDER_DOMAINS: ReadonlySet<string> = new Set([
  'notifications.example',
  'cloudhost.example',
  'newsletter.example',
  'designguild.example',
  'traveldesk.example',
]);

const SUBJECTS = [
  'Offsite venue shortlist',
  'Q4 roadmap review',
  'Contract renewal for next year',
  'Invoice #{n} is ready',
  'Your receipt from Cloudhost',
  'Notes from Thursday’s sync',
  'Design review: onboarding flow',
  'Lunch next week?',
  'Draft of the launch announcement',
  'Hiring plan for the platform group',
  'Flight confirmation — {city}',
  'Weekly digest: {n} stories you missed',
  'Re: budget numbers',
  'Can you take a look at this PR?',
  'Updated proposal attached',
  'Photos from the weekend',
  'Reminder: dentist appointment',
  'Customer feedback roundup',
  'Agenda for the board meeting',
  'Welcome to the Design Guild',
  'Security review follow-up',
  'Quarterly numbers are in',
  'Interview loop for Friday',
  'Your order has shipped',
  'Partnership intro',
  'Office move logistics',
  'Release notes {n}.{m}',
  'Expense report approval',
  'Coffee chat?',
  'Workshop recording and slides',
];

const SNIPPETS = [
  'Thanks for pulling this together — I left a few comments on the second section.',
  'Quick summary of where we landed and what is still open before Friday.',
  'Attached is the latest version with the changes we discussed on the call.',
  'Let me know if any of these times work for you next week.',
  'We are on track for the date, but two items need a decision from you.',
  'Here is the breakdown by region along with the notes from finance.',
  'Your payment was received. A copy of the invoice is attached for your records.',
  'I pinged the vendor again and they promised an answer by end of day.',
  'Short version: yes, and I think we should move faster on the rollout.',
  'Sharing the doc ahead of time so everyone can read it before we meet.',
  'Following up on my last note in case it got buried in your inbox.',
  'Everyone really liked the direction. A few small tweaks and we are there.',
  'Your trip is confirmed. Check-in opens 24 hours before departure.',
  'This week: calmer tools, better meetings, and a reading list for the holidays.',
];

const CITIES = ['Lisbon', 'Kyoto', 'Toronto', 'Copenhagen', 'Melbourne', 'Mexico City'];

const PALETTE_PROVIDER_LABELS: Record<
  MailProvider,
  { name: string; systemId?: SystemLabel; parent?: string }[]
> = {
  gmail: [
    { name: 'INBOX', systemId: 'inbox' },
    { name: 'SENT', systemId: 'sent' },
    { name: 'DRAFT', systemId: 'draft' },
    { name: 'TRASH', systemId: 'trash' },
    { name: 'SPAM', systemId: 'spam' },
    { name: 'STARRED', systemId: 'starred' },
    { name: 'IMPORTANT', systemId: 'important' },
    { name: 'CATEGORY_UPDATES', systemId: 'category_updates' },
    { name: 'CATEGORY_PROMOTIONS', systemId: 'category_promotions' },
    { name: 'Clients' },
    { name: 'Acme', parent: 'Clients' },
    { name: 'Globex', parent: 'Clients' },
    { name: 'Finance' },
    { name: 'Receipts', parent: 'Finance' },
    { name: 'Travel' },
    { name: 'Newsletters' },
  ],
  microsoft: [
    { name: 'Inbox', systemId: 'inbox' },
    { name: 'Sent Items', systemId: 'sent' },
    { name: 'Drafts', systemId: 'draft' },
    { name: 'Deleted Items', systemId: 'trash' },
    { name: 'Junk Email', systemId: 'spam' },
    { name: 'Archive', systemId: 'archive' },
    { name: 'Projects' },
    { name: 'Atlas', parent: 'Projects' },
    { name: 'Beacon', parent: 'Projects' },
    { name: 'Family' },
  ],
  imap: [
    { name: 'INBOX', systemId: 'inbox' },
    { name: 'Sent', systemId: 'sent' },
    { name: 'Drafts', systemId: 'draft' },
    { name: 'Trash', systemId: 'trash' },
    { name: 'Junk', systemId: 'spam' },
    { name: 'Archive', systemId: 'archive' },
    { name: 'Receipts' },
    { name: 'Clubs' },
  ],
};

export interface MailboxData {
  mailbox: Mailbox;
  preference: MailboxPreference;
  labels: Label[];
  bySystem: Partial<Record<SystemLabel, Id<'lbl'>>>;
  userLabels: Id<'lbl'>[];
}

export function buildMailbox(
  spec: FakeMailboxSpec,
  index: number,
  ids: { organizationId: Id<'org'>; userId: Id<'usr'> },
  now: number,
  random: () => number,
): MailboxData {
  const mailboxId = deterministicId('mbx', now - 400 * 86_400_000 + index * 1000, random);
  const folders = spec.provider !== 'gmail';
  const labels: Label[] = [];
  const byName = new Map<string, Id<'lbl'>>();
  const bySystem: MailboxData['bySystem'] = {};
  const userLabels: Id<'lbl'>[] = [];
  for (const [i, def] of PALETTE_PROVIDER_LABELS[spec.provider].entries()) {
    if (folders && spec.archiveFolder === false && def.systemId === 'archive') continue;
    const id = deterministicId('lbl', now - 400 * 86_400_000 + index * 1000 + i, random);
    byName.set(def.name, id);
    if (def.systemId) bySystem[def.systemId] = id;
    else userLabels.push(id);
    labels.push({
      id,
      ownerType: 'mailbox',
      mailboxId,
      source: 'provider',
      type: def.systemId ? 'system' : 'user',
      systemId: def.systemId ?? null,
      isFolder: folders,
      name: def.name,
      parentId: def.parent ? (byName.get(def.parent) ?? null) : null,
      color: null,
      unreadCount: 0,
      totalCount: 0,
      definition: null,
      syncToProvider: false,
      mirrors: [],
      revision: 1,
    });
  }
  return {
    mailbox: {
      id: mailboxId,
      organizationId: ids.organizationId,
      provider: spec.provider,
      address: spec.address,
      displayName: null,
      accountKey: spec.address.toLowerCase(),
      ownerUserId: null,
      status: 'ready',
      capabilities: {
        multiLabel: spec.provider === 'gmail',
        categories: spec.provider === 'microsoft',
        folders,
        serverSearch: true,
        write: spec.write ?? true,
        ...(spec.move !== undefined ? { move: spec.move } : {}),
        // An IMAP account sends only once SMTP is set up, which the fake starts without.
        send: spec.send ?? (spec.provider === 'imap' ? false : (spec.write ?? true)),
        // A link with the whole scope set: the account features the provider holds.
        ...(spec.provider === 'imap' ? {} : { autoReplies: true, contactsWrite: true }),
      },
      sync: {
        coveredSince: null,
        targetSince: new Date(now - 365 * 86_400_000).toISOString(),
        bodiesSince: new Date(now - 30 * 86_400_000).toISOString(),
        messagesSynced: 0,
        lastSyncedAt: new Date(now - 60_000).toISOString(),
        errorCode: null,
      },
      revision: 1,
      createdAt: new Date(now - 400 * 86_400_000).toISOString(),
    },
    preference: {
      mailboxId,
      userId: ids.userId,
      displayName: spec.displayName ?? null,
      color: spec.color ?? null,
      sortOrder: index,
      includeInUnified: spec.includeInUnified ?? true,
      defaultSendAsAliasId: null,
      revision: 1,
    },
    labels,
    bySystem,
    userLabels,
  };
}

/** Per-thread facts that messages and bodies are derived from. */
export interface ThreadSeed {
  seed: number;
  /** Fixture kind, for threads tests look up by role. */
  kind?: 'rich' | 'conversation' | 'script-vectors';
}

export function pick<T>(items: readonly T[], random: () => number): T {
  return items[Math.floor(random() * items.length)]!;
}

function fill(template: string, random: () => number): string {
  return template
    .replace('{n}', String(1000 + Math.floor(random() * 9000)))
    .replace('{m}', String(Math.floor(random() * 10)))
    .replace('{city}', pick(CITIES, random));
}

export interface GeneratedThread {
  summary: ThreadSummary;
  seed: ThreadSeed;
}

/**
 * Threads newest first. Placement (inbox, archive, sent, spam, trash, user labels), flags
 * and participants are drawn from the seed; the first few threads are fixtures with known
 * shapes (a rich message with remote and inline images and an attachment, a long
 * conversation, and an HTML body with script vectors).
 */
export function generateThreads(options: {
  count: number;
  mailboxes: MailboxData[];
  weights: number[];
  now: number;
  seed: number;
  fixtures: boolean;
}): GeneratedThread[] {
  const { count, mailboxes, now } = options;
  const random = prng(options.seed);
  const spanDays = Math.min(365, Math.max(21, count / 6));
  const gap = (spanDays * 86_400_000) / Math.max(1, count);
  const totalWeight = options.weights.reduce((a, b) => a + b, 0) || 1;
  const out: GeneratedThread[] = [];
  let time = now - 7 * 60_000;
  for (let k = 0; k < count; k++) {
    time -= gap * (0.3 + random() * 1.4);
    let roll = random() * totalWeight;
    let m = 0;
    while (m < mailboxes.length - 1 && roll >= options.weights[m]!) {
      roll -= options.weights[m]!;
      m++;
    }
    const box = mailboxes[m]!;
    const seed = Math.floor(random() * 2 ** 31);
    const r = prng(seed);
    const fixture = options.fixtures && k < 6 && m === 0;
    let kind: ThreadSeed['kind'];
    if (fixture && k === 0) kind = 'rich';
    else if (fixture && k === 1) kind = 'conversation';
    else if (fixture && k === 4) kind = 'script-vectors';

    const labelIds: Id<'lbl'>[] = [];
    const place = r();
    let sent = false;
    let unreadAllowed = true;
    if (kind || place < 0.46) {
      if (box.bySystem.inbox) labelIds.push(box.bySystem.inbox);
    } else if (place < 0.86) {
      if (box.bySystem.archive) labelIds.push(box.bySystem.archive);
    } else if (place < 0.93) {
      sent = true;
      unreadAllowed = false;
      if (box.bySystem.sent) labelIds.push(box.bySystem.sent);
    } else if (place < 0.94) {
      unreadAllowed = false;
      if (box.bySystem.draft) labelIds.push(box.bySystem.draft);
    } else if (place < 0.96) {
      if (box.bySystem.spam) labelIds.push(box.bySystem.spam);
    } else if (box.bySystem.trash) labelIds.push(box.bySystem.trash);

    if (!kind && r() < 0.24 && box.userLabels.length > 0) {
      const label = pick(box.userLabels, r);
      if (
        box.mailbox.capabilities.folders &&
        labelIds.length === 1 &&
        place >= 0.46 &&
        place < 0.86
      ) {
        labelIds[0] = label;
      } else if (!box.mailbox.capabilities.folders) labelIds.push(label);
    }

    const messageCount =
      kind === 'conversation'
        ? 5
        : kind
          ? 1
          : r() < 0.55
            ? 1
            : r() < 0.66
              ? 2 + Math.floor(r() * 2)
              : 4 + Math.floor(r() * 5);
    const people = [pick(PEOPLE, r)];
    if (messageCount > 1) people.unshift(pick(PEOPLE, r));
    if (messageCount > 3) people.unshift(pick(PEOPLE, r));
    const me: Address = { name: 'Sam Rivera', email: box.mailbox.address };
    const participants = dedupe(
      sent
        ? [...people, me]
        : messageCount > 2
          ? [...people.slice(0, -1), me, people.at(-1)!]
          : people,
    );
    const unreadCount =
      unreadAllowed && r() < (k < 40 ? 0.38 : 0.07)
        ? Math.min(messageCount, 1 + Math.floor(r() * 2))
        : 0;
    const starred = kind === 'conversation' || r() < 0.06;
    if (starred && box.bySystem.starred) labelIds.push(box.bySystem.starred);
    const hasAttachments = kind === 'rich' || (!kind && r() < 0.12);
    let subject = fill(pick(SUBJECTS, r), r);
    if (kind === 'rich') subject = 'Quarterly planning notes and photos';
    if (kind === 'conversation') subject = 'Re: Offsite venue shortlist';
    if (kind === 'script-vectors') subject = 'Event details and RSVP';
    const id = deterministicId('thr', time, r);
    out.push({
      summary: {
        id,
        mailboxId: box.mailbox.id,
        subject,
        participants,
        snippet:
          kind === 'rich'
            ? 'Highlights from the planning session, with photos from the venue walkthrough.'
            : pick(SNIPPETS, r),
        lastMessageAt: new Date(Math.floor(time)).toISOString(),
        sortAt: new Date(Math.floor(time)).toISOString(),
        messageCount,
        unreadCount,
        starred,
        hasAttachments,
        labelIds,
        lastSenderAuthenticated: false,
        revision: 1,
      },
      seed: { seed, ...(kind ? { kind } : {}) },
    });
  }
  return out;
}

function dedupe(addresses: Address[]): Address[] {
  const seen = new Set<string>();
  return addresses.filter((a) => (seen.has(a.email) ? false : (seen.add(a.email), true)));
}

/** A valid 1×1 PNG, for inline `cid:` images and remote image stand-ins. */
export const SAMPLE_PNG = Uint8Array.from(
  atob(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  ),
  (c) => c.charCodeAt(0),
);

export interface GeneratedMessage {
  message: Message;
  html: string;
  /** HTML with remote images allowed (equals `html` when there are none). */
  htmlWithImages: string;
  text: string;
  remoteImages: number;
}

const PARAGRAPHS = [
  'I went through the notes from last week and pulled out the decisions we actually made, so we have one place to point people to.',
  'The short version is that we are keeping the scope as planned and moving the review a few days later to give design more room.',
  'If anything here looks wrong, reply to this thread rather than starting a new one, so the history stays together.',
  'Budget is unchanged. Finance asked for a revised forecast by the end of the month, which I can put together.',
  'For the venue, the second option has the better rooms but a longer commute; I would still lean toward it.',
  'I have added the open questions at the bottom. Two of them need an owner before we can move forward.',
  'Thanks again for the quick turnaround on this — it made the conversation with the client much easier.',
];

/** Messages of a thread (oldest first), derived from its seed. */
export function generateMessages(
  thread: ThreadSummary,
  seed: ThreadSeed,
  mailbox: Mailbox,
): GeneratedMessage[] {
  const r = prng(seed.seed ^ 0x5bd1e995);
  const out: GeneratedMessage[] = [];
  const last = Date.parse(thread.lastMessageAt);
  const me: Address = { name: 'Sam Rivera', email: mailbox.address };
  // Each message is 1 to 21 hours after the one before it, ending at the thread's last message.
  const gapRandom = prng(seed.seed ^ 0x2f6b1c3d);
  const times: number[] = [last];
  for (let j = thread.messageCount - 2; j >= 0; j--)
    times.unshift(times[0]! - 3_600_000 * (1 + gapRandom() * 20));
  for (let j = 0; j < thread.messageCount; j++) {
    const isLast = j === thread.messageCount - 1;
    const time = times[j]!;
    r(); // keeps the rest of the sequence as it was
    const from = thread.participants[j % thread.participants.length] ?? me;
    const to = from.email === me.email ? [thread.participants[0] ?? me] : [me];
    const cc = thread.participants.length > 2 && j === 0 ? [thread.participants[1]!] : [];
    const id = deterministicId('msg', time, r);
    const attachments: AttachmentMeta[] = [];
    const inlineCid = seed.kind === 'rich' && isLast ? 'venue-photo@fake' : undefined;
    if (thread.hasAttachments && isLast) {
      attachments.push({
        id: deterministicId('att', time, r),
        filename:
          seed.kind === 'rich'
            ? 'Planning-notes.pdf'
            : pick(['Proposal.pdf', 'Invoice.pdf', 'Budget.xlsx', 'Photos.zip', 'Agenda.docx'], r),
        mimeType: 'application/pdf',
        size: 40_000 + Math.floor(r() * 2_000_000),
        contentId: null,
        inline: false,
      });
    }
    if (inlineCid) {
      attachments.push({
        id: deterministicId('att', time + 1, r),
        filename: 'venue.png',
        mimeType: 'image/png',
        size: SAMPLE_PNG.length,
        contentId: inlineCid,
        inline: true,
      });
    }
    const paragraphs = Array.from({ length: 2 + Math.floor(r() * 3) }, () => pick(PARAGRAPHS, r));
    const greeting = `Hi ${to[0]?.name?.split(' ')[0] ?? 'there'},`;
    const signoff = `Best,<br>${from.name ?? from.email}`;
    const remote = seed.kind === 'rich' && isLast ? 2 : 0;
    const remoteBlock = (allow: boolean) =>
      remote
        ? [1, 2]
            .map((n) =>
              allow
                ? `<img src="https://images.example.test/venue-${n}.png" alt="Venue photo ${n}" width="240" height="120" style="border-radius:6px;margin:4px 8px 4px 0">`
                : `<span data-remote-image="" style="display:inline-block;width:240px;height:120px;margin:4px 8px 4px 0;border-radius:6px;background:#eeeae4"></span>`,
            )
            .join('')
        : '';
    const inline = inlineCid
      ? `<p><img src="/v1/mail/blobs/messages/${id}/cid/${encodeURIComponent(inlineCid)}" alt="Venue" width="64" height="64" style="border-radius:6px"></p>`
      : '';
    const vectors =
      seed.kind === 'script-vectors'
        ? // Deliberately unsanitized: the reader's sandbox must keep all of these inert.
          `<script>window.__cpScriptRan = true; try { parent.__cpParentTouched = true } catch (e) {}</script>` +
          `<img src="data:," onerror="window.__cpScriptRan = true">` +
          `<a href="javascript:window.__cpScriptRan = true" id="cp-js-link">Open the RSVP form</a>` +
          `<form action="https://forms.example.test/rsvp"><button>Submit</button></form>`
        : '';
    // Every other message sets its own text color, as many senders do: in dark mode those stay
    // on paper (dark ink on a dark surface fails the contrast check) and the rest render dark.
    const ink = j % 2 === 1 ? ';color:#2b2b2b' : '';
    const body = (allow: boolean) =>
      `<div style="font-family:-apple-system,Segoe UI,sans-serif;font-size:14px;line-height:1.55${ink}">` +
      `<p>${greeting}</p>${paragraphs.map((p) => `<p>${p}</p>`).join('')}${remoteBlock(allow)}${inline}${vectors}<p>${signoff}</p></div>`;
    const html = body(false);
    out.push({
      message: {
        id,
        threadId: thread.id,
        mailboxId: thread.mailboxId,
        from,
        to,
        cc,
        bcc: [],
        replyTo: [],
        subject: j === 0 ? thread.subject.replace(/^Re: /, '') : thread.subject,
        snippet: isLast ? thread.snippet : paragraphs[0]!.slice(0, 120),
        internalDate: new Date(Math.floor(time)).toISOString(),
        unread: thread.messageCount - j <= thread.unreadCount,
        starred: thread.starred && isLast,
        draft: false,
        labelIds: thread.labelIds,
        attachments,
        bodyState: 'available',
        listId: null,
        unsubscribe: null,
        calendarMethod: null,
        // The fake's senders authenticate as their thread's last sender does.
        fromAuthenticated: thread.lastSenderAuthenticated,
        revision: 1,
      },
      html,
      htmlWithImages: remote ? body(true) : html,
      text: [greeting, ...paragraphs, `Best, ${from.name ?? from.email}`].join('\n\n'),
      remoteImages: remote,
    });
  }
  return out;
}
