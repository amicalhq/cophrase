// SPDX-License-Identifier: Apache-2.0

// Mail contracts: reads, triage, views and senders, reminders, sending capabilities and SMTP, and
// app labels. Drafts and the rest of compose are in compose.ts; label definitions are in
// label-definition.ts.
import { idSchema, type Id } from '@cophrase/ids';
import { z } from 'zod';
import { LabelDefinition } from './label-definition.ts';

/** Entities on the change feed. Messages are not: they are read through thread detail. */
/**
 * An `https:` URL with a DNS hostname: unsubscribe links are opened or POSTed to, so `http:`,
 * `javascript:` and IP-literal hosts are refused here. The server still applies its SSRF policy
 * (no private, loopback or link-local addresses after resolution) before any one-click POST.
 */
const HttpsUrl = z.url({ protocol: /^https$/, hostname: z.regexes.domain });

export const MAIL_ENTITIES = {
  mailbox: 'mailbox',
  mailboxPreference: 'mailbox_preference',
  label: 'label',
  thread: 'thread',
  /** Per user and thread: snooze, done, screening, check-in hold. Scope `user`. */
  threadState: 'thread_state',
  /** Saved filters, built-in presets included. Scope `user`. */
  view: 'view',
  senderPreference: 'sender_preference',
} as const;

export const MailProvider = z.enum(['gmail', 'microsoft', 'imap']);
export type MailProvider = z.infer<typeof MailProvider>;

export const Address = z.object({ name: z.string().optional(), email: z.string() });
export type Address = z.infer<typeof Address>;

export const MailboxStatus = z.enum([
  'connecting',
  'syncing',
  'ready',
  'reconnect_required',
  'error',
  'removing',
]);

/** What a mailbox's provider can do; drives which UI actions exist. */
export const MailboxCapabilities = z.object({
  /** Gmail-style labels (a message can carry many). */
  multiLabel: z.boolean(),
  /** Outlook categories. */
  categories: z.boolean(),
  /** IMAP/Outlook folders: exclusive membership. */
  folders: z.boolean(),
  serverSearch: z.boolean(),
  /** Provider write-back is allowed (granted scope includes writes; IMAP read-write select). */
  write: z.boolean(),
  /**
   * Archive, trash, move and snooze are possible. False for IMAP servers without MOVE or
   * UIDPLUS (read and star still work). Absent means true.
   */
  move: z.boolean().optional(),
  /**
   * Sending is allowed (Gmail modify, compose, send or full scope; Graph `Mail.Send`; IMAP with
   * SMTP configured and its login verified). Absent means false: the composer still saves drafts
   * and shows the fix.
   */
  send: z.boolean().optional(),
  /**
   * The SMTP server rejected the stored login on a send, while `send` is false. Queued sends wait
   * and no further login is tried until a corrected login clears this. Absent means false.
   */
  smtpLoginRejected: z.boolean().optional(),
  /**
   * Where drafts live: `provider` (pushed to Gmail, Graph or the IMAP Drafts folder) or `local`
   * (kept only in CoPhrase). Absent means `local`.
   */
  draftSync: z.enum(['provider', 'local']).optional(),
  /** Largest total attachment size per message, in bytes. Absent means 25 MB. */
  maxAttachmentBytes: z.number().int().positive().optional(),
  /**
   * Calendar access derived from the granted scopes (Google `calendar`, Graph
   * `Calendars.ReadWrite`). Absent means no calendar (IMAP, or a grant without calendar scopes).
   */
  calendar: z
    .object({
      read: z.boolean(),
      write: z.boolean(),
      /** Conference links new events can get on this account. */
      conference: z.enum(['meet', 'teams']).nullable(),
      /** Google asks "Send updates to guests?"; Graph always emails attendees. */
      sendUpdatesChoice: z.boolean(),
    })
    .optional(),
  /**
   * The grant includes contacts and directory read scopes (Google People, Graph Contacts and
   * User.ReadBasic.All), so contact photos can show. False: linked before those scopes were
   * requested; the UI offers a reconnect. Absent means false (IMAP has no such scopes).
   */
  contacts: z.boolean().optional(),
  /**
   * The grant lets the app read and change automatic replies (Gmail `gmail.settings.basic`,
   * Graph `MailboxSettings.ReadWrite`). Absent means false (IMAP has no such setting).
   */
  autoReplies: z.boolean().optional(),
  /**
   * The grant lets the app create and edit the user's provider contacts (Google `contacts`,
   * Graph `Contacts.ReadWrite`). Absent means false (IMAP and read-only grants).
   */
  contactsWrite: z.boolean().optional(),
  /**
   * The grant lets the app create, rename and delete calendars (Google `calendar`, Graph
   * `Calendars.ReadWrite`). Absent means false (IMAP, CalDAV and read-only grants).
   */
  calendarManage: z.boolean().optional(),
});
export type MailboxCapabilities = z.infer<typeof MailboxCapabilities>;

/** What a linked account is used for. A mailbox always has `mail`. */
export const MAILBOX_SERVICES = ['mail', 'calendar'] as const;
export const MailboxService = z.enum(MAILBOX_SERVICES);
export type MailboxService = z.infer<typeof MailboxService>;

/** iTIP methods of a `text/calendar` part (RFC 5546). */
export const CALENDAR_METHODS = ['REQUEST', 'CANCEL', 'REPLY', 'COUNTER', 'PUBLISH'] as const;
export const CalendarMethod = z.enum(CALENDAR_METHODS);
export type CalendarMethod = z.infer<typeof CalendarMethod>;

export const SyncProgress = z.object({
  /** Oldest message time covered by local metadata; null before the first window lands. */
  coveredSince: z.string().nullable(),
  /** Configured lookback start; coverage is complete when coveredSince reaches it. */
  targetSince: z.string(),
  /** Oldest message time whose body is stored locally (full-text coverage). */
  bodiesSince: z.string().nullable(),
  messagesSynced: z.number().int().nonnegative(),
  lastSyncedAt: z.string().nullable(),
  /** Last error code, never a provider message or credential. */
  errorCode: z.string().nullable(),
});
export type SyncProgress = z.infer<typeof SyncProgress>;

export const Mailbox = z.object({
  id: idSchema('mbx'),
  organizationId: idSchema('org'),
  provider: MailProvider,
  address: z.string(),
  displayName: z.string().nullable(),
  status: MailboxStatus,
  capabilities: MailboxCapabilities,
  /** Absent means `['mail']`. `calendar` when the grant has calendar scopes and it is on. */
  services: z.array(MailboxService).optional(),
  sync: SyncProgress,
  /**
   * The member who connected it and owns it (null for a workspace-owned mailbox). Others reach a
   * mailbox only through rights a module grants (`MailboxRight`).
   */
  ownerUserId: idSchema('usr').nullable(),
  /**
   * Which account this is: the provider's stable account id where known, else the lower-cased
   * address. Two mailboxes with the same provider and key are the same account (merged views
   * show one of them).
   */
  accountKey: z.string(),
  revision: z.number().int().nonnegative(),
  createdAt: z.string(),
});
export type Mailbox = z.infer<typeof Mailbox>;

/**
 * Why a new link was refused (`ApiError.details.reason`, `conflict`; or a web OAuth callback's
 * `linkError`). `mailbox_linked_elsewhere`: the caller has the account in another of their
 * workspaces (`details.organizationId`, `details.workspaceName`). `mailbox_linked_by_member`: the
 * workspace already holds it (nobody is named). `details.address` is the account either way.
 */
export const MAILBOX_LINK_REFUSALS = [
  'mailbox_linked_elsewhere',
  'mailbox_linked_by_member',
] as const;
export type MailboxLinkRefusal = (typeof MAILBOX_LINK_REFUSALS)[number];

/**
 * What a caller may do with a mailbox. The owner holds all four; modules grant others.
 * `read`: threads, messages, bodies, attachments, search, drafts read-only, AI and MCP reads.
 * `draft`: reply drafts and triage (label, star, move, trash, spam, read). `send`: sending
 * from it. `administer`: access settings, members, re-consent, unlink, aliases, signatures; no
 * mail content.
 */
export const MAILBOX_RIGHTS = ['read', 'draft', 'send', 'administer'] as const;
export const MailboxRight = z.enum(MAILBOX_RIGHTS);
export type MailboxRight = z.infer<typeof MailboxRight>;

/**
 * Mail refusals in `ApiError.details.reason` (reasons, not error codes). `delegated_mailbox`
 * (`conflict`): core Done or archive on a delegated mailbox's thread (the module that delegated
 * it decides). `move_across_owner` (`conflict`): moving a draft between a delegated mailbox and
 * one that isn't. `not_mailbox_owner` (`forbidden`): an owner-only action by someone else.
 */
export const MAIL_REFUSALS = {
  delegated_mailbox: 'conflict',
  move_across_owner: 'conflict',
  not_mailbox_owner: 'forbidden',
} as const;
export type MailRefusal = keyof typeof MAIL_REFUSALS;

/** Per user and mailbox; grants no access. Scope `user`. */
export const MailboxPreference = z.object({
  mailboxId: idSchema('mbx'),
  userId: idSchema('usr'),
  displayName: z.string().max(120).nullable(),
  color: z
    .string()
    .regex(/^#[0-9a-f]{6}$/i)
    .nullable(),
  sortOrder: z.number().int(),
  includeInUnified: z.boolean(),
  /** The identity new mail from this mailbox uses; null: the mailbox's default alias. */
  defaultSendAsAliasId: idSchema('sas').nullable(),
  revision: z.number().int().nonnegative(),
});
export type MailboxPreference = z.infer<typeof MailboxPreference>;

/** Gmail system label IDs and IMAP special-use / Graph well-known folders map onto these. */
export const SystemLabel = z.enum([
  'inbox',
  'sent',
  'draft',
  'trash',
  'spam',
  'starred',
  'important',
  'archive',
  'all',
  'category_personal',
  'category_social',
  'category_promotions',
  'category_updates',
  'category_forums',
]);
export type SystemLabel = z.infer<typeof SystemLabel>;

/** `pending` until the provider label exists, then `active`; `error` with a safe code. */
export const LABEL_MIRROR_STATUSES = ['pending', 'active', 'error'] as const;
export const LabelMirror = z.object({
  mailboxId: idSchema('mbx'),
  status: z.enum(LABEL_MIRROR_STATUSES),
  /** A safe code (`name_taken`, a provider error code), never a provider message. */
  errorCode: z.string().max(64).nullable(),
});
export type LabelMirror = z.infer<typeof LabelMirror>;

export const Label = z.object({
  id: idSchema('lbl'),
  /** Provider labels belong to a mailbox; app/AI labels to a user or organization. */
  ownerType: z.enum(['mailbox', 'user', 'organization']),
  mailboxId: idSchema('mbx').nullable(),
  source: z.enum(['provider', 'app']),
  type: z.enum(['system', 'user']),
  systemId: SystemLabel.nullable(),
  isFolder: z.boolean(),
  name: z.string(),
  /** For nested provider labels/folders, the parent label. */
  parentId: idSchema('lbl').nullable(),
  color: z.string().nullable(),
  unreadCount: z.number().int().nonnegative(),
  totalCount: z.number().int().nonnegative(),
  /** App labels only: how the label applies itself (`filter` or `ai`); null is a plain label. */
  definition: LabelDefinition.nullable(),
  /** App labels: mirror the label to the owner's Gmail mailboxes as `AI/<name>`. */
  syncToProvider: z.boolean().default(false),
  /** App labels with `syncToProvider`: the mirror on each Gmail mailbox. */
  mirrors: z.array(LabelMirror).default([]),
  revision: z.number().int().nonnegative(),
});
export type Label = z.infer<typeof Label>;

/**
 * The form app label names are compared in, wherever labels are matched by name (merging labels
 * across workspaces, `label:` clauses resolved by name): NFC-normalized, whitespace trimmed and
 * collapsed, then case-folded without a locale (`ß` folds to `ss`, final sigma to sigma). NFC,
 * not NFKC, so names that differ in compatibility characters (`ﬁ`, full-width letters) stay
 * distinct, as people see them.
 */
export function foldLabelName(name: string): string {
  return name
    .normalize('NFC')
    .trim()
    .replace(/\s+/gu, ' ')
    .toLocaleLowerCase('und')
    .replaceAll('ß', 'ss')
    .replaceAll('ς', 'σ')
    .normalize('NFC');
}

export const LABEL_ASSIGNERS = ['provider', 'user', 'rule', 'ai'] as const;
export const LabelAssigner = z.enum(LABEL_ASSIGNERS);
export type LabelAssigner = z.infer<typeof LabelAssigner>;

/** Who put an app label on a message (thread detail; provider labels carry none). */
export const MessageLabelProvenance = z.object({
  labelId: idSchema('lbl'),
  /** `rule`: a filter label; `ai`: the labeling pass. */
  assignedBy: z.enum(['user', 'rule', 'ai']),
  runId: idSchema('run').nullable(),
  /** The model's probability, for `ai`. */
  confidence: z.number().min(0).max(1).nullable(),
});
export type MessageLabelProvenance = z.infer<typeof MessageLabelProvenance>;

export const ThreadSummary = z.object({
  id: idSchema('thr'),
  mailboxId: idSchema('mbx'),
  subject: z.string(),
  /** Senders in display order, most recent last, deduplicated. */
  participants: z.array(Address),
  snippet: z.string(),
  lastMessageAt: z.string(),
  /**
   * List sort key: the later of the last message and the last snooze wake, so a woken thread
   * surfaces at the top. Lists order by `(sortAt desc, id desc)`.
   */
  sortAt: z.string(),
  messageCount: z.number().int().positive(),
  unreadCount: z.number().int().nonnegative(),
  starred: z.boolean(),
  hasAttachments: z.boolean(),
  labelIds: z.array(idSchema('lbl')),
  /**
   * The last message's From authenticated (DMARC-aligned): brand logos may show for the last
   * sender.
   */
  lastSenderAuthenticated: z.boolean(),
  revision: z.number().int().nonnegative(),
});
export type ThreadSummary = z.infer<typeof ThreadSummary>;

export const AttachmentMeta = z.object({
  id: idSchema('att'),
  filename: z.string(),
  mimeType: z.string(),
  size: z.number().int().nonnegative(),
  /** Inline parts referenced as cid: from the HTML body. */
  contentId: z.string().nullable(),
  inline: z.boolean(),
});
export type AttachmentMeta = z.infer<typeof AttachmentMeta>;

export const Message = z.object({
  id: idSchema('msg'),
  threadId: idSchema('thr'),
  mailboxId: idSchema('mbx'),
  from: Address.nullable(),
  to: z.array(Address),
  cc: z.array(Address),
  bcc: z.array(Address),
  replyTo: z.array(Address),
  subject: z.string(),
  snippet: z.string(),
  /** Provider receipt time (Gmail internalDate, Graph receivedDateTime, IMAP INTERNALDATE). */
  internalDate: z.string(),
  unread: z.boolean(),
  starred: z.boolean(),
  draft: z.boolean(),
  labelIds: z.array(idSchema('lbl')),
  attachments: z.array(AttachmentMeta),
  bodyState: z.enum(['none', 'available']),
  /** `List-Id`, when the message came from a mailing list. */
  listId: z.string().nullable(),
  /** Validated `List-Unsubscribe` targets; null when the message has none. */
  unsubscribe: z
    .object({
      https: HttpsUrl.nullable(),
      mailto: z.string().nullable(),
      /** `List-Unsubscribe-Post: List-Unsubscribe=One-Click` was present (RFC 8058). */
      oneClick: z.boolean(),
    })
    .nullable(),
  /**
   * The iTIP method of the message's `text/calendar` part, stored at ingest. Null: no
   * invitation.
   */
  calendarMethod: CalendarMethod.nullable(),
  /** Provenance of the message's app labels. Absent: the message has none. */
  labelProvenance: z.array(MessageLabelProvenance).optional(),
  /** From authenticated (DMARC-aligned) at ingest. */
  fromAuthenticated: z.boolean(),
  revision: z.number().int().nonnegative(),
});
export type Message = z.infer<typeof Message>;

export const ThreadDetail = z.object({ thread: ThreadSummary, messages: z.array(Message) });
export type ThreadDetail = z.infer<typeof ThreadDetail>;

// ---------------------------------------------------------------------------------------------
// View queries: the search AST plus the raw string it came from. Saved views store them, and
// thread lists and search accept one inline.

const negated = { negated: z.boolean().default(false) };
export const ViewClause = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('text'), value: z.string().min(1), phrase: z.boolean(), ...negated }),
  z.object({ kind: z.enum(['from', 'to', 'subject']), value: z.string().min(1), ...negated }),
  z.object({ kind: z.literal('has'), value: z.literal('attachment'), ...negated }),
  z.object({ kind: z.literal('is'), value: z.enum(['unread', 'read', 'starred']), ...negated }),
  /**
   * Label by name (as typed in search), matched case-insensitively. The form saved views store
   * and clients send across workspaces, since each workspace has its own label ids.
   */
  z.object({ kind: z.literal('label'), value: z.string().min(1), ...negated }),
  /** Label by id (index-backed); meaningful only in the label's own workspace. */
  z.object({ kind: z.literal('label_id'), value: idSchema('lbl'), ...negated }),
  z.object({ kind: z.literal('mailbox'), value: idSchema('mbx'), ...negated }),
  /** Built-in folder: `in:inbox`, `in:sent`, ... */
  z.object({ kind: z.literal('in'), value: z.string().min(1), ...negated }),
  z.object({ kind: z.enum(['before', 'after']), value: z.iso.datetime(), ...negated }),
  /** The thread's latest message is at or after this time (index-backed; the filter bar's date). */
  z.object({ kind: z.literal('since'), value: z.iso.datetime(), ...negated }),
]);
export type ViewClause = z.infer<typeof ViewClause>;

export const ViewQueryShape = z.object({
  /** The search string the clauses were parsed from (shown and edited by the user). */
  raw: z.string().max(1000),
  /** ANDed. */
  clauses: z.array(ViewClause).max(50),
});
export type ViewQueryShape = z.infer<typeof ViewQueryShape>;

/**
 * Built-in list views; `label:<id>` selects one label or folder, `view:<id>` a saved view.
 * `held` lists Inbox threads held back by a check-in (Home's waiting preview, filtered by the
 * user's `home.preview`). `people` lists unread Inbox threads with no mailing-list message (Home's
 * "Needs you" without AI or check-ins). Inbox tabs: `split:<id>` is a view ANDed with Inbox,
 * `other` is Inbox minus every split in `user_settings.layout`.
 */
export const MailView = z.union([
  z.enum([
    'inbox',
    'all',
    'starred',
    'unread',
    'sent',
    'drafts',
    'spam',
    'trash',
    'held',
    'other',
    'people',
  ]),
  z.string().regex(/^label:lbl_[0-9a-z]{26}$/),
  z.string().regex(/^view:vw_[0-9a-z]{26}$/),
  z.string().regex(/^split:vw_[0-9a-z]{26}$/),
  /** A built-in or label view narrowed by the list's filter bar (`filterView`). */
  z.string().regex(/^filter:\{[^\n]{2,1000}\}$/),
]);
export type MailView = z.infer<typeof MailView>;

/** Most mailboxes one list request may name in `mailboxIds`. */
export const MAX_LIST_MAILBOXES = 200;

/**
 * `mailboxIds` in a query string: comma-separated mailbox ids (`mbx_a,mbx_b`), or the parameter
 * repeated. Narrows a list to those mailboxes (of the ones the caller may read in the request's
 * workspace); ids from other workspaces are ignored, so a client can send one leg per workspace.
 */
export const MailboxIdsParam = z.preprocess(
  (value) => (typeof value === 'string' ? value.split(',').filter((id) => id !== '') : value),
  z.array(idSchema('mbx')).min(1).max(MAX_LIST_MAILBOXES),
);

/**
 * `query` in a query string: a `ViewQueryShape` as JSON. Lets a client list a view, split or
 * filter that lives in another workspace (views live in the person's home) without saving it in
 * this one. Label clauses go by name (`label`), resolved in the request's workspace.
 */
export const InlineViewQueryParam = z.preprocess((value) => {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return value;
  }
}, ViewQueryShape);

/**
 * What a thread list covers, shared by the list, rank and search requests.
 *
 * - `view`: the list (default `all`). With `query`, the threads of `view` that also match it, so
 *   a split is `view=inbox` with the split's query and a saved view is `view=all` with its own.
 * - `mailboxId`: one mailbox. `mailboxIds`: several; send at most one of the two.
 * - Without either, the view is unified across the mailboxes the user includes.
 */
const threadListScope = {
  view: MailView.default('all'),
  mailboxId: idSchema('mbx').optional(),
  mailboxIds: MailboxIdsParam.optional(),
  query: InlineViewQueryParam.optional(),
};

/**
 * `GET /v1/mail/threads` (scope: `threadListScope` above). Lists order by `(sortAt desc, id desc)`;
 * a client merging lists from several workspaces merges by the same key (`threadSortKey`).
 */
export const ThreadListQuery = z.object({
  ...threadListScope,
  /**
   * Sort-key cursor from a previous page's `next`, or a row's `threadSortKey`, to list the rows
   * after that row; boundary ties are included.
   */
  after: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});
export type ThreadListQuery = z.infer<typeof ThreadListQuery>;

/**
 * A thread's list sort key, as `after` and `sortKey` accept it: base64url of the JSON
 * `[sortAt in epoch milliseconds, thread id]`. The same form as a list page's `next`, so a client
 * can start a page after any row it holds.
 */
export function threadSortKey(thread: Pick<ThreadSummary, 'id' | 'sortAt'>): string {
  const json = JSON.stringify([Date.parse(thread.sortAt), thread.id]);
  return btoa(json).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

/**
 * `GET /v1/mail/threads/rank` (scope as the list): how many rows of the list sort before
 * `sortKey` (a `threadSortKey`, exclusive). A list merged from several workspaces finds a row's
 * position as the sum of each leg's rank.
 */
export const ThreadRankQuery = z.object({ ...threadListScope, sortKey: z.string().min(1) });
export type ThreadRankQuery = z.infer<typeof ThreadRankQuery>;
export const ThreadRankResponse = z.object({ rank: z.number().int().nonnegative() });
export type ThreadRankResponse = z.infer<typeof ThreadRankResponse>;

export const ThreadListResponse = z.object({
  threads: z.array(ThreadSummary),
  next: z.string().nullable(),
});
export type ThreadListResponse = z.infer<typeof ThreadListResponse>;

/** `GET /v1/mail/threads/count` (scope as the list): how many threads the list holds. */
export const ThreadCountQuery = z.object({ ...threadListScope });
export type ThreadCountQuery = z.infer<typeof ThreadCountQuery>;
export const ThreadCountResponse = z.object({ total: z.number().int(), unread: z.number().int() });

/** `GET /v1/mail/threads/position` (scope as the list): a thread's index in the list. */
export const ThreadPositionQuery = z.object({ ...threadListScope, threadId: idSchema('thr') });
export type ThreadPositionQuery = z.infer<typeof ThreadPositionQuery>;
export const ThreadPositionResponse = z.object({ index: z.number().int().nullable() });

/**
 * `GET /v1/mail/threads/anchor?view=&mailboxId=&mailboxIds=&query=&index=`: the `after` cursor
 * that starts a window at row `index` (1-based: the sort key of row `index - 1`), so a client
 * can open a window anywhere in a long list. `null` when the list has fewer than `index` rows.
 * `mailboxIds` and `query` narrow the list as they do for `GET /v1/mail/threads`.
 */
export const ThreadAnchorQuery = z.object({
  view: MailView,
  mailboxId: idSchema('mbx').optional(),
  mailboxIds: MailboxIdsParam.optional(),
  query: InlineViewQueryParam.optional(),
  index: z.coerce.number().int().min(1),
});
export const ThreadAnchorResponse = z.object({ cursor: z.string().nullable() });

/** `GET /v1/mail/messages/:id/body`. HTML is sanitized; remote images are placeholders unless allowed. */
export const MessageBodyQuery = z.object({
  remoteImages: z.enum(['block', 'allow']).default('block'),
});
export const MessageBody = z.object({
  html: z.string().nullable(),
  text: z.string().nullable(),
  /** Number of remote images blocked in this rendering. */
  remoteImages: z.number().int().nonnegative(),
  /** Remote images are allowed in this rendering (asked for, or the sender is allowed). */
  remoteImagesAllowed: z.boolean().optional(),
  policyVersion: z.number().int(),
});
export type MessageBody = z.infer<typeof MessageBody>;

/**
 * `GET /v1/mail/search`: Gmail-style operators (from:, to:, subject:, has:attachment, is:unread,
 * ...). `mailboxIds` narrows to several mailboxes (as for lists, at most one of it and
 * `mailboxId`); `query` is an inline view query ANDed with `q`, so a search inside a view that
 * lives in another workspace needs no saved view here.
 */
export const SearchQuery = z.object({
  q: z.string().min(1).max(1000),
  mailboxId: idSchema('mbx').optional(),
  mailboxIds: MailboxIdsParam.optional(),
  query: InlineViewQueryParam.optional(),
  after: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});
export const SearchResponse = z.object({
  threads: z.array(ThreadSummary),
  next: z.string().nullable(),
  /** `partial` when local coverage does not span the query and provider results were merged. */
  coverage: z.enum(['complete', 'partial']),
  providerFallback: z.boolean(),
});
export type SearchResponse = z.infer<typeof SearchResponse>;

/** Providers linked with OAuth (the `:provider` of the OAuth routes). */
export const OAuthProvider = z.enum(['gmail', 'microsoft']);
export type OAuthProvider = z.infer<typeof OAuthProvider>;

/** `POST /v1/mail/oauth/:provider/start` (provider: gmail | microsoft). */
export const OAuthStartRequest = z.object({
  /**
   * `desktop` uses a loopback redirect owned by the desktop main process.
   * `web` uses the server's callback, which returns to the page that started it. `connected_desktop` (a
   * desktop client that reaches the server over the network with its client session) also uses
   * the server's callback, opened in the system browser: it needs the same user signed in there,
   * and its page says to return to the app.
   */
  client: z.enum(['desktop', 'web', 'connected_desktop']),
  /** Optional bring-your-own OAuth client; the built-in one when omitted. */
  oauthClientId: idSchema('oac').optional(),
  loginHint: z.string().max(320).optional(),
  /**
   * Desktop only, required there: the loopback redirect the main process listens on, exactly
   * `http://127.0.0.1:<port>/callback`. Web flows always use the server's callback route.
   */
  redirectUri: z.string().max(64).optional(),
});
export const OAuthStartResponse = z.object({
  flowId: idSchema('oaf'),
  authorizeUrl: z.url(),
  /** Desktop: the redirect URI the main process must listen on. */
  redirectUri: z.url(),
});
/** Desktop completes a flow by handing the loopback query back to the server. */
export const OAuthCompleteRequest = z.object({
  flowId: idSchema('oaf'),
  code: z.string().optional(),
  state: z.string(),
  error: z.string().optional(),
});
export const OAuthCompleteResponse = z.object({ mailboxId: idSchema('mbx') });

/** Bring-your-own OAuth client (a user's own Google or Microsoft app registration). */
export const CreateOAuthClientPayload = z.object({
  id: idSchema('oac'),
  provider: OAuthProvider,
  /** `desktop`: a native public client (loopback redirects); `web`: the server callback. */
  kind: z.enum(['desktop', 'web']),
  clientId: z.string().min(1).max(512),
  /** Stored only encrypted; never echoed back. Omit for public clients. */
  clientSecret: z.string().min(1).max(1024).optional(),
});
export const DeleteOAuthClientPayload = z.object({ id: idSchema('oac') });

/** A saved OAuth client as its owner sees it. The client secret is never returned. */
export const OAuthClientSummary = z.object({
  id: idSchema('oac'),
  provider: OAuthProvider,
  kind: z.enum(['desktop', 'web']),
  clientId: z.string(),
  createdAt: z.iso.datetime(),
  /** The caller's mailboxes whose sign-in this client issued; deleting it ends their sync. */
  mailboxIds: z.array(idSchema('mbx')),
});
export type OAuthClientSummary = z.infer<typeof OAuthClientSummary>;

/**
 * `GET /v1/mail/oauth/clients`: the caller's saved OAuth clients, newest first, and the scopes a
 * link requests per provider (what a person adds to their own app registration).
 */
export const OAuthClientsResponse = z.object({
  clients: z.array(OAuthClientSummary),
  scopes: z.object({ gmail: z.array(z.string()), microsoft: z.array(z.string()) }),
});
export type OAuthClientsResponse = z.infer<typeof OAuthClientsResponse>;

export const MAIL_COMMANDS = {
  linkImap: 'mail.mailbox.link_imap',
  remove: 'mail.mailbox.remove',
  updatePreference: 'mail.mailbox_preference.update',
  resync: 'mail.mailbox.resync',
  createOAuthClient: 'mail.oauth_client.create',
  deleteOAuthClient: 'mail.oauth_client.delete',
  archive: 'mail.thread.archive',
  trash: 'mail.thread.trash',
  move: 'mail.thread.move',
  setLabels: 'mail.thread.set_labels',
  setRead: 'mail.thread.set_read',
  setStarred: 'mail.thread.set_starred',
  snooze: 'mail.thread.snooze',
  undo: 'mail.command.undo',
  createView: 'mail.view.create',
  updateView: 'mail.view.update',
  deleteView: 'mail.view.delete',
  setSenderPreference: 'mail.sender_preference.set',
  deleteSenderPreference: 'mail.sender_preference.delete',
  unsubscribe: 'mail.unsubscribe',
  setReminder: 'mail.thread.set_reminder',
  setSmtp: 'mail.mailbox.set_smtp',
  setServices: 'mail.mailbox.set_services',
  /** Automatic replies, written to the provider. */
  setAutoReply: 'mail.auto_reply.set',
  /** App labels only (provider labels are refused `forbidden`). */
  createLabel: 'mail.label.create',
  updateLabel: 'mail.label.update',
  deleteLabel: 'mail.label.delete',
  /** Internal: issued by the AI runtime through the in-process runner, refused over HTTP. */
  setAppLabels: 'mail.message.set_app_labels',
} as const;

// ---------------------------------------------------------------------------------------------
// App labels. Owned by the user; memberships are local and never written back.

const LabelName = z.string().trim().min(1).max(100);
const LabelColor = z
  .string()
  .regex(/^#[0-9a-f]{6}$/i)
  .nullable();

/** At most `MAX_AI_LABELS` active AI labels per owner: the server refuses the next one. */
export const CreateLabelPayload = z.strictObject({
  id: idSchema('lbl'),
  name: LabelName,
  color: LabelColor.optional(),
  definition: LabelDefinition.nullable().optional(),
});
export type CreateLabelPayload = z.infer<typeof CreateLabelPayload>;

/**
 * Omitted fields keep their value; `definition: null` makes it a plain label. `syncToProvider`
 * (the caller's own app labels) mirrors it to the owner's Gmail mailboxes, or removes the mirror.
 */
export const UpdateLabelPayload = z.strictObject({
  id: idSchema('lbl'),
  name: LabelName.optional(),
  color: LabelColor.optional(),
  definition: LabelDefinition.nullable().optional(),
  syncToProvider: z.boolean().optional(),
});
export type UpdateLabelPayload = z.infer<typeof UpdateLabelPayload>;

/** Removes the label and its memberships; views naming it then match nothing. */
export const DeleteLabelPayload = z.strictObject({ id: idSchema('lbl') });

/** Messages per `mail.message.set_app_labels` command. */
export const MAX_APP_LABEL_MESSAGES = 100;

/**
 * `mail.message.set_app_labels` (internal): sets app-label memberships per message, recomputes the
 * threads and records `app_label_assignments`. AI assignments need the run id.
 */
export const SetAppLabelsPayload = z
  .strictObject({
    runId: idSchema('run').optional(),
    messages: z
      .array(
        z.strictObject({
          messageId: idSchema('msg'),
          add: z
            .array(
              z.strictObject({
                labelId: idSchema('lbl'),
                assignedBy: z.enum(['user', 'rule', 'ai']),
                confidence: z.number().min(0).max(1).optional(),
              }),
            )
            .max(30)
            .default([]),
          remove: z.array(idSchema('lbl')).max(30).default([]),
        }),
      )
      .min(1)
      .max(MAX_APP_LABEL_MESSAGES),
  })
  .refine(
    (v) =>
      v.runId !== undefined || v.messages.every((m) => m.add.every((a) => a.assignedBy !== 'ai')),
    { message: 'AI assignments need a run id', path: ['runId'] },
  );
export type SetAppLabelsPayload = z.infer<typeof SetAppLabelsPayload>;

/**
 * `mail.mailbox.set_services`: turns calendar on or off for a linked account. `mail` is always
 * kept; `calendar` needs a grant with calendar scopes. Turning calendar off cancels its queued
 * changes and purges its calendars.
 */
export const SetMailboxServicesPayload = z.strictObject({
  mailboxId: idSchema('mbx'),
  services: z
    .array(MailboxService)
    .min(1)
    .max(MAILBOX_SERVICES.length)
    .refine((list) => list.includes('mail'), 'mail cannot be turned off')
    .refine((list) => new Set(list).size === list.length, 'Services must be unique'),
});
export type SetMailboxServicesPayload = z.infer<typeof SetMailboxServicesPayload>;

/** SMTP submission: 465 is implicit TLS, 587 STARTTLS (required); port 25 is refused. */
export const SmtpServer = z
  .object({
    host: z.string().min(1).max(253),
    port: z.union([z.literal(465), z.literal(587)]),
    security: z.enum(['tls', 'starttls']),
  })
  .refine(
    (value) => (value.port === 465) === (value.security === 'tls'),
    'Port 465 uses TLS; port 587 uses STARTTLS',
  );
export type SmtpServer = z.infer<typeof SmtpServer>;

export const LinkImapPayload = z.object({
  mailboxId: idSchema('mbx'),
  address: z.email(),
  displayName: z.string().max(120).optional(),
  imap: z.object({
    host: z.string().min(1),
    port: z.number().int().min(1).max(65535),
    security: z.enum(['tls', 'starttls']),
  }),
  smtp: SmtpServer.optional(),
  username: z.string().min(1),
  /** Sent once over the command channel and stored only encrypted; never echoed back. */
  password: z.string().min(1),
  /** Separate SMTP login; the IMAP username and password are used when omitted. */
  smtpUsername: z.string().min(1).optional(),
  /** Stored only encrypted (a second secret); never echoed back. */
  smtpPassword: z.string().min(1).optional(),
  /**
   * Also sync the account's CalDAV calendar with the same password (iCloud): the server's
   * entry point and, when it differs from the IMAP username, the CalDAV login.
   */
  caldav: z
    .object({
      url: z.url({ protocol: /^https?$/ }).max(2000),
      username: z.string().min(1).max(320).optional(),
    })
    .optional(),
});
export type LinkImapPayload = z.infer<typeof LinkImapPayload>;
export const RemoveMailboxPayload = z.object({ mailboxId: idSchema('mbx') });
export const ResyncMailboxPayload = z.object({ mailboxId: idSchema('mbx') });
export const UpdateMailboxPreferencePayload = z.object({
  mailboxId: idSchema('mbx'),
  displayName: z.string().max(120).nullable().optional(),
  color: z
    .string()
    .regex(/^#[0-9a-f]{6}$/i)
    .nullable()
    .optional(),
  sortOrder: z.number().int().optional(),
  includeInUnified: z.boolean().optional(),
  defaultSendAsAliasId: idSchema('sas').nullable().optional(),
});

/**
 * `mail.mailbox.set_smtp`: adds or changes an IMAP mailbox's SMTP server. The login is verified
 * (no mail is sent) before anything is stored. Credentials default to the IMAP ones. The
 * command declares `password` a secret payload field (kept out of the idempotency digest), as
 * `mail.mailbox.link_imap` does for `password` and `smtpPassword`.
 */
export const SetSmtpPayload = z
  .strictObject({
    mailboxId: idSchema('mbx'),
    host: z.string().min(1).max(253),
    port: z.union([z.literal(465), z.literal(587)]),
    security: z.enum(['tls', 'starttls']),
    username: z.string().min(1).optional(),
    /** Stored only encrypted; never echoed back. */
    password: z.string().min(1).optional(),
  })
  .refine(
    (value) => (value.port === 465) === (value.security === 'tls'),
    'Port 465 uses TLS; port 587 uses STARTTLS',
  );
export type SetSmtpPayload = z.infer<typeof SetSmtpPayload>;
export const SMTP_CHECK_RESULTS = [
  'ok',
  'auth_failed',
  'tls_required',
  'unreachable',
  'host_refused',
] as const;
export const SetSmtpResult = z.object({ status: z.enum(SMTP_CHECK_RESULTS) });
export type SetSmtpResult = z.infer<typeof SetSmtpResult>;

// ---------------------------------------------------------------------------------------------
// Triage. Commands set state, never toggle. Threads expand to the messages known when
// the command runs; later mail is untouched.

/** At most this many threads (or messages) per command; clients split larger selections. */
export const MAX_TRIAGE_TARGETS = 100;

const ThreadIds = z.array(idSchema('thr')).min(1).max(MAX_TRIAGE_TARGETS);
const MessageIds = z.array(idSchema('msg')).min(1).max(MAX_TRIAGE_TARGETS);

/** Shared by the commands of one bulk action, so one undo reverts all of them. */
const UndoGroup = { undoGroupId: idSchema('udg').optional() };

export const ArchiveThreadsPayload = z.strictObject({
  threadIds: ThreadIds,
  archived: z.boolean(),
  /** Done: archive and record `done_at` (and clear any snooze). Only with `archived: true`. */
  done: z.boolean().optional(),
  ...UndoGroup,
});
export type ArchiveThreadsPayload = z.infer<typeof ArchiveThreadsPayload>;

export const TrashThreadsPayload = z.strictObject({
  threadIds: ThreadIds,
  trashed: z.boolean(),
  ...UndoGroup,
});

/** Folder move; on Gmail, add the target label and remove Inbox. Spam is a move to `spam`. */
export const MoveThreadsPayload = z.strictObject({
  threadIds: ThreadIds,
  labelId: idSchema('lbl'),
  ...UndoGroup,
});

export const SetThreadLabelsPayload = z
  .strictObject({
    threadIds: ThreadIds,
    add: z.array(idSchema('lbl')).max(20).default([]),
    remove: z.array(idSchema('lbl')).max(20).default([]),
    ...UndoGroup,
  })
  .refine((value) => value.add.length + value.remove.length > 0, 'Nothing to change')
  .refine(
    (value) => !value.add.some((id) => value.remove.includes(id)),
    'A label cannot be added and removed at once',
  );

/** Read and star take threads (list) or messages (reader), never both. */
function flagPayload<K extends string>(key: K) {
  const value = { [key]: z.boolean() } as { [P in K]: z.ZodBoolean };
  return z.union([
    z.strictObject({ threadIds: ThreadIds, ...value, ...UndoGroup }),
    z.strictObject({ messageIds: MessageIds, ...value, ...UndoGroup }),
  ]);
}
export const SetReadPayload = flagPayload('read');
export type SetReadPayload = z.infer<typeof SetReadPayload>;
export const SetStarredPayload = flagPayload('starred');
export type SetStarredPayload = z.infer<typeof SetStarredPayload>;

/** Snoozing archives; `until: null` unsnoozes (back to Inbox). */
export const SnoozeThreadsPayload = z.strictObject({
  threadIds: ThreadIds,
  until: z.iso.datetime({ offset: true }).nullable(),
  ...UndoGroup,
});

/** `mail.thread.set_reminder`: `at: null` clears the reminder. Result: the thread state. */
export const SetReminderPayload = z.strictObject({
  threadId: idSchema('thr'),
  at: z.iso.datetime({ offset: true }).nullable(),
  /** Default true: a reply from anyone but the user clears it. */
  ifNoReply: z.boolean().optional(),
});
export type SetReminderPayload = z.infer<typeof SetReminderPayload>;

export const UndoPayload = z.union([
  z.strictObject({ commandIds: z.array(idSchema('cmd')).min(1).max(50) }),
  z.strictObject({ undoGroupId: idSchema('udg') }),
]);

export const TRIAGE_SKIP_REASONS = [
  /** The mailbox's grant has no write scope yet ("Allow changes"). */
  'no_write_access',
  'reconnect_required',
  /** IMAP without MOVE or UIDPLUS: only read and star work. */
  'move_unsupported',
  /** Unknown, removed or not accessible. */
  'not_found',
  /** Undo: a later command changed it. */
  'superseded',
  /** A private app label on a mailbox its owner does not own (never set there). */
  'forbidden',
  /** Done or archive on a delegated mailbox: the module that delegated it decides. */
  'delegated_mailbox',
] as const;

/** `result` of every triage command and of undo. */
export const TriageResult = z.object({
  /** Threads (or messages) changed. */
  affected: z.number().int().nonnegative(),
  skipped: z.array(z.object({ id: z.string(), reason: z.enum(TRIAGE_SKIP_REASONS) })),
});
export type TriageResult = z.infer<typeof TriageResult>;

/** Per user and thread (entity id: the thread id). */
export const ThreadState = z.object({
  threadId: idSchema('thr'),
  userId: idSchema('usr'),
  mailboxId: idSchema('mbx'),
  snoozedUntil: z.string().nullable(),
  wokeAt: z.string().nullable(),
  doneAt: z.string().nullable(),
  /** Screener: `pending` is hidden from Inbox and shown in Screener; `blocked` is archived. */
  screen: z.enum(['pending', 'blocked']).nullable(),
  /** When the thread entered the Inbox with new mail; held while later than the checkpoint. */
  heldSince: z.string().nullable(),
  /** Follow-up reminder: the thread returns to the Inbox at this time. */
  remindAt: z.string().nullable(),
  /** The reminder is cleared by a reply from anyone but the user. */
  remindIfNoReply: z.boolean(),
  /** Who set the reminder: the user or an AI run. */
  remindSetBy: z.enum(['user', 'ai']),
  revision: z.number().int().nonnegative(),
});
export type ThreadState = z.infer<typeof ThreadState>;

// ---------------------------------------------------------------------------------------------
// Views: saved filters over mail (the query shape is above, with the thread lists).

// Filter views: the filter bar over a list. The base view's own clauses ANDed with the filters
// make an ordinary view query, so lists keep their scope (unified mailboxes), the Inbox hold
// and screener, thread-level read state, counts where every clause is index-backed, and triage.

/** Lists the filter bar can narrow. */
export const FILTER_BASES = ['inbox', 'all', 'starred', 'unread', 'sent'] as const;
export const FilterBase = z.union([
  z.enum(FILTER_BASES),
  z.string().regex(/^label:lbl_[0-9a-z]{26}$/),
]);
export type FilterBase = z.infer<typeof FilterBase>;

/** What the filter bar adds: a label by name, read state and a lower date bound. */
export const FilterClause = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('label'),
    value: z.string().min(1).max(200),
    negated: z.literal(false),
  }),
  z.object({ kind: z.literal('is'), value: z.enum(['unread', 'read']), negated: z.literal(false) }),
  z.object({ kind: z.literal('since'), value: z.iso.datetime(), negated: z.literal(false) }),
]);
export type FilterClause = z.infer<typeof FilterClause>;

export const FilterViewSpec = z.strictObject({
  base: FilterBase,
  clauses: z.array(FilterClause).min(1).max(3),
});
export type FilterViewSpec = z.infer<typeof FilterViewSpec>;

/** The `filter:` view for a base view and its filters. */
export function filterView(spec: FilterViewSpec): MailView {
  return `filter:${JSON.stringify(spec)}`;
}

/** The spec of a `filter:` view; undefined for other views and malformed ones. */
export function parseFilterView(view: string): FilterViewSpec | undefined {
  if (!view.startsWith('filter:')) return undefined;
  try {
    const spec = FilterViewSpec.safeParse(JSON.parse(view.slice('filter:'.length)));
    return spec.success ? spec.data : undefined;
  } catch {
    return undefined;
  }
}

/** The base view of a filter view (the view itself otherwise): what triage and empty states use. */
export function baseView(view: MailView): MailView {
  return parseFilterView(view)?.base ?? view;
}

/** The view query of a filter view: the base view's clauses, then the filters. */
export function filterViewClauses(spec: FilterViewSpec): ViewClause[] {
  const base: ViewClause[] = spec.base.startsWith('label:')
    ? [{ kind: 'label_id', value: spec.base.slice('label:'.length) as Id<'lbl'>, negated: false }]
    : ({
        inbox: [{ kind: 'in', value: 'inbox', negated: false }],
        all: [],
        starred: [{ kind: 'is', value: 'starred', negated: false }],
        unread: [{ kind: 'is', value: 'unread', negated: false }],
        sent: [{ kind: 'in', value: 'sent', negated: false }],
      }[spec.base as (typeof FILTER_BASES)[number]] as ViewClause[]);
  return [...base, ...spec.clauses];
}

export const VIEW_PRESETS = [
  'inbox',
  'mailbox_inbox',
  'starred',
  'done',
  'snoozed',
  'screener',
  'sent',
  'drafts',
  'spam',
  'trash',
  'all',
] as const;

export const View = z.object({
  id: idSchema('vw'),
  userId: idSchema('usr'),
  name: z.string().min(1).max(120),
  icon: z.string().max(64).nullable(),
  color: z
    .string()
    .regex(/^#[0-9a-f]{6}$/i)
    .nullable(),
  query: ViewQueryShape,
  /**
   * The mailboxes the view covers, in any of the person's workspaces (views live in the home).
   * Null: every included mailbox. Empty: none
   * (its mailboxes were unlinked, or the person chose none). A mailbox that goes away drops out.
   */
  mailboxIds: z.array(idSchema('mbx')).max(MAX_LIST_MAILBOXES).nullable(),
  groupBy: z.enum(['none', 'sender', 'domain', 'date']),
  /** Built-in view (null for user-created). `mailbox_inbox` views carry their mailbox clause. */
  presetKey: z.enum(VIEW_PRESETS).nullable(),
  hidden: z.boolean(),
  position: z.number().int(),
  revision: z.number().int().nonnegative(),
});
export type View = z.infer<typeof View>;

export const CreateViewPayload = z.strictObject({
  id: idSchema('vw'),
  name: z.string().min(1).max(120),
  icon: z.string().max(64).nullable().optional(),
  color: z
    .string()
    .regex(/^#[0-9a-f]{6}$/i)
    .nullable()
    .optional(),
  query: ViewQueryShape,
  /** Null or left out: every included mailbox; empty: none. */
  mailboxIds: z.array(idSchema('mbx')).max(MAX_LIST_MAILBOXES).nullable().optional(),
  groupBy: z.enum(['none', 'sender', 'domain', 'date']).optional(),
  position: z.number().int().optional(),
});
export const UpdateViewPayload = z.strictObject({
  id: idSchema('vw'),
  name: z.string().min(1).max(120).optional(),
  icon: z.string().max(64).nullable().optional(),
  color: z
    .string()
    .regex(/^#[0-9a-f]{6}$/i)
    .nullable()
    .optional(),
  query: ViewQueryShape.optional(),
  /** Left out: unchanged; null: every included mailbox; empty: none. */
  mailboxIds: z.array(idSchema('mbx')).max(MAX_LIST_MAILBOXES).nullable().optional(),
  groupBy: z.enum(['none', 'sender', 'domain', 'date']).optional(),
  hidden: z.boolean().optional(),
  position: z.number().int().optional(),
});
/** Built-in views cannot be deleted, only hidden. */
export const DeleteViewPayload = z.strictObject({ id: idSchema('vw') });

// ---------------------------------------------------------------------------------------------
// Senders. Most specific match wins (address over domain). Addresses and domains are lowercased.

export const SenderMatch = z.discriminatedUnion('type', [
  z.object({ type: z.literal('address'), value: z.email().toLowerCase() }),
  z.object({
    type: z.literal('domain'),
    value: z
      .string()
      .toLowerCase()
      .regex(/^(?=.{1,253}$)([a-z0-9-]{1,63}\.)+[a-z]{2,63}$/),
  }),
]);
export type SenderMatch = z.infer<typeof SenderMatch>;

export const SenderPreference = z.object({
  id: idSchema('spr'),
  userId: idSchema('usr'),
  match: SenderMatch,
  /** Screener decision; null leaves the sender unscreened. */
  screener: z.enum(['allow', 'block']).nullable(),
  priority: z.enum(['vip', 'normal', 'low']).nullable(),
  remoteImages: z.enum(['allow', 'block']).nullable(),
  revision: z.number().int().nonnegative(),
});
export type SenderPreference = z.infer<typeof SenderPreference>;

/** Upsert by match; omitted fields keep their value, null clears one. */
export const SetSenderPreferencePayload = z.strictObject({
  match: SenderMatch,
  screener: z.enum(['allow', 'block']).nullable().optional(),
  priority: z.enum(['vip', 'normal', 'low']).nullable().optional(),
  remoteImages: z.enum(['allow', 'block']).nullable().optional(),
});
export const DeleteSenderPreferencePayload = z.strictObject({ id: idSchema('spr') });

/** Runs only on the user's click. One-click lists get a server POST; others a browser link. */
export const UnsubscribePayload = z.strictObject({ messageId: idSchema('msg') });
export const UnsubscribeResult = z.discriminatedUnion('method', [
  z.object({
    method: z.literal('one_click'),
    status: z.enum(['confirmed', 'requested', 'failed']),
    host: z.string(),
  }),
  /** The client opens `url` in the system browser after confirming `host`. */
  z
    .object({ method: z.literal('browser'), url: HttpsUrl, host: z.string() })
    .refine((v) => new URL(v.url).hostname === v.host, {
      message: 'host must be the URL hostname',
      path: ['host'],
    }),
  /** `mailto:` only (until send exists) or no usable header. */
  z.object({ method: z.literal('unavailable'), reason: z.enum(['mailto_only', 'none']) }),
]);
export type UnsubscribeResult = z.infer<typeof UnsubscribeResult>;
