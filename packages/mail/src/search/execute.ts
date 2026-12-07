// SPDX-License-Identifier: AGPL-3.0-only

// Executes a parsed query on Postgres full-text search plus header filters. Messages match;
// threads are returned, newest first by `(sort_at, id)` with an opaque cursor.
//
// Two plans, chosen by a capped probe of matching messages:
// - selective (at most `commonTermCap` matches): the matching thread ids are collected
//   through the GIN index and windowed by sort key;
// - common-term guard (more matches): threads are walked newest first in a bounded scan
//   (`scanLimit` threads per page) and kept when a message matches, so a term found in a
//   large share of mail costs one short index walk instead of a full match set. Results are
//   ranked by recency, and a page may come back short with a `next` cursor.
import type { Executor, ScopeOrganizationId } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import { getTableColumns, sql, type SQL } from 'drizzle-orm';
import type { SortKey } from '../cursor.ts';
import type { ThreadRow } from '../mappers.ts';
import { threads } from '../schema.ts';
import { rowsOf } from '../threads.ts';
import type { Clause, ParsedQuery } from './parser.ts';

export interface SearchPlanOptions {
  /** Above this many matching messages the common-term guard applies. Default 2,000. */
  commonTermCap?: number;
  /** Threads scanned per page by the guard. Default 2,000. */
  scanLimit?: number;
}

export interface LocalSearchResult {
  threads: ThreadRow[];
  /** Key to continue after, or null when the scan reached the end. */
  next: SortKey | null;
  plan: 'selective' | 'guarded' | 'empty';
}

const IN_SYSTEM: Record<string, string> = {
  inbox: 'inbox',
  sent: 'sent',
  draft: 'draft',
  drafts: 'draft',
  spam: 'spam',
  trash: 'trash',
  important: 'important',
  archive: 'archive',
};

function likePattern(value: string): string {
  return `%${value.toLowerCase().replace(/[\\%_]/g, (char) => `\\${char}`)}%`;
}

function tsquery(clause: Extract<Clause, { kind: 'text' }>): SQL {
  return clause.phrase
    ? sql`phraseto_tsquery('simple', ${clause.value})`
    : sql`plainto_tsquery('simple', ${clause.value})`;
}

function labelMatch(value: string): SQL {
  const lowered = value.toLowerCase();
  return sql`exists (
    select 1 from mail.message_labels ml
      join mail.labels l on l.id = ml.label_id and l.organization_id = m.organization_id
    where ml.message_id = m.id and ml.provider_state <> 'pending_remove'
      and (lower(l.name) = ${lowered} or lower(replace(l.name, ' ', '-')) = ${lowered}
        or l.system_id = ${lowered} or l.id = ${value}))`;
}

function systemMatch(systemId: string): SQL {
  return sql`exists (
    select 1 from mail.message_labels ml
      join mail.labels l on l.id = ml.label_id and l.organization_id = m.organization_id
    where ml.message_id = m.id and ml.provider_state <> 'pending_remove'
      and l.system_id = ${systemId})`;
}

/** SQL for one clause over `m` (messages) and `b` (left-joined message_bodies). */
function clauseSql(clause: Clause): SQL | undefined {
  let condition: SQL | undefined;
  switch (clause.kind) {
    case 'text':
      // Negated text: messages without a body cannot be excluded, so they pass.
      if (clause.negated) {
        return sql`(b.search_vector is null or not (b.search_vector @@ ${tsquery(clause)}))`;
      }
      return undefined; // Positive text is combined into one tsquery.
    case 'from':
      condition = sql`m.search_from like ${likePattern(clause.value)}`;
      break;
    case 'to':
      condition = sql`m.search_to like ${likePattern(clause.value)}`;
      break;
    case 'subject':
      condition = sql`lower(m.subject) like ${likePattern(clause.value)}`;
      break;
    case 'has':
      condition =
        clause.value === 'list'
          ? sql`(m.list_id is not null or m.unsubscribe is not null)`
          : sql`m.has_attachments`;
      break;
    case 'is':
      condition =
        clause.value === 'unread'
          ? sql`m.unread`
          : clause.value === 'read'
            ? sql`not m.unread`
            : sql`m.starred`;
      break;
    case 'label':
      condition = labelMatch(clause.value);
      break;
    case 'in': {
      const value = clause.value.toLowerCase();
      if (value === 'anywhere') return undefined;
      if (value === 'starred') condition = sql`m.starred`;
      else if (IN_SYSTEM[value]) condition = systemMatch(IN_SYSTEM[value]);
      else condition = labelMatch(clause.value);
      break;
    }
    case 'before':
      condition = sql`m.internal_date < ${clause.value.toISOString()}::timestamptz`;
      break;
    case 'after':
      condition = sql`m.internal_date >= ${clause.value.toISOString()}::timestamptz`;
      break;
  }
  return clause.negated ? sql`not (${condition})` : condition;
}

/** Gmail leaves spam and trash out unless the query asks for them. */
function includesSpamOrTrash(query: ParsedQuery): boolean {
  return query.clauses.some(
    (clause) =>
      clause.kind === 'in' &&
      !clause.negated &&
      ['spam', 'trash', 'anywhere'].includes(clause.value.toLowerCase()),
  );
}

interface Compiled {
  /** Positive full-text query, when any. */
  query: SQL | undefined;
  /** Message-level predicate over `m` and `b`. */
  where: SQL;
  needsBody: boolean;
}

/**
 * Where a search runs: one workspace (every raw statement filters by its `organization_id`, as
 * the scoped helper would) and the mailboxes of it the caller may read.
 */
export interface SearchScope {
  organizationId: ScopeOrganizationId;
  mailboxIds: readonly Id<'mbx'>[];
}

/**
 * A thread-level filter on top of a search (an inline view query): `where` is a predicate over
 * `mail.threads` (`viewPredicate`), and `includeHidden` lets spam and trash through when the
 * filter asks for them.
 */
export interface ThreadFilter {
  where: SQL;
  includeHidden: boolean;
}

function compile(query: ParsedQuery, scope: SearchScope): Compiled {
  const { mailboxIds } = scope;
  const positive = query.clauses.filter(
    (clause): clause is Extract<Clause, { kind: 'text' }> =>
      clause.kind === 'text' && !clause.negated,
  );
  const tsq =
    positive.length > 0
      ? sql.join(
          positive.map((clause) => tsquery(clause)),
          sql` && `,
        )
      : undefined;
  const parts: SQL[] = [
    sql`m.organization_id = ${scope.organizationId}`,
    sql`m.mailbox_id in (${sql.join(
      mailboxIds.map((id) => sql`${id}`),
      sql`, `,
    )})`,
    sql`m.deleted_at is null`,
  ];
  if (tsq) parts.push(sql`b.search_vector @@ (${tsq})`);
  for (const clause of query.clauses) {
    const part = clauseSql(clause);
    if (part) parts.push(part);
  }
  return {
    query: tsq,
    where: sql.join(parts, sql` and `),
    needsBody: query.clauses.some((clause) => clause.kind === 'text'),
  };
}

function fromMessages(compiled: Compiled): SQL {
  if (!compiled.needsBody) return sql`mail.messages m`;
  return compiled.query
    ? sql`mail.messages m join mail.message_bodies b
        on b.message_id = m.id and b.organization_id = m.organization_id`
    : sql`mail.messages m left join mail.message_bodies b
        on b.message_id = m.id and b.organization_id = m.organization_id`;
}

/**
 * `select m.thread_id ...` for messages in `mailboxIds` matching every clause (one message must
 * match them all, as in search). Saved views use it for their search-path clauses.
 */
export function matchingThreadIds(query: ParsedQuery, scope: SearchScope): SQL {
  const compiled = compile(query, scope);
  return sql`select m.thread_id from ${fromMessages(compiled)} where ${compiled.where}`;
}

function threadScope(search: SearchScope, query: ParsedQuery, filter?: ThreadFilter): SQL {
  let scope = sql`t.organization_id = ${search.organizationId} and t.mailbox_id in (${sql.join(
    search.mailboxIds.map((id) => sql`${id}`),
    sql`, `,
  )})`;
  if (filter) {
    // The predicate names `mail.threads` columns by table name: checked on that row of `t`.
    scope = sql`${scope} and exists (select 1 from mail.threads where ${threads.organizationId} = t.organization_id
      and ${threads.id} = t.id and (${filter.where}))`;
  }
  return includesSpamOrTrash(query) || filter?.includeHidden ? scope : sql`${scope} and t.in_all`;
}

function keyBefore(key: SortKey | undefined): SQL {
  if (!key) return sql``;
  return sql` and (t.sort_at, t.id) < (${new Date(key.at).toISOString()}::timestamptz, ${key.id})`;
}

const THREAD_COLUMNS = sql.raw(
  Object.values(getTableColumns(threads))
    .map((column) => `t."${column.name}"`)
    .join(', '),
);

function toRow(raw: Record<string, unknown>): ThreadRow {
  const date = (value: unknown) => (value instanceof Date ? value : new Date(value as string));
  return {
    id: raw.id as Id<'thr'>,
    organizationId: raw.organization_id as Id<'org'>,
    mailboxId: raw.mailbox_id as Id<'mbx'>,
    providerThreadId: raw.provider_thread_id as string,
    subject: raw.subject as string,
    participants: (typeof raw.participants === 'string'
      ? JSON.parse(raw.participants)
      : raw.participants) as ThreadRow['participants'],
    snippet: raw.snippet as string,
    lastMessageAt: date(raw.last_message_at),
    messageCount: Number(raw.message_count),
    unreadCount: Number(raw.unread_count),
    starred: Boolean(raw.starred),
    hasAttachments: Boolean(raw.has_attachments),
    labelIds: parseTextArray(raw.label_ids),
    inAll: Boolean(raw.in_all),
    lastSenderAuthenticated: Boolean(raw.last_sender_authenticated),
    wokeAt: raw.woke_at == null ? null : date(raw.woke_at),
    sortAt: date(raw.sort_at),
    revision: Number(raw.revision),
    createdAt: date(raw.created_at),
    updatedAt: date(raw.updated_at),
  };
}

function parseTextArray(value: unknown): string[] {
  if (Array.isArray(value)) return value as string[];
  if (typeof value === 'string') {
    const inner = value.replace(/^\{|\}$/g, '');
    return inner === '' ? [] : inner.split(',').map((item) => item.replace(/^"|"$/g, ''));
  }
  return [];
}

/** Runs the local part of a search for one page. */
export async function searchLocal(
  db: Executor,
  query: ParsedQuery,
  scope: SearchScope,
  after: SortKey | undefined,
  limit: number,
  options: SearchPlanOptions = {},
  filter?: ThreadFilter,
): Promise<LocalSearchResult> {
  if (scope.mailboxIds.length === 0 || query.clauses.length === 0) {
    return { threads: [], next: null, plan: 'empty' };
  }
  const cap = options.commonTermCap ?? 2000;
  const scanLimit = Math.max(limit + 1, options.scanLimit ?? 2000);
  const compiled = compile(query, scope);
  const from = fromMessages(compiled);

  const probe = rowsOf<{ n: number | string }>(
    await db.execute(sql`
      select count(*) as n from (select 1 from ${from} where ${compiled.where} limit ${cap + 1}) s`),
  );
  const matches = Number(probe[0]?.n ?? 0);
  if (matches === 0) return { threads: [], next: null, plan: 'selective' };

  if (matches <= cap) {
    const rows = rowsOf<Record<string, unknown>>(
      await db.execute(sql`
        select ${THREAD_COLUMNS} from mail.threads t
        where ${threadScope(scope, query, filter)}${keyBefore(after)}
          and t.id in (select m.thread_id from ${from} where ${compiled.where})
        order by t.sort_at desc, t.id desc
        limit ${limit + 1}`),
    ).map(toRow);
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    return {
      threads: page,
      next: rows.length > limit && last ? { at: last.sortAt.getTime(), id: last.id } : null,
      plan: 'selective',
    };
  }

  // Common-term guard: a bounded newest-first walk with a per-thread match check.
  const rows = rowsOf<Record<string, unknown> & { matched: boolean | string }>(
    await db.execute(sql`
      select ${THREAD_COLUMNS}, exists (
          select 1 from ${from} where m.thread_id = t.id and ${compiled.where}
        ) as matched
      from (
        select * from mail.threads t
        where ${threadScope(scope, query, filter)}${keyBefore(after)}
        order by t.sort_at desc, t.id desc
        limit ${scanLimit}
      ) t
      order by t.sort_at desc, t.id desc`),
  );
  const page: ThreadRow[] = [];
  let lastConsidered: ThreadRow | undefined;
  for (const raw of rows) {
    const row = toRow(raw);
    if (raw.matched === true || raw.matched === 't') {
      if (page.length === limit) break;
      page.push(row);
    }
    lastConsidered = row;
  }
  const exhausted = rows.length < scanLimit && page.length < limit;
  const boundary = page.length === limit ? page.at(-1) : lastConsidered;
  return {
    threads: page,
    next: exhausted || !boundary ? null : { at: boundary.sortAt.getTime(), id: boundary.id },
    plan: 'guarded',
  };
}
