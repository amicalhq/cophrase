// SPDX-License-Identifier: AGPL-3.0-only

import type {
  Label,
  SystemLabel,
  ThreadState,
  ThreadSummary,
  View,
  ViewClause,
} from '@cophrase/contracts';
import { filterViewClauses, parseFilterView } from '@cophrase/contracts';
import type { ThreadListSource } from './api.ts';

/**
 * List order: the server's sort key, `sortAt` descending (the later of the last message and the
 * last snooze wake), then id descending. ISO timestamps from the server compare as strings.
 */
export function compareThreads(
  a: { sortAt: string; id: string },
  b: { sortAt: string; id: string },
): number {
  if (a.sortAt !== b.sortAt) return a.sortAt > b.sortAt ? -1 : 1;
  if (a.id === b.id) return 0;
  return a.id > b.id ? -1 : 1;
}

export interface ViewContext {
  /** Labels by id, for system-label membership and `label:` names. */
  labels: ReadonlyMap<
    string,
    Pick<Label, 'id' | 'systemId'> & Partial<Pick<Label, 'name' | 'mailboxId'>>
  >;
  /** Mailboxes included in unified views. */
  unifiedMailboxIds: ReadonlySet<string>;
  /** Every readable mailbox (views naming a mailbox span it even when not unified). */
  readableMailboxIds?: ReadonlySet<string>;
  /** Saved views by id (for `view:<id>`, `split:<id>` and `other`); unknown views ask the server. */
  views?: ReadonlyMap<string, Pick<View, 'id' | 'query' | 'presetKey'>>;
  /** `user_settings.layout.splits`, for `other`. */
  splits?: readonly string[];
  /**
   * The check-in hold: the current checkpoint (null when check-ins are off) and the user's
   * thread states by thread id. Without them, Inbox lists cannot judge the hold.
   */
  hold?: {
    checkpoint: Date | null;
    states: ReadonlyMap<
      string,
      Pick<ThreadState, 'heldSince' | 'snoozedUntil' | 'doneAt' | 'screen'>
    >;
    /** Home's preview filter for `held`; anything but `all` needs message data (server). */
    preview?: 'all' | 'people' | 'vip' | 'off';
  };
  /**
   * Evaluates a search-path clause (sender, subject, text, dates) where message data is at
   * hand (test fakes). Clients leave it out: those clauses are the server's.
   */
  searchClause?: (thread: ThreadSummary, clause: ViewClause) => boolean | undefined;
}

/** `in:` values naming a built-in label (as on the server). */
const IN_SYSTEM: Readonly<Record<string, SystemLabel>> = {
  inbox: 'inbox',
  sent: 'sent',
  draft: 'draft',
  drafts: 'draft',
  spam: 'spam',
  trash: 'trash',
  important: 'important',
  archive: 'archive',
};

const INDEX_KINDS = new Set<ViewClause['kind']>([
  'label',
  'label_id',
  'mailbox',
  'is',
  'has',
  'in',
  'since',
]);

/**
 * `index` when every clause reads thread columns (label, mailbox, unread, starred,
 * attachments): such views are counted and matched here. Other clauses (sender, subject, text,
 * dates) run on the server's search path: uncounted, refetched on change.
 */
export function viewPath(clauses: readonly ViewClause[]): 'index' | 'search' {
  return clauses.every((clause) => INDEX_KINDS.has(clause.kind)) ? 'index' : 'search';
}

const INBOX: ViewClause = { kind: 'in', value: 'inbox', negated: false };

/** The clauses a source filters by, or undefined for built-in and label sources. */
export function sourceClauses(
  source: ThreadListSource,
  views: ViewContext['views'],
): ViewClause[] | undefined {
  const view = source.view;
  const filter = parseFilterView(view);
  if (filter) return filterViewClauses(filter);
  if (view.startsWith('view:') || view.startsWith('split:')) {
    const saved = views?.get(view.slice(view.indexOf(':') + 1));
    if (!saved) return undefined;
    return view.startsWith('split:') ? [...saved.query.clauses, INBOX] : saved.query.clauses;
  }
  return undefined;
}

/**
 * Whether a source has counts, positions and anchors (index-backed). Saved views and splits on
 * the search path, and "Other" when any split is, are listed page by page instead.
 */
export function isCountedSource(
  source: ThreadListSource,
  context: Pick<ViewContext, 'views' | 'splits'>,
): boolean | undefined {
  const view = source.view;
  const filter = parseFilterView(view);
  if (filter) return viewPath(filterViewClauses(filter)) === 'index';
  if (view === 'other') {
    for (const id of context.splits ?? []) {
      const saved = context.views?.get(id);
      if (!saved) continue;
      if (viewPath(saved.query.clauses) === 'search') return false;
    }
    return true;
  }
  if (view.startsWith('view:') || view.startsWith('split:')) {
    const saved = context.views?.get(view.slice(view.indexOf(':') + 1));
    if (!saved) return undefined;
    if (saved.presetKey && view.startsWith('view:')) return true;
    return viewPath(saved.query.clauses) === 'index';
  }
  return true;
}

type Tri = boolean | undefined;

function and3(a: Tri, b: Tri): Tri {
  if (a === false || b === false) return false;
  if (a === undefined || b === undefined) return undefined;
  return true;
}

function not3(a: Tri): Tri {
  return a === undefined ? undefined : !a;
}

interface Membership {
  system: Set<SystemLabel>;
  /** The thread carries a spam or trash label but other messages may be outside them. */
  hiddenUnsure: boolean;
  hidden: boolean;
}

function membership(thread: ThreadSummary, context: ViewContext): Membership | undefined {
  const system = new Set<SystemLabel>();
  for (const id of thread.labelIds) {
    const label = context.labels.get(id);
    if (!label) return undefined;
    if (label.systemId) system.add(label.systemId);
  }
  const hidden = system.has('spam') || system.has('trash');
  return { system, hidden, hiddenUnsure: hidden && thread.messageCount > 1 };
}

/** Labels a `label:` value names (by name, dashes for spaces, built-in id or id), in scope. */
function labelsNamed(context: ViewContext, value: string, mailboxIds: ReadonlySet<string>) {
  const lowered = value.toLowerCase();
  const ids = new Set<string>();
  for (const label of context.labels.values()) {
    if (label.mailboxId != null && !mailboxIds.has(label.mailboxId)) continue;
    const name = label.name?.toLowerCase();
    if (
      label.id === value ||
      label.systemId === lowered ||
      name === lowered ||
      name?.replaceAll(' ', '-') === lowered
    ) {
      ids.add(label.id);
    }
  }
  return ids;
}

function includesHidden(clauses: readonly ViewClause[]): boolean {
  return clauses.some((clause) => {
    if (clause.negated || clause.kind !== 'in') return false;
    const value = clause.value.toLowerCase();
    return value === 'anywhere' || value === 'spam' || value === 'trash';
  });
}

function isInboxView(clauses: readonly ViewClause[]): boolean {
  return clauses.some(
    (clause) => clause.kind === 'in' && !clause.negated && clause.value.toLowerCase() === 'inbox',
  );
}

function hasAny(thread: ThreadSummary, ids: ReadonlySet<string>): boolean {
  return thread.labelIds.some((id) => ids.has(id));
}

function clauseMatches(
  thread: ThreadSummary,
  clause: ViewClause,
  context: ViewContext,
  mailboxIds: ReadonlySet<string>,
  member: Membership,
): Tri {
  let result: Tri;
  switch (clause.kind) {
    case 'mailbox':
      result = thread.mailboxId === clause.value;
      break;
    case 'is':
      result =
        clause.value === 'unread'
          ? thread.unreadCount > 0
          : clause.value === 'read'
            ? thread.unreadCount === 0
            : thread.starred;
      break;
    case 'has':
      result = thread.hasAttachments;
      break;
    case 'since':
      result = Date.parse(thread.lastMessageAt) >= Date.parse(clause.value);
      break;
    case 'label_id':
      result = thread.labelIds.includes(clause.value);
      break;
    case 'label':
      result = hasAny(thread, labelsNamed(context, clause.value, mailboxIds));
      break;
    case 'in': {
      const value = clause.value.toLowerCase();
      if (value === 'anywhere') result = true;
      else if (value === 'starred') result = thread.starred;
      else if (IN_SYSTEM[value]) result = member.system.has(IN_SYSTEM[value]);
      else result = hasAny(thread, labelsNamed(context, clause.value, mailboxIds));
      break;
    }
    default:
      // Sender, recipient, subject, text and dates need messages: the server decides.
      result = context.searchClause?.(thread, clause);
  }
  return clause.negated ? not3(result) : result;
}

/** A thread against a view's clauses (ANDed), as the server's compiler evaluates them. */
export function matchClauses(
  thread: ThreadSummary,
  clauses: readonly ViewClause[],
  context: ViewContext,
  mailboxIds: ReadonlySet<string>,
): Tri {
  const member = membership(thread, context);
  if (!member) return undefined;
  let result: Tri = true;
  if (!includesHidden(clauses)) {
    result = member.hiddenUnsure ? undefined : !member.hidden;
  }
  // Index clauses first: a definite false settles the view even with search-path clauses.
  const ordered = [...clauses].sort(
    (a, b) => Number(!INDEX_KINDS.has(a.kind)) - Number(!INDEX_KINDS.has(b.kind)),
  );
  for (const clause of ordered) {
    result = and3(result, clauseMatches(thread, clause, context, mailboxIds, member));
    if (result === false) return false;
  }
  return result;
}

/**
 * Whether the hold keeps `thread` out of Inbox lists. Without hold data the client treats
 * nothing as held (the server's lists stay authoritative; a reconcile corrects them).
 */
function isHeld(thread: ThreadSummary, context: ViewContext): boolean {
  const hold = context.hold;
  // Screened threads (Screener, blocked) stay out of Inbox lists like held ones.
  if (hold?.states.get(thread.id)?.screen) return true;
  if (!hold?.checkpoint) return false;
  const since = hold.states.get(thread.id)?.heldSince;
  return since ? Date.parse(since) > hold.checkpoint.getTime() : false;
}

function scopeFor(
  source: ThreadListSource,
  clauses: readonly ViewClause[] | undefined,
  context: ViewContext,
): ReadonlySet<string> {
  const named = (clauses ?? [])
    .filter((clause) => clause.kind === 'mailbox' && !clause.negated)
    .map((clause) => clause.value);
  let ids: Set<string>;
  if (named.length > 0) {
    const readable = context.readableMailboxIds ?? context.unifiedMailboxIds;
    ids = new Set(named.filter((id) => readable.has(id)));
  } else {
    ids = new Set(context.unifiedMailboxIds);
  }
  if (source.mailboxId !== undefined) {
    ids = ids.has(source.mailboxId) || named.length === 0 ? new Set([source.mailboxId]) : new Set();
  }
  return ids;
}

/**
 * Whether a thread belongs to a list, computed on the client from its labels and flags so
 * feed upserts can enter or leave loaded windows without a refetch. `undefined` means the
 * client cannot tell (a label or view it does not know, a search-path clause, the hold without
 * thread states), and the caller should ask the server.
 */
export function threadInView(
  thread: ThreadSummary,
  source: ThreadListSource,
  context: ViewContext,
): boolean | undefined {
  const view = source.view;

  // Whether a thread is from people needs its messages' list headers: the server's call.
  if (view === 'people') return undefined;
  const filter = parseFilterView(view);
  if (filter) {
    const clauses = filterViewClauses(filter);
    const scope = scopeFor(source, clauses, context);
    if (!scope.has(thread.mailboxId)) return false;
    const result = matchClauses(thread, clauses, context, scope);
    return isInboxView(clauses) ? and3(result, not3(isHeld(thread, context))) : result;
  }
  if (view.startsWith('view:') || view.startsWith('split:') || view === 'other') {
    return savedView(thread, source, context);
  }

  if (source.mailboxId !== undefined) {
    if (thread.mailboxId !== source.mailboxId) return false;
  } else if (!context.unifiedMailboxIds.has(thread.mailboxId)) {
    return false;
  }
  if (view.startsWith('label:')) return thread.labelIds.includes(view.slice(6) as never);

  const member = membership(thread, context);
  if (!member) return undefined;
  const { system, hidden, hiddenUnsure } = member;
  // Server lists use `in_all` (some message outside spam and trash): a thread with a spam or
  // trash message beside others cannot be judged from labels alone.
  const visible = hiddenUnsure ? undefined : !hidden;
  switch (view) {
    case 'inbox':
      // Like the server's Inbox: every thread with an Inbox membership, less the held ones.
      return system.has('inbox') && !isHeld(thread, context);
    case 'held': {
      if (
        context.hold?.preview &&
        context.hold.preview !== 'all' &&
        context.hold.preview !== 'off'
      ) {
        return undefined;
      }
      if (!context.hold) return undefined;
      const base = matchClauses(thread, [INBOX], context, context.unifiedMailboxIds);
      if (context.hold.states.get(thread.id)?.screen) return false;
      return and3(base, isHeld(thread, context));
    }
    case 'all':
      return visible;
    case 'starred':
      return and3(thread.starred, visible);
    case 'unread':
      return and3(thread.unreadCount > 0, visible);
    case 'sent':
      return system.has('sent') && !system.has('trash');
    case 'drafts':
      return system.has('draft') && !system.has('trash');
    case 'spam':
      return system.has('spam');
    case 'trash':
      return system.has('trash');
    default:
      return undefined;
  }
}

const PRESET_VIEWS: Record<string, ThreadListSource['view']> = {
  inbox: 'inbox',
  starred: 'starred',
  sent: 'sent',
  drafts: 'drafts',
  spam: 'spam',
  trash: 'trash',
  all: 'all',
};

function savedView(thread: ThreadSummary, source: ThreadListSource, context: ViewContext): Tri {
  const view = source.view;
  if (view === 'other') {
    const scope = scopeFor(source, undefined, context);
    if (!scope.has(thread.mailboxId)) return false;
    let result = matchClauses(thread, [INBOX], context, scope);
    if (result === false) return false;
    for (const id of context.splits ?? []) {
      const saved = context.views?.get(id);
      if (!saved) {
        // A split the client does not know yet (a deleted one is ignored by the server too).
        if (context.views === undefined) return undefined;
        continue;
      }
      result = and3(
        result,
        not3(matchClauses(thread, [...saved.query.clauses, INBOX], context, scope)),
      );
      if (result === false) return false;
    }
    return and3(result, not3(isHeld(thread, context)));
  }
  const id = view.slice(view.indexOf(':') + 1);
  const saved = context.views?.get(id);
  if (!saved) return undefined;
  const split = view.startsWith('split:');
  if (!split && saved.presetKey) {
    const builtIn = PRESET_VIEWS[saved.presetKey];
    if (builtIn) return threadInView(thread, { ...source, view: builtIn }, context);
    const scope = scopeFor(source, undefined, context);
    if (!scope.has(thread.mailboxId)) return false;
    const state = context.hold?.states.get(thread.id);
    if (!context.hold) return undefined;
    switch (saved.presetKey) {
      case 'done':
        return and3(state?.doneAt != null, matchClauses(thread, [], context, scope));
      case 'snoozed':
        return state?.snoozedUntil != null;
      case 'screener':
        return state?.screen === 'pending';
      default:
        return undefined;
    }
  }
  const clauses = split ? [...saved.query.clauses, INBOX] : saved.query.clauses;
  const scope = scopeFor(source, clauses, context);
  if (!scope.has(thread.mailboxId)) return false;
  const result = matchClauses(thread, clauses, context, scope);
  return isInboxView(clauses) ? and3(result, not3(isHeld(thread, context))) : result;
}
