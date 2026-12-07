// SPDX-License-Identifier: AGPL-3.0-only

// The view query compiler: a saved view's clauses (the search AST) become one SQL predicate over
// `mail.threads` plus the index that drives its list window.
//
// Index-backed clauses (label, label_id, mailbox, is:, has:attachment, in:) read thread columns
// (`label_ids`, `mailbox_id`, `unread_count`, `starred`, `has_attachments`), so their views are
// counted and clients match feed rows without asking. Every other clause (sender, recipient,
// subject, text, dates) is a search-path clause: the view keeps threads with a message matching
// all of them (as search does), through `matchingThreadIds`. Search-path views are not counted.
import { type ScopeOrganizationId } from '@cophrase/db';
import type { SystemLabel, ViewClause } from '@cophrase/contracts';
import type { Id } from '@cophrase/ids';
import { sql, type SQL } from 'drizzle-orm';
import { threads } from '../schema.ts';
import { matchingThreadIds } from '../search/execute.ts';
import type { Clause } from '../search/parser.ts';

export type ViewPath = 'index' | 'search';

/** `in:` values that name a built-in label (others name a label, or `starred`/`anywhere`). */
export const IN_SYSTEM: Readonly<Record<string, SystemLabel>> = {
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

export function isIndexClause(clause: ViewClause): boolean {
  return INDEX_KINDS.has(clause.kind);
}

/** `index` when every clause is index-backed. */
export function viewPath(clauses: readonly ViewClause[]): ViewPath {
  return clauses.every(isIndexClause) ? 'index' : 'search';
}

export interface LabelInfo {
  id: Id<'lbl'>;
  /** Null for app labels (the caller's own or the organization's), which span mailboxes. */
  mailboxId: Id<'mbx'> | null;
  name: string;
  systemId: SystemLabel | null;
}

export interface CompileScope {
  /** Mailboxes the view spans (already narrowed by the request). */
  mailboxIds: readonly Id<'mbx'>[];
  /** The caller's workspace: search clauses filter by it. */
  organizationId: ScopeOrganizationId;
  /** Labels of those mailboxes, and the app labels the caller may see. */
  labels: readonly LabelInfo[];
}

/** Labels a `label:` value names: by name (spaces as dashes too), built-in id, or label id. */
export function labelsNamed(labels: readonly LabelInfo[], value: string): Id<'lbl'>[] {
  const lowered = value.toLowerCase();
  return labels
    .filter(
      (label) =>
        label.id === value ||
        label.systemId === lowered ||
        label.name.toLowerCase() === lowered ||
        label.name.toLowerCase().replaceAll(' ', '-') === lowered,
    )
    .map((label) => label.id);
}

/** The label ids an index clause about labels stands for, or a thread flag. */
type LabelTarget =
  | { kind: 'labels'; ids: Id<'lbl'>[]; system?: SystemLabel }
  | { kind: 'starred' }
  | { kind: 'anywhere' };

function labelTarget(clause: ViewClause, scope: CompileScope): LabelTarget | undefined {
  const inScope = (id: Id<'lbl'>) => scope.labels.some((label) => label.id === id);
  switch (clause.kind) {
    case 'label_id':
      return { kind: 'labels', ids: inScope(clause.value) ? [clause.value] : [] };
    case 'label':
      return { kind: 'labels', ids: labelsNamed(scope.labels, clause.value) };
    case 'in': {
      const value = clause.value.toLowerCase();
      if (value === 'anywhere') return { kind: 'anywhere' };
      if (value === 'starred') return { kind: 'starred' };
      const system = IN_SYSTEM[value];
      if (system) {
        return {
          kind: 'labels',
          ids: scope.labels.filter((label) => label.systemId === system).map((label) => label.id),
          system,
        };
      }
      return { kind: 'labels', ids: labelsNamed(scope.labels, clause.value) };
    }
    default:
      return undefined;
  }
}

function hasLabel(ids: readonly Id<'lbl'>[]): SQL {
  if (ids.length === 0) return sql`false`;
  if (ids.length === 1) return sql`${ids[0]} = any(${threads.labelIds})`;
  return sql`${threads.labelIds} && array[${sql.join(
    ids.map((id) => sql`${id}`),
    sql`, `,
  )}]::text[]`;
}

/** Spam and trash stay out unless a clause asks for them (as in search). */
export function includesHidden(clauses: readonly ViewClause[]): boolean {
  return clauses.some((clause) => {
    if (clause.negated || clause.kind !== 'in') return false;
    const value = clause.value.toLowerCase();
    return value === 'anywhere' || value === 'spam' || value === 'trash';
  });
}

/** Whether the view is an Inbox view (a positive `in:inbox`): the check-in hold applies. */
export function isInboxView(clauses: readonly ViewClause[]): boolean {
  return clauses.some(
    (clause) => clause.kind === 'in' && !clause.negated && clause.value.toLowerCase() === 'inbox',
  );
}

function toSearchClause(clause: ViewClause): Clause {
  if (clause.kind === 'before' || clause.kind === 'after') {
    return { kind: clause.kind, value: new Date(clause.value), negated: clause.negated };
  }
  return clause as Clause;
}

function indexPredicate(clause: ViewClause, scope: CompileScope): SQL {
  let condition: SQL;
  switch (clause.kind) {
    case 'mailbox':
      condition = sql`${threads.mailboxId} = ${clause.value}`;
      break;
    case 'is':
      condition =
        clause.value === 'unread'
          ? sql`${threads.unreadCount} > 0`
          : clause.value === 'read'
            ? sql`${threads.unreadCount} = 0`
            : sql`${threads.starred}`;
      break;
    case 'has':
      condition = sql`${threads.hasAttachments}`;
      break;
    case 'since':
      condition = sql`${threads.lastMessageAt} >= ${clause.value}::timestamptz`;
      break;
    default: {
      const target = labelTarget(clause, scope)!;
      condition =
        target.kind === 'starred'
          ? sql`${threads.starred}`
          : target.kind === 'anywhere'
            ? sql`true`
            : hasLabel(target.ids);
    }
  }
  return clause.negated ? sql`not (${condition})` : condition;
}

/**
 * The view's predicate over `mail.threads` (without mailbox scope). Search-path clauses form one
 * group: some message of the thread matches all of them. `inAll: false` leaves spam and trash
 * to whatever the predicate is combined with (an inline query narrowing another view).
 */
export function viewPredicate(
  clauses: readonly ViewClause[],
  scope: CompileScope,
  options: { inAll?: boolean } = {},
): SQL {
  const parts: SQL[] = [];
  if (options.inAll !== false && !includesHidden(clauses)) parts.push(sql`${threads.inAll}`);
  const search: Clause[] = [];
  for (const clause of clauses) {
    if (isIndexClause(clause)) parts.push(indexPredicate(clause, scope));
    else search.push(toSearchClause(clause));
  }
  if (search.length > 0) {
    parts.push(
      scope.mailboxIds.length === 0
        ? sql`false`
        : sql`${threads.id} in (${matchingThreadIds({ clauses: search }, scope)})`,
    );
  }
  return parts.length === 0 ? sql`true` : sql.join(parts, sql` and `);
}

/** The index that drives a view's window: a label's memberships, or a thread index. */
export type Driver =
  | { kind: 'labels'; labelIds: Id<'lbl'>[]; system?: SystemLabel }
  | { kind: 'threads'; filter: 'all' | 'starred' | 'unread' | 'attachments' };

/**
 * Picks the index to walk: the most specific positive label clause (a user label over a
 * built-in one, Inbox last), else a flag index (starred, unread, attachments), else all mail.
 * The full predicate is applied on top, so the choice only affects speed.
 */
export function chooseDriver(clauses: readonly ViewClause[], scope: CompileScope): Driver {
  let best: { rank: number; ids: Id<'lbl'>[]; system?: SystemLabel } | undefined;
  let starred = false;
  let unread = false;
  let attachments = false;
  for (const clause of clauses) {
    if (clause.negated) continue;
    if (clause.kind === 'is') {
      if (clause.value === 'starred') starred = true;
      if (clause.value === 'unread') unread = true;
      continue;
    }
    if (clause.kind === 'has') {
      attachments = true;
      continue;
    }
    const target = labelTarget(clause, scope);
    if (!target) continue;
    if (target.kind === 'starred') {
      starred = true;
      continue;
    }
    if (target.kind !== 'labels') continue;
    const rank = target.system === 'inbox' ? 2 : target.system ? 1 : 0;
    if (!best || rank < best.rank) {
      best = { rank, ids: target.ids, ...(target.system ? { system: target.system } : {}) };
    }
  }
  if (best) {
    return { kind: 'labels', labelIds: best.ids, ...(best.system ? { system: best.system } : {}) };
  }
  if (starred) return { kind: 'threads', filter: 'starred' };
  if (unread) return { kind: 'threads', filter: 'unread' };
  if (attachments) return { kind: 'threads', filter: 'attachments' };
  return { kind: 'threads', filter: 'all' };
}
