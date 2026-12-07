// SPDX-License-Identifier: AGPL-3.0-only

// The mail read API and mail commands for FakeServer, over a generated dataset.
import type { Message, VIEW_PRESETS } from '@cophrase/contracts';
import {
  ArchiveThreadsPayload,
  checkpoint,
  CreateLabelPayload,
  CreateViewPayload,
  DeleteLabelPayload,
  UpdateLabelPayload,
  defaultUserSetting,
  DeleteViewPayload,
  HomeSetting,
  LayoutSetting,
  LinkImapPayload,
  UpdateViewPayload,
  MAIL_COMMANDS,
  NO_ARCHIVE_FOLDER_CODE,
  MAIL_ENTITIES,
  MailView,
  MoveThreadsPayload,
  SetReadPayload,
  SetStarredPayload,
  SetThreadLabelsPayload,
  SnoozeThreadsPayload,
  TrashThreadsPayload,
  UndoPayload,
  type NotificationData,
  type TriageResult,
  RemoveMailboxPayload,
  ResyncMailboxPayload,
  SetMailboxServicesPayload,
  SetSmtpPayload,
  UpdateMailboxPreferencePayload,
  type CommandResponse,
  type SetSmtpResult,
  type Label,
  type Mailbox,
  type MailboxPreference,
  type ScopeType,
  type SearchResponse,
  type ThreadState,
  type ThreadSummary,
  type TransportResponse,
  type View,
  type ViewClause,
} from '@cophrase/contracts';
import { newId, type Id } from '@cophrase/ids';
import { triageBlock } from '../mail/availability.ts';
import {
  applyOptimistic,
  MOVING_COMMANDS,
  SystemLabels,
  triageState,
  type TriageCommand,
  type TriageState,
} from '../mail/optimistic.ts';
import { compareThreads, isCountedSource, threadInView, type ViewContext } from '../mail/views.ts';
import {
  buildMailbox,
  DEFAULT_MAILBOXES,
  deterministicId,
  LIST_SENDER_DOMAINS,
  generateMessages,
  generateThreads,
  prng,
  SAMPLE_PNG,
  type FakeMailboxSpec,
  type GeneratedMessage,
  type MailboxData,
  type ThreadSeed,
} from './mail-dataset.ts';
import { FakeOAuth, type FakeOAuthOptions } from './fake-oauth.ts';

export interface FakeMailOptions {
  /** Generated threads across all mailboxes. Default 240. Up to 100,000 is practical. */
  threads?: number;
  mailboxes?: readonly FakeMailboxSpec[];
  seed?: number;
  /** Reference time for generated dates (ms). Default: a fixed date, for reproducibility. */
  now?: number;
  /** Fixture threads at the top of the first mailbox's inbox (rich body, conversation, script vectors). Default true. */
  fixtures?: boolean;
  /** OAuth linking: whether Google has a built-in client, and the scopes reported (fake-oauth.ts). */
  oauth?: FakeOAuthOptions;
}

export const FAKE_MAIL_NOW = Date.parse('2026-11-03T16:00:00.000Z');

export interface MailHost {
  organizationId: Id<'org'>;
  userId: Id<'usr'>;
  append(change: {
    scopeType: ScopeType;
    scopeId: string;
    entity: string;
    entityId: string;
    op: 'upsert' | 'delete';
    revision: number;
    data?: unknown;
    commandId?: Id<'cmd'>;
  }): string;
  /** Write a `notification` for the user (write-back failures, snooze wakes). */
  notify?(data: NotificationData): void;
  /** A stored user setting's value (Home check-ins, layout splits), when the host keeps them. */
  setting?: (key: 'home' | 'layout') => unknown;
  /** The host's clock for check-in checkpoints. Default `Date.now`. */
  clock?: () => number;
}

type PresetKey = (typeof VIEW_PRESETS)[number];
const FAKE_PRESETS: { key: PresetKey; name: string; raw: string; clauses: ViewClause[] }[] = [
  {
    key: 'inbox',
    name: 'Inbox',
    raw: 'in:inbox',
    clauses: [{ kind: 'in', value: 'inbox', negated: false }],
  },
  {
    key: 'starred',
    name: 'Starred',
    raw: 'is:starred',
    clauses: [{ kind: 'is', value: 'starred', negated: false }],
  },
  { key: 'done', name: 'Done', raw: '', clauses: [] },
  { key: 'snoozed', name: 'Snoozed', raw: '', clauses: [] },
  { key: 'screener', name: 'Screener', raw: '', clauses: [] },
  {
    key: 'sent',
    name: 'Sent',
    raw: 'in:sent',
    clauses: [{ kind: 'in', value: 'sent', negated: false }],
  },
  {
    key: 'drafts',
    name: 'Drafts',
    raw: 'in:drafts',
    clauses: [{ kind: 'in', value: 'drafts', negated: false }],
  },
  { key: 'all', name: 'All mail', raw: '', clauses: [] },
  {
    key: 'spam',
    name: 'Spam',
    raw: 'in:spam',
    clauses: [{ kind: 'in', value: 'spam', negated: false }],
  },
  {
    key: 'trash',
    name: 'Trash',
    raw: 'in:trash',
    clauses: [{ kind: 'in', value: 'trash', negated: false }],
  },
];

/** Search-path clauses over a summary (the fake has no message index). */
function fakeSearchClause(thread: ThreadSummary, clause: ViewClause): boolean | undefined {
  const people = thread.participants.map((p) => `${p.name ?? ''} ${p.email}`.toLowerCase());
  switch (clause.kind) {
    case 'from':
    case 'to':
      return people.some((p) => p.includes(clause.value.toLowerCase()));
    case 'subject':
      return thread.subject.toLowerCase().includes(clause.value.toLowerCase());
    case 'text':
      return `${thread.subject} ${thread.snippet} ${people.join(' ')}`
        .toLowerCase()
        .includes(clause.value.toLowerCase());
    case 'before':
      return thread.lastMessageAt < clause.value;
    case 'after':
      return thread.lastMessageAt >= clause.value;
    default:
      return undefined;
  }
}

/** What one triage command changed, for undo and simulated write-back failures. */
interface TriageEffect {
  threadId: Id<'thr'>;
  before: TriageState;
  after: TriageState;
  stateBefore: ThreadState | undefined;
  stateAfter: ThreadState | undefined;
}

interface TriageRecord {
  undoGroupId: Id<'udg'> | undefined;
  effects: TriageEffect[];
}

/** Gmail system labels a label payload may never name, and moves never target. */
const NOT_MOVABLE = new Set(['sent', 'draft', 'starred', 'all', 'important']);

/** `mail.mailbox.set_smtp` outcomes chosen by the SMTP host's prefix. */
const SMTP_FAILURES: readonly (readonly [string, SetSmtpResult['status']])[] = [
  ['fail.', 'auth_failed'],
  ['tls.', 'tls_required'],
  ['down.', 'unreachable'],
  ['private.', 'host_refused'],
];

type Respond = (
  status: number,
  body: unknown,
  headers?: Record<string, string>,
) => TransportResponse;

interface ThreadEntry {
  summary: ThreadSummary;
  seed: ThreadSeed;
}

const encodeCursor = (t: Pick<ThreadSummary, 'sortAt' | 'id'>) =>
  btoa(`${t.sortAt}|${t.id}`).replaceAll('=', '');

function decodeCursor(cursor: string): { sortAt: string; id: string } | undefined {
  // A `threadSortKey` (base64url JSON `[sortAt ms, id]`), as clients send after any row.
  try {
    const json = JSON.parse(atob(cursor.replaceAll('-', '+').replaceAll('_', '/'))) as unknown;
    if (Array.isArray(json) && typeof json[0] === 'number' && typeof json[1] === 'string')
      return { sortAt: new Date(json[0]).toISOString(), id: json[1] };
  } catch {
    // Not a sort key: this fake's own page cursor.
  }
  try {
    const [sortAt, id] = atob(cursor).split('|');
    return sortAt && id ? { sortAt, id } : undefined;
  } catch {
    return undefined;
  }
}

/** Index of the first thread that sorts strictly after the cursor key. */
function afterIndex(list: readonly ThreadSummary[], key: { sortAt: string; id: string }) {
  let lo = 0;
  let hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (compareThreads(list[mid]!, key) <= 0) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * Mail state for the fake server. Threads are generated up front (summaries only);
 * messages and bodies are derived from each thread's seed when read. Test helpers
 * (`deliver`, `updateThread`, ...) write through the change feed like the real server.
 */
export class FakeMail {
  readonly now: number;
  readonly #host: MailHost;
  readonly #boxes = new Map<Id<'mbx'>, MailboxData>();
  readonly #threads = new Map<Id<'thr'>, ThreadEntry>();
  /** All threads in list order. */
  #ordered: ThreadSummary[] = [];
  #viewCache = new Map<string, ThreadSummary[]>();
  readonly #views = new Map<Id<'vw'>, View>();
  readonly #states = new Map<Id<'thr'>, ThreadState>();
  readonly #messages = new Map<Id<'thr'>, GeneratedMessage[]>();
  readonly #random: () => number;
  /** Requests to provider search, for assertions. */
  providerSearches = 0;
  /** Triage commands applied, for undo. */
  readonly #triage = new Map<Id<'cmd'>, TriageRecord>();
  /** Triage command types received, in order (for assertions). */
  readonly triageLog: { id: Id<'cmd'>; type: string; payload: unknown }[] = [];
  /** Thread ids of fixtures by role. */
  readonly fixtures: { rich?: Id<'thr'>; conversation?: Id<'thr'>; scriptVectors?: Id<'thr'> } = {};
  /** Saved OAuth clients and sign-ins (`mail.oauth_client.*`, the OAuth routes). */
  readonly oauth: FakeOAuth;

  constructor(host: MailHost, options: FakeMailOptions = {}) {
    this.#host = host;
    this.now = options.now ?? FAKE_MAIL_NOW;
    this.#random = prng((options.seed ?? 1) * 7919);
    this.oauth = new FakeOAuth(
      {
        mailboxes: () => this.mailboxes,
        link: (provider, address) => this.#linkOAuthMailbox(provider, address),
        setStatus: (mailboxId, status) => this.#setMailboxStatus(mailboxId, status),
        seq: () => this.seqOf(),
      },
      options.oauth,
    );
    const specs = options.mailboxes ?? DEFAULT_MAILBOXES;
    const boxes = specs.map((spec, i) =>
      buildMailbox(
        spec,
        i,
        { organizationId: host.organizationId, userId: host.userId },
        this.now,
        this.#random,
      ),
    );
    for (const box of boxes) this.#boxes.set(box.mailbox.id, box);
    const generated = generateThreads({
      count: options.threads ?? 240,
      mailboxes: boxes,
      weights: specs.map((s) => s.weight ?? 1),
      now: this.now,
      seed: options.seed ?? 1,
      fixtures: options.fixtures ?? true,
    });
    for (const { summary, seed } of generated) {
      this.#threads.set(summary.id, { summary, seed });
      if (seed.kind === 'rich') this.fixtures.rich = summary.id;
      if (seed.kind === 'conversation') this.fixtures.conversation = summary.id;
      if (seed.kind === 'script-vectors') this.fixtures.scriptVectors = summary.id;
    }
    this.#ordered = generated.map((g) => g.summary);
    for (const box of boxes) this.#refreshMailboxStats(box, false);
    FAKE_PRESETS.forEach((preset, position) => {
      const id = newId('vw');
      this.#views.set(id, {
        id,
        userId: host.userId,
        name: preset.name,
        icon: null,
        color: null,
        query: { raw: preset.raw, clauses: preset.clauses },
        mailboxIds: null,
        groupBy: 'none',
        presetKey: preset.key,
        hidden: preset.key === 'screener',
        position,
        revision: 1,
      });
    });
  }

  get views(): View[] {
    return [...this.#views.values()];
  }

  /** The current check-in checkpoint from the host's Home setting and clock. */
  checkpoint(): Date | null {
    const parsed = HomeSetting.safeParse(this.#host.setting?.('home') ?? {});
    const home = parsed.success ? parsed.data : defaultUserSetting('home');
    return checkpoint(new Date(this.#host.clock?.() ?? Date.now()), {
      enabled: home.checkIns.enabled,
      times: home.checkIns.times,
      timeZone: home.checkIns.timeZone,
      manualCheckInAt: home.manualCheckInAt,
    });
  }

  #layout() {
    const parsed = LayoutSetting.safeParse(this.#host.setting?.('layout') ?? {});
    return parsed.success ? parsed.data : defaultUserSetting('layout');
  }

  /** Set a thread's state (a check-in hold, snooze, done) and emit it. */
  setThreadState(
    threadId: Id<'thr'>,
    patch: Partial<Pick<ThreadState, 'heldSince' | 'snoozedUntil' | 'doneAt' | 'screen'>>,
  ): ThreadState {
    const thread = this.#threads.get(threadId)?.summary;
    if (!thread) throw new Error(`No thread ${threadId}`);
    const current = this.#states.get(threadId);
    const next: ThreadState = {
      threadId,
      userId: this.#host.userId,
      mailboxId: thread.mailboxId,
      snoozedUntil: null,
      wokeAt: null,
      doneAt: null,
      screen: null,
      heldSince: null,
      remindAt: null,
      remindIfNoReply: true,
      remindSetBy: 'user',
      ...current,
      ...patch,
      revision: (current?.revision ?? 0) + 1,
    };
    this.#states.set(threadId, next);
    this.#invalidate();
    this.#emit('user', this.#host.userId, MAIL_ENTITIES.threadState, threadId, next.revision, next);
    return next;
  }

  get mailboxes(): Mailbox[] {
    return [...this.#boxes.values()].map((b) => b.mailbox);
  }
  get preferences(): MailboxPreference[] {
    return [...this.#boxes.values()].map((b) => b.preference);
  }
  get labels(): Label[] {
    return [...this.#boxes.values()].flatMap((b) => b.labels);
  }
  get threadCount(): number {
    return this.#ordered.length;
  }

  mailbox(id: Id<'mbx'>): MailboxData | undefined {
    return this.#boxes.get(id);
  }

  thread(id: Id<'thr'>): ThreadSummary | undefined {
    return this.#threads.get(id)?.summary;
  }

  /** Threads of a list, in order. */
  view(view: MailView, mailboxId?: Id<'mbx'>): ThreadSummary[] {
    const key = `${view}|${mailboxId ?? '*'}|${this.checkpoint()?.getTime() ?? '-'}|${JSON.stringify(this.#layout().splits)}`;
    let list = this.#viewCache.get(key);
    if (!list) {
      const context = this.#context();
      const source = { view, ...(mailboxId ? { mailboxId } : {}) };
      // `people` needs list headers, which the client can't judge: unread Inbox mail whose
      // senders aren't the dataset's list senders.
      const fromPeople = (t: ThreadSummary) =>
        t.unreadCount > 0 &&
        threadInView(t, { ...source, view: 'inbox' }, context) === true &&
        !t.participants.some((p) => LIST_SENDER_DOMAINS.has(p.email.split('@')[1] ?? ''));
      list = this.#ordered.filter((t) =>
        view === 'people' ? fromPeople(t) : threadInView(t, source, context) === true,
      );
      this.#viewCache.set(key, list);
    }
    return list;
  }

  #context(): ViewContext {
    const labels = new Map<string, Label>();
    for (const box of this.#boxes.values()) for (const l of box.labels) labels.set(l.id, l);
    return {
      labels,
      unifiedMailboxIds: new Set(
        [...this.#boxes.values()]
          .filter((b) => b.preference.includeInUnified && b.mailbox.status !== 'removing')
          .map((b) => b.mailbox.id),
      ),
      readableMailboxIds: new Set(this.#boxes.keys()),
      views: this.#views,
      splits: this.#layout().splits,
      hold: { checkpoint: this.checkpoint(), states: this.#states, preview: 'all' },
      searchClause: fakeSearchClause,
    };
  }

  /** Whether a list is counted (index-backed); search-path views are not. */
  counted(view: MailView): boolean {
    return isCountedSource({ view }, this.#context()) !== false;
  }

  #invalidate() {
    this.#viewCache.clear();
  }

  #refreshMailboxStats(box: MailboxData, emit: boolean) {
    const threads = this.#ordered.filter((t) => t.mailboxId === box.mailbox.id);
    const oldest = threads.at(-1);
    box.mailbox = {
      ...box.mailbox,
      sync: {
        ...box.mailbox.sync,
        coveredSince: oldest ? oldest.lastMessageAt : box.mailbox.sync.coveredSince,
        messagesSynced: threads.reduce((n, t) => n + t.messageCount, 0),
      },
    };
    const counts = new Map<string, { unread: number; total: number }>();
    for (const t of threads) {
      for (const id of t.labelIds) {
        const c = counts.get(id) ?? { unread: 0, total: 0 };
        c.total++;
        if (t.unreadCount > 0) c.unread++;
        counts.set(id, c);
      }
    }
    box.labels = box.labels.map((label) => {
      const c = counts.get(label.id) ?? { unread: 0, total: 0 };
      if (c.unread === label.unreadCount && c.total === label.totalCount) return label;
      const next = {
        ...label,
        unreadCount: c.unread,
        totalCount: c.total,
        revision: label.revision + (emit ? 1 : 0),
      };
      if (emit)
        this.#emit('mailbox', box.mailbox.id, MAIL_ENTITIES.label, next.id, next.revision, next);
      return next;
    });
  }

  #emit(
    scopeType: ScopeType,
    scopeId: string,
    entity: string,
    entityId: string,
    revision: number,
    data: unknown,
    commandId?: Id<'cmd'>,
  ): string {
    this.#lastSeq = this.#host.append({
      scopeType,
      scopeId,
      entity,
      entityId,
      op: data === undefined ? 'delete' : 'upsert',
      revision,
      ...(data !== undefined ? { data } : {}),
      ...(commandId ? { commandId } : {}),
    });
    return this.#lastSeq;
  }

  #lastSeq = '0';

  // ---- Test helpers that write through the feed -------------------------------------------

  /** A new thread arrives in a mailbox's inbox (now, unless `at` is given). */
  deliver(
    mailboxId: Id<'mbx'>,
    init: Partial<
      Pick<
        ThreadSummary,
        | 'subject'
        | 'snippet'
        | 'participants'
        | 'starred'
        | 'hasAttachments'
        | 'lastSenderAuthenticated'
      >
    > & {
      at?: number;
      unread?: boolean;
    } = {},
  ): ThreadSummary {
    const box = this.#boxes.get(mailboxId);
    if (!box) throw new Error(`No mailbox ${mailboxId}`);
    const at = init.at ?? Math.max(this.now, Date.parse(this.#ordered[0]?.sortAt ?? '0') + 1000);
    const seed = Math.floor(this.#random() * 2 ** 31);
    const summary: ThreadSummary = {
      id: deterministicId('thr', at, this.#random),
      mailboxId,
      subject: init.subject ?? 'A new message',
      participants: init.participants ?? [
        { name: 'Priya Natarajan', email: 'priya@northwind.example' },
      ],
      snippet: init.snippet ?? 'Just arrived.',
      lastMessageAt: new Date(at).toISOString(),
      sortAt: new Date(at).toISOString(),
      messageCount: 1,
      unreadCount: init.unread === false ? 0 : 1,
      starred: init.starred ?? false,
      hasAttachments: init.hasAttachments ?? false,
      labelIds: box.bySystem.inbox ? [box.bySystem.inbox] : [],
      lastSenderAuthenticated: init.lastSenderAuthenticated ?? false,
      revision: 1,
    };
    this.#threads.set(summary.id, { summary, seed: { seed } });
    this.#ordered.push(summary);
    this.#ordered.sort(compareThreads);
    this.#invalidate();
    this.#emit('mailbox', mailboxId, MAIL_ENTITIES.thread, summary.id, summary.revision, summary);
    this.#refreshMailboxStats(box, true);
    return summary;
  }

  /** Change a thread (flags, labels, a new message time) and emit its upsert. */
  updateThread(
    id: Id<'thr'>,
    patch: Partial<Omit<ThreadSummary, 'id' | 'mailboxId' | 'revision'>>,
  ): ThreadSummary {
    const entry = this.#threads.get(id);
    if (!entry) throw new Error(`No thread ${id}`);
    // Like the server's `greatest(last_message_at, woke_at)`: a newer message moves the key.
    const sortAt =
      patch.sortAt ??
      (patch.lastMessageAt && patch.lastMessageAt > entry.summary.sortAt
        ? patch.lastMessageAt
        : entry.summary.sortAt);
    const next = { ...entry.summary, ...patch, sortAt, revision: entry.summary.revision + 1 };
    entry.summary = next;
    this.#messages.delete(id);
    this.#ordered = this.#ordered.map((t) => (t.id === id ? next : t)).sort(compareThreads);
    this.#invalidate();
    this.#emit('mailbox', next.mailboxId, MAIL_ENTITIES.thread, id, next.revision, next);
    const box = this.#boxes.get(next.mailboxId);
    if (box) this.#refreshMailboxStats(box, true);
    return next;
  }

  deleteThread(id: Id<'thr'>) {
    const entry = this.#threads.get(id);
    if (!entry) return;
    this.#threads.delete(id);
    this.#ordered = this.#ordered.filter((t) => t.id !== id);
    this.#invalidate();
    this.#emit(
      'mailbox',
      entry.summary.mailboxId,
      MAIL_ENTITIES.thread,
      id,
      entry.summary.revision + 1,
      undefined,
    );
  }

  /** Update a mailbox's status or sync progress. */
  updateMailbox(
    id: Id<'mbx'>,
    patch: Partial<
      Pick<Mailbox, 'status' | 'displayName' | 'services' | 'ownerUserId' | 'createdAt'>
    > & {
      sync?: Partial<Mailbox['sync']>;
      capabilities?: Partial<Mailbox['capabilities']>;
    },
  ) {
    const box = this.#boxes.get(id);
    if (!box) throw new Error(`No mailbox ${id}`);
    const { sync, capabilities, ...rest } = patch;
    box.mailbox = {
      ...box.mailbox,
      ...rest,
      capabilities: { ...box.mailbox.capabilities, ...capabilities },
      sync: { ...box.mailbox.sync, ...sync },
      revision: box.mailbox.revision + 1,
    };
    this.#emit('mailbox', id, MAIL_ENTITIES.mailbox, id, box.mailbox.revision, box.mailbox);
  }

  // ---- Snapshot -----------------------------------------------------------------------------

  snapshotRows(
    entity: string,
    scopeType: string,
    scopeId: string,
  ): { entityId: string; revision: number; data: unknown }[] | undefined {
    if (entity === MAIL_ENTITIES.view || entity === MAIL_ENTITIES.threadState) {
      if (scopeType !== 'user' || scopeId !== this.#host.userId) return [];
      const rows =
        entity === MAIL_ENTITIES.view ? [...this.#views.values()] : [...this.#states.values()];
      return rows.map((row) => ({
        entityId: 'threadId' in row ? row.threadId : row.id,
        revision: row.revision,
        data: row,
      }));
    }
    if (entity === MAIL_ENTITIES.mailboxPreference) {
      if (scopeType !== 'user' || scopeId !== this.#host.userId) return [];
      return this.preferences.map((p) => ({
        entityId: p.mailboxId,
        revision: p.revision,
        data: p,
      }));
    }
    if (
      entity !== MAIL_ENTITIES.mailbox &&
      entity !== MAIL_ENTITIES.label &&
      entity !== MAIL_ENTITIES.thread
    )
      return undefined;
    if (scopeType !== 'mailbox') return [];
    const box = this.#boxes.get(scopeId as Id<'mbx'>);
    if (!box) return [];
    if (entity === MAIL_ENTITIES.mailbox)
      return [{ entityId: box.mailbox.id, revision: box.mailbox.revision, data: box.mailbox }];
    if (entity === MAIL_ENTITIES.label)
      return box.labels.map((l) => ({ entityId: l.id, revision: l.revision, data: l }));
    // Threads are read through list windows, not snapshots.
    return [];
  }

  // ---- Read API -----------------------------------------------------------------------------

  handle(method: string, url: URL, body: unknown, respond: Respond): TransportResponse | undefined {
    const path = url.pathname;
    if (!path.startsWith('/v1/mail/')) return undefined;
    const q = url.searchParams;
    const notFound = (message: string) => respond(404, { code: 'not_found', message });
    const bad = (message: string) => respond(400, { code: 'bad_request', message });

    const source = () => {
      const view = MailView.safeParse(q.get('view'));
      if (!view.success) return undefined;
      const mailboxId = (q.get('mailboxId') ?? undefined) as Id<'mbx'> | undefined;
      if (mailboxId && !this.#boxes.has(mailboxId)) return undefined;
      const id =
        view.data.startsWith('view:') || view.data.startsWith('split:')
          ? (view.data.slice(view.data.indexOf(':') + 1) as Id<'vw'>)
          : undefined;
      if (id && !this.#views.has(id)) return undefined;
      const ids = q.get('mailboxIds');
      // `mailboxIds` narrows to those mailboxes; ids this fake doesn't hold are ignored.
      const mailboxIds = ids ? new Set(ids.split(',')) : undefined;
      return { view: view.data, mailboxId, mailboxIds };
    };
    const listOf = (s: { view: MailView; mailboxId?: Id<'mbx'>; mailboxIds?: Set<string> }) => {
      const list = this.view(s.view, s.mailboxId);
      return s.mailboxIds ? list.filter((t) => s.mailboxIds!.has(t.mailboxId)) : list;
    };

    if (method === 'GET' && path === '/v1/mail/threads') {
      const s = source();
      if (!s) return bad('Invalid view or mailbox');
      const list = listOf(s);
      const limit = Math.min(200, Math.max(1, Number(q.get('limit') ?? 50)));
      const after = q.get('after');
      let start = 0;
      if (after) {
        const key = decodeCursor(after);
        if (!key) return bad('Invalid cursor');
        start = afterIndex(list, key);
      }
      const page = list.slice(start, start + limit);
      const more = start + limit < list.length;
      return respond(200, {
        threads: page,
        next: more && page.length ? encodeCursor(page.at(-1)!) : null,
      });
    }
    const uncounted = (s: { view: MailView }) =>
      !this.counted(s.view) ? bad('This view is not counted (it searches mail)') : undefined;
    if (method === 'GET' && path === '/v1/mail/threads/count') {
      const s = source();
      if (!s) return bad('Invalid view or mailbox');
      const refused = uncounted(s);
      if (refused) return refused;
      const list = listOf(s);
      return respond(200, {
        total: list.length,
        unread: list.filter((t) => t.unreadCount > 0).length,
      });
    }
    if (method === 'GET' && path === '/v1/mail/threads/position') {
      const s = source();
      if (!s) return bad('Invalid view or mailbox');
      const refused = uncounted(s);
      if (refused) return refused;
      const index = listOf(s).findIndex((t) => t.id === q.get('threadId'));
      return respond(200, { index: index < 0 ? null : index });
    }
    if (method === 'GET' && path === '/v1/mail/threads/rank') {
      const s = source();
      if (!s) return bad('Invalid view or mailbox');
      const key = decodeCursor(q.get('sortKey') ?? '');
      if (!key) return bad('Invalid sort key');
      const list = listOf(s);
      return respond(200, { rank: list.filter((t) => compareThreads(t, key) < 0).length });
    }
    if (method === 'GET' && path === '/v1/mail/threads/anchor') {
      // Not in the read contract: the cursor that starts a window at row `index`.
      const s = source();
      if (!s) return bad('Invalid view or mailbox');
      const refused = uncounted(s);
      if (refused) return refused;
      const index = Number(q.get('index'));
      const list = listOf(s);
      if (!Number.isInteger(index) || index < 1) return bad('index must be a positive integer');
      return respond(200, { cursor: index > list.length ? null : encodeCursor(list[index - 1]!) });
    }
    const threadMatch = /^\/v1\/mail\/threads\/(thr_[0-9a-z]{26})$/.exec(path);
    if (method === 'GET' && threadMatch) {
      const entry = this.#threads.get(threadMatch[1] as Id<'thr'>);
      if (!entry) return notFound('No such thread');
      this.indexThreadMessages(entry.summary.id);
      return respond(200, {
        thread: entry.summary,
        messages: this.#messagesOf(entry).map((m) => m.message),
      });
    }
    const bodyMatch = /^\/v1\/mail\/messages\/(msg_[0-9a-z]{26})\/body$/.exec(path);
    if (method === 'GET' && bodyMatch) {
      const found = this.#findMessage(bodyMatch[1] as Id<'msg'>);
      if (!found) return notFound('No such message');
      const allow = q.get('remoteImages') === 'allow';
      return respond(200, {
        html: allow ? found.htmlWithImages : found.html,
        text: found.text,
        remoteImages: allow ? 0 : found.remoteImages,
        policyVersion: 1,
      });
    }
    const cidMatch = /^\/v1\/mail\/blobs\/messages\/(msg_[0-9a-z]{26})\/cid\/(.+)$/.exec(path);
    if (method === 'GET' && cidMatch) {
      const found = this.#findMessage(cidMatch[1] as Id<'msg'>);
      const cid = decodeURIComponent(cidMatch[2]!);
      if (!found?.message.attachments.some((a) => a.contentId === cid))
        return notFound('No such part');
      return respond(200, SAMPLE_PNG, {
        'content-type': 'image/png',
        'cache-control': 'private, max-age=3600',
      });
    }
    const attMatch = /^\/v1\/mail\/blobs\/attachments\/(att_[0-9a-z]{26})$/.exec(path);
    if (method === 'GET' && attMatch) {
      const attachment = this.#findAttachment(attMatch[1] as Id<'att'>);
      if (!attachment) return notFound('No such attachment');
      // As the server: anything but an image is an opaque download, named by the header.
      return respond(200, new TextEncoder().encode(`Fake contents of ${attachment.filename}\n`), {
        'content-type': attachment.mimeType.startsWith('image/')
          ? attachment.mimeType
          : 'application/octet-stream',
        'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(attachment.filename)}`,
      });
    }
    if (method === 'GET' && path === '/v1/mail/search') return this.#search(q, respond);
    // "Connect calendar": a re-consent bound to the mailbox; refused once calendar write is
    // granted (as the server does). Completing it is the test's job (`grantCalendar`).
    const calendarStart =
      /^\/v1\/mail\/mailboxes\/(mbx_[0-9a-z]{26})\/oauth\/calendar\/start$/.exec(path);
    if (method === 'POST' && calendarStart) {
      const box = this.#boxes.get(calendarStart[1] as Id<'mbx'>);
      if (!box || box.mailbox.provider === 'imap') return notFound('Mailbox not found');
      if (box.mailbox.capabilities.calendar?.write === true)
        return respond(400, { code: 'bad_request', message: 'Calendar is already connected' });
      const flowId = newId('oaf');
      return respond(200, {
        flowId,
        authorizeUrl: `https://accounts.example.test/authorize?provider=${box.mailbox.provider}&scope=calendar&mailbox=${box.mailbox.id}&flow=${flowId}`,
        redirectUri:
          (body as { client?: string } | undefined)?.client === 'desktop'
            ? 'http://127.0.0.1:53682/callback'
            : `http://localhost:8080/connect/callback/${box.mailbox.provider === 'gmail' ? 'google' : 'microsoft'}`,
      });
    }
    const oauth = this.oauth.handle(method, path, body, respond);
    if (oauth) return oauth;
    return notFound(`No route for ${method} ${path}`);
  }

  /** Adds a built mailbox and announces it, its labels and its preference. */
  #addMailbox(box: MailboxData, commandId?: Id<'cmd'>): string {
    this.#boxes.set(box.mailbox.id, box);
    this.#invalidate();
    this.#emit(
      'mailbox',
      box.mailbox.id,
      MAIL_ENTITIES.mailbox,
      box.mailbox.id,
      box.mailbox.revision,
      box.mailbox,
      commandId,
    );
    for (const label of box.labels)
      this.#emit(
        'mailbox',
        box.mailbox.id,
        MAIL_ENTITIES.label,
        label.id,
        label.revision,
        label,
        commandId,
      );
    return this.#emit(
      'user',
      this.#host.userId,
      MAIL_ENTITIES.mailboxPreference,
      box.mailbox.id,
      box.preference.revision,
      box.preference,
      commandId,
    );
  }

  /** A mailbox linked by a completed OAuth sign-in: empty and in sync. */
  #linkOAuthMailbox(provider: 'gmail' | 'microsoft', address: string): Id<'mbx'> {
    const box = buildMailbox(
      { provider, address, displayName: null, color: null },
      this.#boxes.size,
      { organizationId: this.#host.organizationId, userId: this.#host.userId },
      this.now,
      this.#random,
    );
    box.preference = { ...box.preference, sortOrder: this.#boxes.size };
    this.#addMailbox(box);
    return box.mailbox.id;
  }

  #setMailboxStatus(mailboxId: Id<'mbx'>, status: Mailbox['status']) {
    const box = this.#boxes.get(mailboxId);
    if (!box || box.mailbox.status === status) return;
    box.mailbox = { ...box.mailbox, status, revision: box.mailbox.revision + 1 };
    this.#emit(
      'mailbox',
      mailboxId,
      MAIL_ENTITIES.mailbox,
      mailboxId,
      box.mailbox.revision,
      box.mailbox,
    );
  }

  #messagesOf(entry: ThreadEntry): GeneratedMessage[] {
    let messages = this.#messages.get(entry.summary.id);
    if (!messages) {
      const box = this.#boxes.get(entry.summary.mailboxId)!;
      messages = generateMessages(entry.summary, entry.seed, box.mailbox);
      this.#messages.set(entry.summary.id, messages);
      if (this.#messages.size > 500) this.#messages.delete(this.#messages.keys().next().value!);
    }
    return messages;
  }

  #messageIndex = new Map<string, Id<'thr'>>();

  #findMessage(id: Id<'msg'>): GeneratedMessage | undefined {
    const threadId = this.#messageIndex.get(id);
    const entry = threadId ? this.#threads.get(threadId) : undefined;
    if (entry) return this.#messagesOf(entry).find((m) => m.message.id === id);
    return undefined;
  }

  #findAttachment(id: Id<'att'>) {
    for (const [, threadId] of this.#messageIndex) {
      const entry = this.#threads.get(threadId);
      if (!entry) continue;
      for (const m of this.#messagesOf(entry)) {
        const found = m.message.attachments.find((a) => a.id === id);
        if (found) return found;
      }
    }
    return undefined;
  }

  /** A thread's messages (indexed, so `findMessage` finds them afterwards). */
  threadMessages(threadId: Id<'thr'>): Message[] | undefined {
    const entry = this.#threads.get(threadId);
    if (!entry) return undefined;
    this.indexThreadMessages(threadId);
    return this.#messagesOf(entry).map((m) => m.message);
  }

  /** Remember which thread a message belongs to once its thread was read (as a client would). */
  indexThreadMessages(threadId: Id<'thr'>) {
    const entry = this.#threads.get(threadId);
    if (!entry) return;
    for (const m of this.#messagesOf(entry)) this.#messageIndex.set(m.message.id, threadId);
  }

  #search(q: URLSearchParams, respond: Respond): TransportResponse {
    const raw = (q.get('q') ?? '').trim();
    if (!raw) return respond(400, { code: 'bad_request', message: 'q is required' });
    const mailboxId = (q.get('mailboxId') ?? undefined) as Id<'mbx'> | undefined;
    const limit = Math.min(100, Math.max(1, Number(q.get('limit') ?? 50)));
    const offset = Number(q.get('after') ? atob(q.get('after')!) : 0) || 0;
    const words: string[] = [];
    const filters: ((t: ThreadSummary) => boolean)[] = [];
    let headerOnly = true;
    const context = this.#context();
    for (const token of raw.match(/(?:[^\s"]+|"[^"]*")+/g) ?? []) {
      const [rawOp, ...restParts] = token.split(':');
      // `-op:value` negates an operator (plain negated words stay words here).
      const negated = restParts.length > 0 && rawOp!.startsWith('-');
      const op = negated ? rawOp!.slice(1) : rawOp;
      const before = filters.length;
      const value = restParts.join(':').replaceAll('"', '').toLowerCase();
      if (restParts.length === 0 || !value) {
        words.push(token.replaceAll('"', '').toLowerCase());
        headerOnly = false;
        continue;
      }
      switch (op) {
        case 'from':
        case 'to':
          filters.push((t) =>
            t.participants.some((p) => `${p.name ?? ''} ${p.email}`.toLowerCase().includes(value)),
          );
          break;
        case 'subject':
          filters.push((t) => t.subject.toLowerCase().includes(value));
          break;
        case 'is':
          if (value === 'unread') filters.push((t) => t.unreadCount > 0);
          else if (value === 'read') filters.push((t) => t.unreadCount === 0);
          else if (value === 'starred') filters.push((t) => t.starred);
          break;
        case 'has':
          if (value === 'attachment') filters.push((t) => t.hasAttachments);
          else if (value === 'list') {
            const list = (t: ThreadSummary) =>
              t.participants.some((p) => LIST_SENDER_DOMAINS.has(p.email.split('@')[1] ?? ''));
            filters.push(list);
          }
          break;
        case 'in': {
          const view = MailView.safeParse(value);
          if (view.success)
            filters.push((t) => threadInView(t, { view: view.data }, context) === true);
          break;
        }
        case 'label':
          filters.push((t) =>
            t.labelIds.some(
              (id) =>
                context.labels.get(id) &&
                (id.toLowerCase() === value ||
                  this.labels.find((l) => l.id === id)?.name.toLowerCase() === value),
            ),
          );
          break;
        case 'after':
        case 'before': {
          // Epoch seconds or YYYY/MM/DD, as the server reads them.
          const at = /^\d{9,11}$/.test(value)
            ? Number(value) * 1000
            : Date.parse(value.replaceAll('/', '-'));
          if (Number.isNaN(at)) break;
          filters.push((t) =>
            op === 'after' ? Date.parse(t.lastMessageAt) >= at : Date.parse(t.lastMessageAt) < at,
          );
          break;
        }
        default:
          words.push(token.toLowerCase());
          headerOnly = false;
      }
      if (negated && filters.length === before + 1) {
        const positive = filters.pop()!;
        filters.push((t) => !positive(t));
      }
    }
    const matches = this.#ordered.filter((t) => {
      if (mailboxId ? t.mailboxId !== mailboxId : !context.unifiedMailboxIds.has(t.mailboxId))
        return false;
      if (!filters.every((f) => f(t))) return false;
      if (words.length === 0) return true;
      const hay =
        `${t.subject} ${t.snippet} ${t.participants.map((p) => `${p.name ?? ''} ${p.email}`).join(' ')}`.toLowerCase();
      return words.every((w) => hay.includes(w));
    });
    // Body text beyond the body window is only on the provider; header-only queries are complete.
    const boxes = mailboxId ? [this.#boxes.get(mailboxId)!] : [...this.#boxes.values()];
    const partial =
      !headerOnly &&
      boxes.some((b) => {
        const since = b.mailbox.sync.bodiesSince;
        const oldest = this.#ordered.findLast((t) => t.mailboxId === b.mailbox.id);
        return since !== null && oldest !== undefined && oldest.lastMessageAt < since;
      });
    if (partial) this.providerSearches++;
    const page = matches.slice(offset, offset + limit);
    const response: SearchResponse = {
      threads: page,
      next: offset + limit < matches.length ? btoa(String(offset + limit)) : null,
      coverage: partial ? 'partial' : 'complete',
      providerFallback: partial,
    };
    return respond(200, response);
  }

  // ---- Commands -----------------------------------------------------------------------------

  command(command: { id: Id<'cmd'>; type: string; payload: unknown }): CommandResponse | undefined {
    const reject = (
      code: 'bad_request' | 'not_found' | 'conflict' | 'provider_error',
      message: string,
      details?: Record<string, unknown>,
    ): CommandResponse => ({
      id: command.id,
      status: 'rejected',
      error: { code, message, ...(details ? { details } : {}) },
    });
    const applied = (seq: string, result?: unknown): CommandResponse => ({
      id: command.id,
      status: 'applied',
      seq,
      ...(result !== undefined ? { result } : {}),
    });
    switch (command.type) {
      case MAIL_COMMANDS.createOAuthClient:
      case MAIL_COMMANDS.deleteOAuthClient:
        return this.oauth.command(command);
      case MAIL_COMMANDS.createView: {
        const p = CreateViewPayload.safeParse(command.payload);
        if (!p.success) return reject('bad_request', 'Invalid payload');
        if (this.#views.has(p.data.id)) return reject('conflict', 'View id unavailable');
        const view: View = {
          id: p.data.id,
          userId: this.#host.userId,
          name: p.data.name,
          icon: p.data.icon ?? null,
          color: p.data.color?.toLowerCase() ?? null,
          query: p.data.query,
          mailboxIds: p.data.mailboxIds ?? null,
          groupBy: p.data.groupBy ?? 'none',
          presetKey: null,
          hidden: false,
          position: p.data.position ?? this.#views.size,
          revision: 1,
        };
        this.#views.set(view.id, view);
        this.#invalidate();
        const seq = this.#emit(
          'user',
          this.#host.userId,
          MAIL_ENTITIES.view,
          view.id,
          1,
          view,
          command.id,
        );
        return applied(seq, view);
      }
      case MAIL_COMMANDS.updateView: {
        const p = UpdateViewPayload.safeParse(command.payload);
        if (!p.success) return reject('bad_request', 'Invalid payload');
        const current = this.#views.get(p.data.id);
        if (!current) return reject('not_found', 'View not found');
        if (current.presetKey && p.data.query)
          return reject('bad_request', 'Preset query is fixed');
        const { id: _id, ...patch } = p.data;
        const defined = Object.fromEntries(
          Object.entries(patch).filter(([, v]) => v !== undefined),
        );
        const view: View = { ...current, ...defined, revision: current.revision + 1 };
        this.#views.set(view.id, view);
        this.#invalidate();
        const seq = this.#emit(
          'user',
          this.#host.userId,
          MAIL_ENTITIES.view,
          view.id,
          view.revision,
          view,
          command.id,
        );
        return applied(seq, view);
      }
      case MAIL_COMMANDS.deleteView: {
        const p = DeleteViewPayload.safeParse(command.payload);
        if (!p.success) return reject('bad_request', 'Invalid payload');
        const current = this.#views.get(p.data.id);
        if (!current) return reject('not_found', 'View not found');
        if (current.presetKey)
          return reject('bad_request', 'Built-in views can be hidden, not deleted');
        this.#views.delete(current.id);
        this.#invalidate();
        const seq = this.#emit(
          'user',
          this.#host.userId,
          MAIL_ENTITIES.view,
          current.id,
          current.revision + 1,
          undefined,
          command.id,
        );
        return applied(seq, { id: current.id });
      }
      case MAIL_COMMANDS.createLabel: {
        const p = CreateLabelPayload.safeParse(command.payload);
        if (!p.success) return reject('bad_request', 'Invalid payload');
        // App labels sync with the first mailbox's labels here (one feed for the fake).
        const box = this.#boxes.values().next().value;
        if (!box) return reject('not_found', 'No mailbox');
        if (this.labels.some((l) => l.id === p.data.id))
          return reject('conflict', 'Label id unavailable');
        const folded = p.data.name.toLowerCase();
        if (this.labels.some((l) => l.source === 'app' && l.name.toLowerCase() === folded))
          return reject('conflict', 'A label with that name exists', { reason: 'label_exists' });
        const label: Label = {
          id: p.data.id,
          ownerType: 'user',
          mailboxId: null,
          source: 'app',
          type: 'user',
          systemId: null,
          isFolder: false,
          name: p.data.name,
          parentId: null,
          color: p.data.color ?? null,
          unreadCount: 0,
          totalCount: 0,
          definition: p.data.definition ?? null,
          syncToProvider: false,
          mirrors: [],
          revision: 1,
        };
        box.labels = [...box.labels, label];
        this.#invalidate();
        const seq = this.#emit(
          'mailbox',
          box.mailbox.id,
          MAIL_ENTITIES.label,
          label.id,
          1,
          label,
          command.id,
        );
        return applied(seq, { id: label.id });
      }
      case MAIL_COMMANDS.updateLabel: {
        const p = UpdateLabelPayload.safeParse(command.payload);
        if (!p.success) return reject('bad_request', 'Invalid payload');
        for (const box of this.#boxes.values()) {
          const current = box.labels.find((l) => l.id === p.data.id);
          if (!current) continue;
          if (current.source !== 'app') return reject('bad_request', 'Only app labels change here');
          const next: Label = {
            ...current,
            ...(p.data.name !== undefined ? { name: p.data.name } : {}),
            ...(p.data.color !== undefined ? { color: p.data.color } : {}),
            ...(p.data.definition !== undefined ? { definition: p.data.definition } : {}),
            ...(p.data.syncToProvider !== undefined
              ? { syncToProvider: p.data.syncToProvider }
              : {}),
            revision: current.revision + 1,
          };
          box.labels = box.labels.map((l) => (l.id === next.id ? next : l));
          this.#invalidate();
          const seq = this.#emit(
            'mailbox',
            box.mailbox.id,
            MAIL_ENTITIES.label,
            next.id,
            next.revision,
            next,
            command.id,
          );
          return applied(seq, { id: next.id });
        }
        return reject('not_found', 'Label not found');
      }
      case MAIL_COMMANDS.deleteLabel: {
        const p = DeleteLabelPayload.safeParse(command.payload);
        if (!p.success) return reject('bad_request', 'Invalid payload');
        for (const box of this.#boxes.values()) {
          const current = box.labels.find((l) => l.id === p.data.id);
          if (!current) continue;
          if (current.source !== 'app') return reject('bad_request', 'Only app labels change here');
          box.labels = box.labels.filter((l) => l.id !== current.id);
          this.#invalidate();
          const seq = this.#emit(
            'mailbox',
            box.mailbox.id,
            MAIL_ENTITIES.label,
            current.id,
            current.revision + 1,
            undefined,
            command.id,
          );
          return applied(seq, { id: current.id });
        }
        return reject('not_found', 'Label not found');
      }
      case MAIL_COMMANDS.updatePreference: {
        const p = UpdateMailboxPreferencePayload.safeParse(command.payload);
        if (!p.success) return reject('bad_request', 'Invalid payload');
        const box = this.#boxes.get(p.data.mailboxId);
        if (!box) return reject('not_found', 'No such mailbox');
        const { mailboxId: _m, ...patch } = p.data;
        const defined = Object.fromEntries(
          Object.entries(patch).filter(([, v]) => v !== undefined),
        );
        box.preference = { ...box.preference, ...defined, revision: box.preference.revision + 1 };
        if ('includeInUnified' in defined) this.#invalidate();
        const seq = this.#emit(
          'user',
          this.#host.userId,
          MAIL_ENTITIES.mailboxPreference,
          box.mailbox.id,
          box.preference.revision,
          box.preference,
          command.id,
        );
        return applied(seq, box.preference);
      }
      case MAIL_COMMANDS.linkImap: {
        const p = LinkImapPayload.safeParse(command.payload);
        if (!p.success) return reject('bad_request', 'Invalid payload');
        if (this.#boxes.has(p.data.mailboxId)) return reject('conflict', 'Mailbox exists');
        if ([...this.#boxes.values()].some((b) => b.mailbox.address === p.data.address))
          return reject('conflict', 'This address is already linked');
        // A `fail.` host, or the password `wrong-password` (for forms that fix the host).
        if (p.data.imap.host.startsWith('fail.') || p.data.password === 'wrong-password')
          return reject('bad_request', 'The IMAP server rejected the username or password', {
            reason: 'auth_failed',
          });
        if (p.data.smtp?.host.startsWith('fail.'))
          return reject('bad_request', 'The SMTP server rejected the username or password', {
            reason: 'smtp_auth_failed',
          });
        // A calendar whose login is another address: refused until that login is sent.
        if (p.data.caldav && p.data.address.startsWith('apple-login@') && !p.data.caldav.username)
          return reject('bad_request', 'The calendar server rejected the login or password', {
            reason: 'caldav_auth_failed',
          });
        const box = buildMailbox(
          {
            provider: 'imap',
            address: p.data.address,
            displayName: p.data.displayName ?? null,
            color: null,
          },
          this.#boxes.size,
          { organizationId: this.#host.organizationId, userId: this.#host.userId },
          this.now,
          this.#random,
        );
        box.mailbox = {
          ...box.mailbox,
          id: p.data.mailboxId,
          status: 'syncing',
          sync: { ...box.mailbox.sync, coveredSince: null, messagesSynced: 0 },
          capabilities: {
            ...box.mailbox.capabilities,
            send: Boolean(p.data.smtp),
            ...(p.data.caldav
              ? {
                  calendar: { read: true, write: true, conference: null, sendUpdatesChoice: false },
                }
              : {}),
          },
          ...(p.data.caldav ? { services: ['mail', 'calendar'] as const } : {}),
        };
        box.labels = box.labels.map((l) => ({ ...l, mailboxId: p.data.mailboxId }));
        box.preference = {
          ...box.preference,
          mailboxId: p.data.mailboxId,
          sortOrder: this.#boxes.size,
        };
        const seq = this.#addMailbox(box, command.id);
        return applied(seq, { mailboxId: box.mailbox.id });
      }
      case MAIL_COMMANDS.remove: {
        const p = RemoveMailboxPayload.safeParse(command.payload);
        if (!p.success) return reject('bad_request', 'Invalid payload');
        const box = this.#boxes.get(p.data.mailboxId);
        if (!box) return reject('not_found', 'No such mailbox');
        const id = box.mailbox.id;
        for (const t of this.#ordered.filter((t) => t.mailboxId === id)) {
          this.#threads.delete(t.id);
          this.#emit('mailbox', id, MAIL_ENTITIES.thread, t.id, t.revision + 1, undefined);
        }
        this.#ordered = this.#ordered.filter((t) => t.mailboxId !== id);
        for (const label of box.labels)
          this.#emit('mailbox', id, MAIL_ENTITIES.label, label.id, label.revision + 1, undefined);
        this.#emit(
          'user',
          this.#host.userId,
          MAIL_ENTITIES.mailboxPreference,
          id,
          box.preference.revision + 1,
          undefined,
          command.id,
        );
        const seq = this.#emit(
          'mailbox',
          id,
          MAIL_ENTITIES.mailbox,
          id,
          box.mailbox.revision + 1,
          undefined,
          command.id,
        );
        this.#boxes.delete(id);
        this.#invalidate();
        return applied(seq);
      }
      case MAIL_COMMANDS.resync: {
        const p = ResyncMailboxPayload.safeParse(command.payload);
        if (!p.success) return reject('bad_request', 'Invalid payload');
        const box = this.#boxes.get(p.data.mailboxId);
        if (!box) return reject('not_found', 'No such mailbox');
        box.mailbox = { ...box.mailbox, status: 'syncing', revision: box.mailbox.revision + 1 };
        const seq = this.#emit(
          'mailbox',
          box.mailbox.id,
          MAIL_ENTITIES.mailbox,
          box.mailbox.id,
          box.mailbox.revision,
          box.mailbox,
          command.id,
        );
        return applied(seq);
      }
      case MAIL_COMMANDS.setServices: {
        // As the server: `mail` stays; `calendar` needs a grant with calendar scopes.
        const p = SetMailboxServicesPayload.safeParse(command.payload);
        if (!p.success) return reject('bad_request', 'Invalid payload');
        const box = this.#boxes.get(p.data.mailboxId);
        if (!box) return reject('not_found', 'No such mailbox');
        if (p.data.services.includes('calendar') && !box.mailbox.capabilities.calendar?.read)
          return reject('bad_request', 'This account has not granted calendar access');
        box.mailbox = {
          ...box.mailbox,
          services: [...p.data.services],
          revision: box.mailbox.revision + 1,
        };
        const seq = this.#emit(
          'mailbox',
          box.mailbox.id,
          MAIL_ENTITIES.mailbox,
          box.mailbox.id,
          box.mailbox.revision,
          box.mailbox,
          command.id,
        );
        return applied(seq);
      }
      case MAIL_COMMANDS.setSmtp: {
        const p = SetSmtpPayload.safeParse(command.payload);
        if (!p.success) return reject('bad_request', 'Invalid payload');
        const box = this.#boxes.get(p.data.mailboxId);
        if (!box) return reject('not_found', 'No such mailbox');
        if (box.mailbox.provider !== 'imap')
          return reject('bad_request', 'Only IMAP mailboxes use an SMTP server');
        // Host prefixes pick the failure, like `fail.` does for link_imap.
        const failure = SMTP_FAILURES.find(([prefix]) => p.data.host.startsWith(prefix));
        if (failure) return { id: command.id, status: 'applied', result: { status: failure[1] } };
        box.mailbox = {
          ...box.mailbox,
          capabilities: { ...box.mailbox.capabilities, send: true },
          revision: box.mailbox.revision + 1,
        };
        const seq = this.#emit(
          'mailbox',
          box.mailbox.id,
          MAIL_ENTITIES.mailbox,
          box.mailbox.id,
          box.mailbox.revision,
          box.mailbox,
          command.id,
        );
        return applied(seq, { status: 'ok' });
      }
      case MAIL_COMMANDS.archive:
      case MAIL_COMMANDS.trash:
      case MAIL_COMMANDS.move:
      case MAIL_COMMANDS.setLabels:
      case MAIL_COMMANDS.setRead:
      case MAIL_COMMANDS.setStarred:
      case MAIL_COMMANDS.snooze:
        this.triageLog.push({ id: command.id, type: command.type, payload: command.payload });
        return this.#triageCommand(command, reject, applied);
      case MAIL_COMMANDS.undo:
        this.triageLog.push({ id: command.id, type: command.type, payload: command.payload });
        return this.#undo(command, reject, applied);
      default:
        return undefined;
    }
  }

  // ---- Triage -------------------------------------------------------------------------------

  /** The user's state for a thread (snooze, done), if any. */
  threadState(id: Id<'thr'>): ThreadState | undefined {
    return this.#states.get(id);
  }

  #systemLabels(): SystemLabels {
    return new SystemLabels({
      labels: new Map(this.labels.map((l) => [l.id as string, l])),
      mailboxes: new Map([...this.#boxes.values()].map((b) => [b.mailbox.id, b.mailbox])),
    });
  }

  /** Replace a thread's summary (triage) and emit it; returns the new row. */
  #writeThread(id: Id<'thr'>, state: TriageState, commandId?: Id<'cmd'>): ThreadSummary {
    const entry = this.#threads.get(id)!;
    const next: ThreadSummary = {
      ...entry.summary,
      ...state,
      revision: entry.summary.revision + 1,
    };
    entry.summary = next;
    this.#messages.delete(id);
    this.#ordered = this.#ordered.map((t) => (t.id === id ? next : t));
    this.#invalidate();
    this.#emit('mailbox', next.mailboxId, MAIL_ENTITIES.thread, id, next.revision, next, commandId);
    return next;
  }

  #writeState(
    thread: ThreadSummary,
    patch: Partial<Pick<ThreadState, 'snoozedUntil' | 'doneAt' | 'wokeAt'>> | undefined,
    commandId?: Id<'cmd'>,
  ): string | undefined {
    const current = this.#states.get(thread.id);
    const base: ThreadState = current ?? {
      threadId: thread.id,
      userId: this.#host.userId,
      mailboxId: thread.mailboxId,
      snoozedUntil: null,
      wokeAt: null,
      doneAt: null,
      screen: null,
      heldSince: null,
      remindAt: null,
      remindIfNoReply: true,
      remindSetBy: 'user',
      revision: 0,
    };
    const next = { ...base, ...patch };
    if (
      current &&
      next.snoozedUntil === current.snoozedUntil &&
      next.doneAt === current.doneAt &&
      next.wokeAt === current.wokeAt
    )
      return undefined;
    if (!current && !next.snoozedUntil && !next.doneAt && !next.wokeAt) return undefined;
    const stored = { ...next, revision: base.revision + 1 };
    this.#states.set(thread.id, stored);
    this.#invalidate();
    return this.#emit(
      'user',
      this.#host.userId,
      MAIL_ENTITIES.threadState,
      thread.id,
      stored.revision,
      stored,
      commandId,
    );
  }

  #triageCommand(
    command: { id: Id<'cmd'>; type: string; payload: unknown },
    reject: (code: 'bad_request', message: string) => CommandResponse,
    applied: (seq: string, result?: unknown) => CommandResponse,
  ): CommandResponse {
    const schema = {
      [MAIL_COMMANDS.archive]: ArchiveThreadsPayload,
      [MAIL_COMMANDS.trash]: TrashThreadsPayload,
      [MAIL_COMMANDS.move]: MoveThreadsPayload,
      [MAIL_COMMANDS.setLabels]: SetThreadLabelsPayload,
      [MAIL_COMMANDS.setRead]: SetReadPayload,
      [MAIL_COMMANDS.setStarred]: SetStarredPayload,
      [MAIL_COMMANDS.snooze]: SnoozeThreadsPayload,
    }[command.type]!;
    const parsed = schema.safeParse(command.payload);
    if (!parsed.success) return reject('bad_request', 'Invalid payload');
    const payload = parsed.data as Record<string, unknown> & { undoGroupId?: Id<'udg'> };
    if (!('threadIds' in payload)) return reject('bad_request', 'Message targets are not faked');
    if (command.type === MAIL_COMMANDS.archive && payload.done && !payload.archived)
      return reject('bad_request', '`done` requires `archived: true`');
    const triage = { type: command.type, payload } as unknown as TriageCommand;
    const system = this.#systemLabels();
    const labels = system.context.labels;
    if (command.type === MAIL_COMMANDS.move) {
      const label = labels.get(payload.labelId as string);
      if (label?.systemId && NOT_MOVABLE.has(label.systemId))
        return reject('bad_request', 'Threads cannot be moved to this label');
    }
    const moving = MOVING_COMMANDS.has(command.type);
    const skipped: TriageResult['skipped'] = [];
    const effects: TriageEffect[] = [];
    const touchedBoxes = new Set<MailboxData>();
    const missingArchive = new Map<Id<'mbx'>, number>();
    let seq: string | undefined;
    for (const threadId of new Set(payload.threadIds as Id<'thr'>[])) {
      const entry = this.#threads.get(threadId);
      const box = entry ? this.#boxes.get(entry.summary.mailboxId) : undefined;
      if (!entry || !box || box.mailbox.status === 'removing') {
        skipped.push({ id: threadId, reason: 'not_found' });
        continue;
      }
      const block = triageBlock(box.mailbox, moving);
      if (block) {
        skipped.push({ id: threadId, reason: block });
        continue;
      }
      const thread = entry.summary;
      const folders = !box.mailbox.capabilities.multiLabel;
      if (command.type === MAIL_COMMANDS.move) {
        const label = labels.get(payload.labelId as string);
        if (!label || label.mailboxId !== thread.mailboxId) {
          skipped.push({ id: threadId, reason: 'not_found' });
          continue;
        }
      }
      if (command.type === MAIL_COMMANDS.setLabels && folders) {
        skipped.push({ id: threadId, reason: 'not_found' });
        continue;
      }
      // Without an Inbox label the mailbox cannot archive, trash or move (as the server plans).
      if (moving && !box.bySystem.inbox) {
        skipped.push({ id: threadId, reason: 'move_unsupported' });
        continue;
      }
      if (
        folders &&
        (command.type === MAIL_COMMANDS.snooze || command.type === MAIL_COMMANDS.archive) &&
        !box.bySystem.archive &&
        (command.type !== MAIL_COMMANDS.snooze || payload.until !== null) &&
        (command.type !== MAIL_COMMANDS.archive || payload.archived)
      ) {
        // As the server: skipped, and the user is told the mailbox has no Archive folder.
        skipped.push({ id: threadId, reason: 'move_unsupported' });
        const mailboxId = box.mailbox.id;
        missingArchive.set(mailboxId, (missingArchive.get(mailboxId) ?? 0) + 1);
        continue;
      }
      const before = triageState(thread);
      const changedThread = applyOptimistic(triage, thread, system);
      const after = triageState(changedThread);
      const stateBefore = this.#states.get(threadId);
      let statePatch: Partial<ThreadState> | undefined;
      const now = new Date(this.now).toISOString();
      if (command.type === MAIL_COMMANDS.archive)
        statePatch = payload.archived
          ? payload.done
            ? { doneAt: now, snoozedUntil: null }
            : undefined
          : { doneAt: null, snoozedUntil: null };
      else if (command.type === MAIL_COMMANDS.snooze)
        statePatch =
          payload.until === null
            ? { snoozedUntil: null }
            : { snoozedUntil: payload.until as string, doneAt: null };
      else if (command.type === MAIL_COMMANDS.trash) statePatch = { snoozedUntil: null };
      else if (command.type === MAIL_COMMANDS.move)
        statePatch =
          labels.get(payload.labelId as string)?.systemId === 'inbox'
            ? { snoozedUntil: null, doneAt: null }
            : { snoozedUntil: null };
      if (changedThread !== thread) {
        this.#writeThread(threadId, after, command.id);
        seq = this.seqOf();
        touchedBoxes.add(box);
      }
      if (statePatch)
        seq = this.#writeState(this.#threads.get(threadId)!.summary, statePatch, command.id) ?? seq;
      const stateAfter = this.#states.get(threadId);
      if (changedThread !== thread || stateAfter !== stateBefore)
        effects.push({ threadId, before, after, stateBefore, stateAfter });
    }
    for (const box of touchedBoxes) this.#refreshMailboxStats(box, true);
    this.#triage.set(command.id, { undoGroupId: payload.undoGroupId, effects });
    for (const [mailboxId, count] of missingArchive)
      this.#host.notify?.({
        kind: 'write_failed',
        commandId: command.id,
        mailboxId,
        count,
        code: NO_ARCHIVE_FOLDER_CODE,
      });
    const result: TriageResult = { affected: effects.length, skipped };
    return seq !== undefined
      ? applied(this.seqOf(), result)
      : { id: command.id, status: 'applied', result };
  }

  /** The latest change-log seq (after the last emit). */
  seqOf(): string {
    return this.#lastSeq;
  }

  #undo(
    command: { id: Id<'cmd'>; type: string; payload: unknown },
    reject: (code: 'bad_request', message: string) => CommandResponse,
    applied: (seq: string, result?: unknown) => CommandResponse,
  ): CommandResponse {
    const parsed = UndoPayload.safeParse(command.payload);
    if (!parsed.success) return reject('bad_request', 'Invalid payload');
    const target = parsed.data;
    const records =
      'commandIds' in target
        ? target.commandIds.flatMap((id) => {
            const record = this.#triage.get(id);
            return record ? [record] : [];
          })
        : [...this.#triage.values()].filter((r) => r.undoGroupId === target.undoGroupId);
    const skipped: TriageResult['skipped'] = [];
    // As the server: per (thread, attribute) the first command's before and the last command's
    // after; each attribute restores only if it is still as the commands left it.
    type Attribute = { first: unknown; last: unknown };
    const groups = new Map<Id<'thr'>, Map<string, Attribute>>();
    const note = (threadId: Id<'thr'>, key: string, before: unknown, after: unknown) => {
      if (before === after) return;
      const attrs = groups.get(threadId) ?? new Map<string, Attribute>();
      groups.set(threadId, attrs);
      const existing = attrs.get(key);
      if (existing) existing.last = after;
      else attrs.set(key, { first: before, last: after });
    };
    for (const record of records) {
      for (const effect of record.effects) {
        const { threadId, before, after } = effect;
        note(threadId, 'unread', before.unreadCount > 0, after.unreadCount > 0);
        note(threadId, 'starred', before.starred, after.starred);
        for (const id of new Set([...before.labelIds, ...after.labelIds]))
          note(threadId, `label:${id}`, before.labelIds.includes(id), after.labelIds.includes(id));
        if (effect.stateBefore !== effect.stateAfter) {
          note(
            threadId,
            'snooze',
            effect.stateBefore?.snoozedUntil ?? null,
            effect.stateAfter?.snoozedUntil ?? null,
          );
          note(
            threadId,
            'done',
            effect.stateBefore?.doneAt ?? null,
            effect.stateAfter?.doneAt ?? null,
          );
        }
      }
      record.effects = [];
    }
    let affected = 0;
    let wrote = false;
    const touched = new Set<MailboxData>();
    for (const [threadId, attrs] of groups) {
      const entry = this.#threads.get(threadId);
      if (!entry) {
        skipped.push({ id: threadId, reason: 'not_found' });
        continue;
      }
      const thread = entry.summary;
      const state = this.#states.get(threadId);
      let labelIds = [...thread.labelIds];
      let unreadCount = thread.unreadCount;
      let starred = thread.starred;
      const statePatch: Partial<Pick<ThreadState, 'snoozedUntil' | 'doneAt'>> = {};
      let restored = 0;
      let superseded = 0;
      for (const [key, { first, last }] of attrs) {
        let current: unknown;
        if (key === 'unread') current = unreadCount > 0;
        else if (key === 'starred') current = starred;
        else if (key === 'snooze') current = state?.snoozedUntil ?? null;
        else if (key === 'done') current = state?.doneAt ?? null;
        else current = labelIds.includes(key.slice(6) as Id<'lbl'>);
        if (current !== last) {
          superseded++;
          continue;
        }
        restored++;
        if (key === 'unread') unreadCount = first ? Math.max(1, unreadCount) : 0;
        else if (key === 'starred') starred = first as boolean;
        else if (key === 'snooze') statePatch.snoozedUntil = first as string | null;
        else if (key === 'done') statePatch.doneAt = first as string | null;
        else {
          const id = key.slice(6) as Id<'lbl'>;
          labelIds = first ? [...labelIds, id] : labelIds.filter((x) => x !== id);
        }
      }
      if (restored === 0) {
        if (superseded > 0) skipped.push({ id: threadId, reason: 'superseded' });
        continue;
      }
      affected++;
      const next = { labelIds, unreadCount, starred };
      if (!sameState(triageState(thread), next)) {
        this.#writeThread(threadId, next, command.id);
        wrote = true;
        const box = this.#boxes.get(thread.mailboxId);
        if (box) touched.add(box);
      }
      if (
        Object.keys(statePatch).length > 0 &&
        this.#writeState(this.#threads.get(threadId)!.summary, statePatch, command.id)
      )
        wrote = true;
    }
    for (const box of touched) this.#refreshMailboxStats(box, true);
    const result: TriageResult = { affected, skipped };
    return wrote ? applied(this.seqOf(), result) : { id: command.id, status: 'applied', result };
  }

  /**
   * Simulate a permanent write-back failure for a command: its changes revert (as the server's
   * write-back job does) and a `write_failed` notification is written.
   */
  failWriteBack(commandId: Id<'cmd'>, code = 'missing_target'): boolean {
    const record = this.#triage.get(commandId);
    if (!record || record.effects.length === 0) return false;
    let mailboxId: Id<'mbx'> | undefined;
    let count = 0;
    for (const effect of record.effects) {
      const entry = this.#threads.get(effect.threadId);
      if (!entry || !sameState(triageState(entry.summary), effect.after)) continue;
      this.#writeThread(effect.threadId, effect.before);
      mailboxId = entry.summary.mailboxId;
      count++;
    }
    record.effects = [];
    if (!mailboxId || count === 0) return false;
    const box = this.#boxes.get(mailboxId);
    if (box) this.#refreshMailboxStats(box, true);
    this.#host.notify?.({ kind: 'write_failed', commandId, mailboxId, count, code });
    return true;
  }

  /** A message whose thread was read (as a client would have it), for compose fakes. */
  findMessage(id: Id<'msg'>): Message | undefined {
    return this.#findMessage(id)?.message;
  }

  /** Mailbox scopes for the session. */
  scopes(): { type: 'mailbox'; id: string }[] {
    return [...this.#boxes.keys()].map((id) => ({ type: 'mailbox', id }));
  }

  /** A `data:` URL for a blob path, for an in-page fake transport. */
  blobDataUrl(path: string): string | undefined {
    const response = this.handle(
      'GET',
      new URL(path, 'http://fake.local'),
      undefined,
      (status, body, headers) => ({
        status,
        headers: headers ?? {},
        body,
      }),
    );
    if (!response || response.status !== 200 || !(response.body instanceof Uint8Array))
      return undefined;
    let binary = '';
    for (const byte of response.body) binary += String.fromCharCode(byte);
    return `data:${response.headers['content-type'] ?? 'application/octet-stream'};base64,${btoa(binary)}`;
  }
}

function sameState(a: TriageState, b: TriageState): boolean {
  return (
    a.unreadCount === b.unreadCount &&
    a.starred === b.starred &&
    a.labelIds.length === b.labelIds.length &&
    a.labelIds.every((id) => b.labelIds.includes(id))
  );
}
