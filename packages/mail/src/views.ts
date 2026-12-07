// SPDX-License-Identifier: AGPL-3.0-only

// List views as SQL over one driving index each: label views (inbox, sent, drafts, spam, trash,
// `label:<id>`) read `thread_labels`; all, starred and unread read `threads`; snoozed, screener
// and held read `thread_states`. Saved views, splits and "Other" compile to a predicate on top of
// a driving index (src/views/compile.ts). Windows are sort-key ranges on `(sort_at desc, id
// desc)` (`sort_at = greatest(last_message_at, woke_at)`, so a woken snooze surfaces at the
// top), never offsets. With check-ins on, Inbox lists (Inbox, splits, Other, saved views with
// `in:inbox`) leave out threads held since the last checkpoint; `held` lists exactly those.
import {
  checkpoint,
  type MailView,
  type SystemLabel,
  type ViewClause,
  type ViewQueryShape,
  filterViewClauses,
  parseFilterView,
} from '@cophrase/contracts';
import { type Executor, organizationScope, type ScopeOrganizationId } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import { ServerError, type RequestContext } from '@cophrase/server';
import { and, count, desc, eq, inArray, or, sql, type SQL } from 'drizzle-orm';
import { accessibleMailboxes } from './access.ts';
import { hiddenLabelIds } from './labels/visibility.ts';
import type { SortKey } from './cursor.ts';
import { VIEW_SYSTEM_LABEL, type ThreadRow } from './mappers.ts';
import { labels, threadLabels, threadStates, threads, views } from './schema.ts';
import { readUserSetting, viewsWorkspace } from './settings.ts';
import type { ThreadFilter } from './search/execute.ts';
import {
  chooseDriver,
  includesHidden,
  isInboxView,
  viewPath,
  viewPredicate,
  type CompileScope,
  type LabelInfo,
} from './views/compile.ts';
import { presetKeyOf, presetQuery, type PresetKey } from './views/presets.ts';

export {
  readUserSetting,
  registerHomeSettings,
  viewsWorkspace,
  type HomeSettingsReader,
} from './settings.ts';

interface Filtered {
  /** Extra predicate over `mail.threads` (saved-view clauses, the hold). */
  where?: SQL;
  /** False for search-path views: no counts, positions or anchors. */
  counted?: boolean;
}

export type ViewSource =
  | { kind: 'empty' }
  | ({
      kind: 'labels';
      /** The workspace every query of the view is scoped to. */
      organizationId: ScopeOrganizationId;
      /** Explicit label ids (per-mailbox built-in view, or `label:<id>`). */
      labelIds?: Id<'lbl'>[];
      /** Unified built-in view across mailboxes. */
      unified?: {
        organizationId: ScopeOrganizationId;
        systemId: SystemLabel;
        mailboxIds: Id<'mbx'>[];
      };
    } & Filtered)
  | ({
      kind: 'threads';
      filter: 'all' | 'starred' | 'unread' | 'attachments';
      mailboxIds: Id<'mbx'>[];
      organizationId: ScopeOrganizationId;
    } & Filtered)
  | ({
      kind: 'states';
      organizationId: ScopeOrganizationId;
      userId: Id<'usr'>;
      /** Condition over `mail.thread_states` (snoozed, screened, held). */
      state: SQL;
      mailboxIds: Id<'mbx'>[];
    } & Filtered);

export interface ResolveOptions {
  /** The clock for check-in checkpoints. Defaults to the system clock. */
  now?: () => Date;
}

/**
 * What a list covers (the contract's thread list scope): a view, narrowed to one mailbox or to
 * several, and an inline query ANDed with it.
 */
export interface ListScope {
  view: MailView;
  /** One mailbox; 404 when the caller cannot read it. */
  mailboxId?: Id<'mbx'> | undefined;
  /**
   * Several mailboxes: the ones of them the caller reads in this workspace (other ids are
   * ignored, so a client sends one leg per workspace). Named mailboxes count whether or not
   * they are in the unified inbox.
   */
  mailboxIds?: readonly Id<'mbx'>[] | undefined;
  /** An inline view query (label clauses by name resolve to this workspace's labels). */
  query?: ViewQueryShape | undefined;
}

type Ctx = Pick<RequestContext, 'userId' | 'organizationId'>;

/** The user's current check-in checkpoint, or null when check-ins are off (a home setting). */
export async function userCheckpoint(db: Executor, ctx: Ctx, now: Date): Promise<Date | null> {
  const home = await readUserSetting(db, ctx, 'home');
  return checkpoint(now, {
    enabled: home.checkIns.enabled,
    times: home.checkIns.times,
    timeZone: home.checkIns.timeZone,
    manualCheckInAt: home.manualCheckInAt,
  });
}

/** Threads the user holds since `at`: Inbox lists leave them out. */
function notHeld(userId: Id<'usr'>, at: Date): SQL {
  return sql`not exists (select 1 from mail.thread_states hs where hs.user_id = ${userId}
    and hs.thread_id = ${threads.id} and hs.held_since > ${at.toISOString()}::timestamptz)`;
}

/** Threads the screener holds back (pending in Screener) or blocked: never in Inbox lists. */
function notScreened(userId: Id<'usr'>): SQL {
  return sql`not exists (select 1 from mail.thread_states ss where ss.user_id = ${userId}
    and ss.thread_id = ${threads.id} and ss.screen is not null)`;
}

/** Threads with no mailing-list message (`List-Id` or `List-Unsubscribe`): mail from people. */
function fromPeople(): SQL {
  return sql`not exists (select 1 from mail.messages pm where pm.thread_id = ${threads.id}
    and pm.deleted_at is null and (pm.list_id is not null or pm.unsubscribe is not null))`;
}

/** Threads with a message from a sender the user marked VIP (address over domain). */
function fromVip(owner: Ctx): SQL {
  return sql`exists (select 1 from mail.messages vm where vm.thread_id = ${threads.id}
    and vm.deleted_at is null and exists (
      select 1 from mail.sender_preferences vp where vp.organization_id = ${owner.organizationId}
      and vp.user_id = ${owner.userId} and vp.priority = 'vip'
        and ((vp.match_type = 'address'
            and vp.match_value = lower(vm.addresses->'from'->>'email'))
          or (vp.match_type = 'domain'
            and vp.match_value = split_part(lower(vm.addresses->'from'->>'email'), '@', 2)
            and not exists (select 1 from mail.sender_preferences va where va.organization_id = ${owner.organizationId}
              and va.user_id = ${owner.userId}
              and va.match_type = 'address'
              and va.match_value = lower(vm.addresses->'from'->>'email'))))))`;
}

function and2(a: SQL | undefined, b: SQL | undefined): SQL | undefined {
  if (!a) return b;
  if (!b) return a;
  return sql`(${a}) and (${b})`;
}

/**
 * Labels a saved view can name: those of `mailboxIds`, plus the app labels the caller may see
 * (their own and the organization's; another user's private labels are never in scope, so a view
 * naming one matches nothing, as `label:<id>` answers not found). Always this workspace's, so a
 * label clause by name resolves to this workspace's label ids.
 */
async function labelInfo(
  db: Executor,
  ctx: Ctx,
  mailboxIds: readonly Id<'mbx'>[],
): Promise<LabelInfo[]> {
  const visibleApp = and(
    eq(labels.organizationId, ctx.organizationId),
    eq(labels.source, 'app'),
    or(
      and(eq(labels.ownerType, 'user'), eq(labels.ownerId, ctx.userId)),
      and(eq(labels.ownerType, 'organization'), eq(labels.ownerId, ctx.organizationId)),
    ),
  );
  const rows = await db
    .select({
      id: labels.id,
      mailboxId: labels.mailboxId,
      name: labels.name,
      systemId: labels.systemId,
    })
    .from(labels)
    .where(
      organizationScope(ctx).where(
        labels,
        mailboxIds.length === 0
          ? visibleApp
          : or(inArray(labels.mailboxId, [...mailboxIds]), visibleApp),
      ),
    );
  // A delegated mailbox's mirrors of its owner's private labels stay the owner's.
  const hidden = await hiddenLabelIds(
    ctx,
    db,
    rows.map((row) => row.id),
  );
  return hidden.size === 0 ? rows : rows.filter((row) => !hidden.has(row.id));
}

interface SavedView {
  clauses: ViewClause[];
  preset: PresetKey | null;
  /** The view's mailboxes, in any workspace (null: every included one; empty: none). */
  mailboxIds: Id<'mbx'>[] | null;
}

/**
 * The clauses and preset of a saved view the caller owns (404 otherwise), read where the
 * person's views live (their home; the request's workspace without a home settings reader).
 */
async function loadView(
  db: Executor,
  ctx: Ctx,
  id: Id<'vw'>,
  home?: ScopeOrganizationId,
): Promise<SavedView> {
  const workspace = home ?? (await viewsWorkspace(db, ctx));
  const [row] = await db
    .select({ query: views.query, presetKey: views.presetKey, mailboxIds: views.mailboxIds })
    .from(views)
    .where(
      organizationScope(workspace).where(views, eq(views.id, id), eq(views.userId, ctx.userId)),
    );
  if (row) {
    const preset = (row.presetKey as PresetKey | null) ?? null;
    let clauses = preset
      ? presetQuery(preset).clauses
      : (row.query as { clauses: ViewClause[] }).clauses;
    const mailboxIds = row.mailboxIds as Id<'mbx'>[] | null;
    // A per-mailbox Inbox: its own mailbox only.
    if (preset === 'mailbox_inbox') {
      const own = mailboxIds?.[0];
      if (!own) throw new ServerError('not_found', 'View not found');
      clauses = [...clauses, { kind: 'mailbox', value: own, negated: false }];
    }
    return { clauses, preset, mailboxIds };
  }
  const preset = presetKeyOf(ctx.userId, id);
  if (!preset) throw new ServerError('not_found', 'View not found');
  return { clauses: presetQuery(preset).clauses, preset, mailboxIds: null };
}

/**
 * Resolves a view for the caller. With `mailboxId` the view is that mailbox's (404 when the
 * caller cannot read it); without, it spans the caller's mailboxes included in the unified
 * inbox. `label:<id>` works on any readable mailbox's label.
 */
export function resolveView(
  ctx: Ctx,
  db: Executor,
  view: MailView,
  mailboxId: Id<'mbx'> | undefined,
  options: ResolveOptions = {},
): Promise<ViewSource> {
  return resolveScope(ctx, db, { view, mailboxId }, options);
}

/**
 * Resolves a list scope (`view`, `mailboxId` or `mailboxIds`, inline `query`) for the caller.
 * The inline query is ANDed with the view: with `all` it lists like a saved view with those
 * clauses and with `inbox` like a split (the check-in hold applies as it does to the stored
 * ones), and with any other view it narrows that view's rows.
 */
export async function resolveScope(
  ctx: Ctx,
  db: Executor,
  scope: ListScope,
  options: ResolveOptions = {},
): Promise<ViewSource> {
  const { view, mailboxId } = scope;
  if (mailboxId && scope.mailboxIds) {
    throw new ServerError('bad_request', 'Send mailboxId or mailboxIds, not both');
  }
  const readable = await accessibleMailboxes(ctx, db, { right: 'read' });
  if (mailboxId && !readable.some((mailbox) => mailbox.id === mailboxId)) {
    throw new ServerError('not_found', 'Mailbox not found');
  }
  /** The request's explicit narrowing, to readable mailboxes of this workspace. */
  let only: Id<'mbx'>[] | undefined;
  if (mailboxId) only = [mailboxId];
  else if (scope.mailboxIds) {
    const named = new Set<string>(scope.mailboxIds);
    only = readable.filter((mailbox) => named.has(mailbox.id)).map((mailbox) => mailbox.id);
    if (only.length === 0) return { kind: 'empty' };
  }
  const mailboxIds =
    only ?? readable.filter((mailbox) => mailbox.includeInUnified).map((mailbox) => mailbox.id);
  const now = () => (options.now ? options.now() : new Date());
  // Inbox lists leave out screened threads and, with check-ins on, held ones.
  const hold = async (): Promise<SQL | undefined> => {
    const at = await userCheckpoint(db, ctx, now());
    return and2(notScreened(ctx.userId), at ? notHeld(ctx.userId, at) : undefined);
  };

  const inline = scope.query?.clauses ?? [];
  if (inline.length > 0 && (view === 'all' || view === 'inbox')) {
    // A saved view or a split sent inline: compiled like the stored ones.
    const clauses: ViewClause[] =
      view === 'inbox' ? [...inline, { kind: 'in', value: 'inbox', negated: false }] : [...inline];
    return compiledSource(ctx, db, clauses, only, readable, mailboxIds, hold);
  }
  const narrowing: Narrowing = { mailboxId, only, readable, mailboxIds, hold, now };
  const base = await viewSource(ctx, db, view, narrowing, options);
  if (inline.length === 0 || base.kind === 'empty') return base;
  // Any other view: its rows that also match the inline clauses.
  const named = only ?? readable.map((mailbox) => mailbox.id);
  const compile: CompileScope = {
    mailboxIds: named,
    organizationId: ctx.organizationId,
    labels: await labelInfo(db, ctx, named),
  };
  return {
    ...base,
    where: and2(base.where, viewPredicate(inline, compile, { inAll: false })),
    counted: isCounted(base) && viewPath(inline) === 'index',
  };
}

/**
 * An inline view query as a thread filter for search (`GET /v1/mail/search?query=`): the view's
 * predicate over `mail.threads`, with its label clauses (by name) resolved to this workspace's
 * labels of `mailboxIds`.
 */
export async function inlineThreadFilter(
  ctx: Ctx,
  db: Executor,
  clauses: readonly ViewClause[],
  mailboxIds: readonly Id<'mbx'>[],
): Promise<ThreadFilter> {
  const scope: CompileScope = {
    mailboxIds,
    organizationId: ctx.organizationId,
    labels: await labelInfo(db, ctx, mailboxIds),
  };
  return { where: viewPredicate(clauses, scope), includeHidden: includesHidden(clauses) };
}

interface Narrowing {
  mailboxId: Id<'mbx'> | undefined;
  only: Id<'mbx'>[] | undefined;
  readable: Awaited<ReturnType<typeof accessibleMailboxes>>;
  mailboxIds: Id<'mbx'>[];
  hold: () => Promise<SQL | undefined>;
  now: () => Date;
}

/**
 * A saved view's own mailboxes narrow the request's (to the readable ones of this workspace); a
 * view left with none lists nothing.
 */
function savedNarrowing(saved: SavedView, narrowing: Narrowing): Id<'mbx'>[] | undefined {
  if (saved.mailboxIds === null) return narrowing.only;
  const own = new Set<string>(saved.mailboxIds);
  return (narrowing.only ?? narrowing.readable.map((mailbox) => mailbox.id)).filter((id) =>
    own.has(id),
  );
}

async function viewSource(
  ctx: Ctx,
  db: Executor,
  view: MailView,
  narrowing: Narrowing,
  options: ResolveOptions,
): Promise<ViewSource> {
  const { mailboxId, only, readable, mailboxIds, hold, now } = narrowing;
  if (view.startsWith('label:')) {
    const labelId = view.slice('label:'.length) as Id<'lbl'>;
    const [label] = await db
      .select({
        mailboxId: labels.mailboxId,
        source: labels.source,
        ownerType: labels.ownerType,
        ownerId: labels.ownerId,
      })
      .from(labels)
      .where(organizationScope(ctx.organizationId).where(labels, eq(labels.id, labelId)));
    if (label?.source === 'app') {
      // An app label (the caller's own or the organization's) spans the readable mailboxes.
      const visible =
        (label.ownerType === 'user' && label.ownerId === ctx.userId) ||
        (label.ownerType === 'organization' && label.ownerId === ctx.organizationId);
      if (!visible) throw new ServerError('not_found', 'Label not found');
      const scope = only ?? readable.map((mailbox) => mailbox.id);
      if (scope.length === 0) return { kind: 'empty' };
      return {
        kind: 'labels',
        organizationId: ctx.organizationId,
        labelIds: [labelId],
        where: sql`${threadLabels.mailboxId} in (${idList(scope)})`,
      };
    }
    const owner = label?.mailboxId;
    if (
      !owner ||
      !readable.some((mailbox) => mailbox.id === owner) ||
      (mailboxId && owner !== mailboxId)
    ) {
      throw new ServerError('not_found', 'Label not found');
    }
    // Several mailboxes named: another mailbox's label lists nothing.
    if (only && !only.includes(owner)) return { kind: 'empty' };
    return { kind: 'labels', organizationId: ctx.organizationId, labelIds: [labelId] };
  }

  if (view.startsWith('filter:')) {
    // The filter bar: the base view's clauses and the filters, as an ordinary view query.
    const spec = parseFilterView(view);
    if (!spec) throw new ServerError('bad_request', 'Invalid filter view');
    // A label base the caller can't read compiles to no label in scope, so to no threads.
    return compiledSource(ctx, db, filterViewClauses(spec), only, readable, mailboxIds, hold);
  }

  if (view.startsWith('view:') || view.startsWith('split:')) {
    const split = view.startsWith('split:');
    const id = view.slice(view.indexOf(':') + 1) as Id<'vw'>;
    const saved = await loadView(db, ctx, id);
    const narrowed = savedNarrowing(saved, narrowing);
    if (narrowed?.length === 0) return { kind: 'empty' };
    if (!split && saved.preset && saved.preset !== 'mailbox_inbox') {
      return presetSource(ctx, db, saved.preset, narrowed ?? mailboxIds, narrowed, options);
    }
    let clauses = saved.clauses;
    if (split) clauses = [...clauses, { kind: 'in', value: 'inbox', negated: false }];
    return compiledSource(ctx, db, clauses, narrowed, readable, narrowed ?? mailboxIds, hold);
  }

  if (mailboxIds.length === 0) return { kind: 'empty' };

  if (view === 'other') return otherSource(ctx, db, mailboxIds, hold);
  if (view === 'held') {
    const at = await userCheckpoint(db, ctx, now());
    if (!at) return { kind: 'empty' };
    const home = await readUserSetting(db, ctx, 'home');
    const scope: CompileScope = {
      mailboxIds,
      organizationId: ctx.organizationId,
      labels: await labelInfo(db, ctx, mailboxIds),
    };
    const preview =
      home.preview === 'people' ? fromPeople() : home.preview === 'vip' ? fromVip(ctx) : undefined;
    return {
      kind: 'states',
      organizationId: ctx.organizationId,
      userId: ctx.userId,
      state: sql`${threadStates.heldSince} > ${at.toISOString()}::timestamptz`,
      mailboxIds,
      where: and2(
        and2(viewPredicate([{ kind: 'in', value: 'inbox', negated: false }], scope), preview),
        notScreened(ctx.userId),
      ),
    };
  }
  if (view === 'people') {
    // Home's "Needs you" without AI or check-ins: unread Inbox mail from people, held and
    // screened threads left out as in the Inbox.
    // The Inbox hold slot (an Inbox view applies it) carries the from-people predicate too.
    return compiledSource(
      ctx,
      db,
      [
        { kind: 'in', value: 'inbox', negated: false },
        { kind: 'is', value: 'unread', negated: false },
      ],
      only,
      readable,
      mailboxIds,
      async () => and2(await hold(), fromPeople()),
    );
  }
  if (view === 'all' || view === 'starred' || view === 'unread') {
    return { kind: 'threads', filter: view, mailboxIds, organizationId: ctx.organizationId };
  }
  const systemId = VIEW_SYSTEM_LABEL[view];
  if (!systemId) throw new ServerError('bad_request', `Unknown view "${view}"`);
  const where = view === 'inbox' ? await hold() : undefined;
  if (only?.length === 1) {
    const rows = await db
      .select({ id: labels.id })
      .from(labels)
      .where(
        organizationScope(ctx).where(
          labels,
          and(eq(labels.mailboxId, only[0]!), eq(labels.systemId, systemId)),
        ),
      );
    if (rows.length === 0) return { kind: 'empty' };
    return {
      kind: 'labels',
      organizationId: ctx.organizationId,
      labelIds: rows.map((row) => row.id),
      ...(where ? { where } : {}),
    };
  }
  return {
    kind: 'labels',
    organizationId: ctx.organizationId,
    unified: { organizationId: ctx.organizationId, systemId, mailboxIds },
    ...(where ? { where } : {}),
  };
}

/** Built-in views reached through their saved-view id. */
async function presetSource(
  ctx: Ctx,
  db: Executor,
  preset: PresetKey,
  mailboxIds: Id<'mbx'>[],
  only: Id<'mbx'>[] | undefined,
  options: ResolveOptions,
): Promise<ViewSource> {
  if (mailboxIds.length === 0) return { kind: 'empty' };
  switch (preset) {
    case 'done':
      return {
        kind: 'threads',
        filter: 'all',
        mailboxIds,
        organizationId: ctx.organizationId,
        where: sql`exists (select 1 from mail.thread_states ds where ds.user_id = ${ctx.userId}
          and ds.thread_id = ${threads.id} and ds.done_at is not null)`,
      };
    case 'snoozed':
      return {
        kind: 'states',
        organizationId: ctx.organizationId,
        userId: ctx.userId,
        state: sql`${threadStates.snoozedUntil} is not null`,
        mailboxIds,
      };
    case 'screener':
      return {
        kind: 'states',
        organizationId: ctx.organizationId,
        userId: ctx.userId,
        state: sql`${threadStates.screen} = 'pending'`,
        mailboxIds,
      };
    default: {
      const builtIn: Partial<Record<PresetKey, MailView>> = {
        inbox: 'inbox',
        starred: 'starred',
        sent: 'sent',
        drafts: 'drafts',
        spam: 'spam',
        trash: 'trash',
        all: 'all',
      };
      const view = builtIn[preset];
      if (!view) return { kind: 'empty' };
      return resolveScope(ctx, db, { view, ...(only ? { mailboxIds: only } : {}) }, options);
    }
  }
}

async function compiledSource(
  ctx: Ctx,
  db: Executor,
  clauses: readonly ViewClause[],
  only: readonly Id<'mbx'>[] | undefined,
  readable: readonly { id: Id<'mbx'> }[],
  unified: Id<'mbx'>[],
  hold: () => Promise<SQL | undefined>,
): Promise<ViewSource> {
  // A view naming mailboxes spans those (when readable), whether or not they are unified.
  const named = clauses
    .filter((clause) => clause.kind === 'mailbox' && !clause.negated)
    .map((clause) => clause.value as Id<'mbx'>);
  let mailboxIds = named.length
    ? readable.map((mailbox) => mailbox.id).filter((id) => named.includes(id))
    : unified;
  if (only) mailboxIds = mailboxIds.filter((id) => only.includes(id));
  if (mailboxIds.length === 0) return { kind: 'empty' };
  const scope: CompileScope = {
    mailboxIds,
    organizationId: ctx.organizationId,
    labels: await labelInfo(db, ctx, mailboxIds),
  };
  let where: SQL | undefined = viewPredicate(clauses, scope);
  if (isInboxView(clauses)) where = and2(where, await hold());
  const counted = viewPath(clauses) === 'index';
  const driver = chooseDriver(clauses, scope);
  if (driver.kind === 'labels' && !driver.system) {
    // App labels span mailboxes: their memberships are kept to the view's mailboxes.
    const app = new Set(scope.labels.filter((label) => !label.mailboxId).map((label) => label.id));
    if (driver.labelIds.some((id) => app.has(id))) {
      where = and2(where, sql`${threads.mailboxId} in (${idList(mailboxIds)})`);
    }
  }
  return driven(ctx, driver, mailboxIds, { where, counted });
}

/**
 * Inbox minus every split: index-backed (and counted) only when every split is. The splits are
 * the person's (`layout`, a home setting) and so are their views: they are read where the
 * person's views live, and their label clauses (by name) resolve to this workspace's labels.
 * Split legs are listed as `view=split:<id>` in every workspace (the stored view, read from the
 * home), so a split and Other use the same definition; an inline split query could drift from
 * the stored one.
 */
async function otherSource(
  ctx: Ctx,
  db: Executor,
  mailboxIds: Id<'mbx'>[],
  hold: () => Promise<SQL | undefined>,
): Promise<ViewSource> {
  const layout = await readUserSetting(db, ctx, 'layout');
  const workspace = layout.splits.length > 0 ? await viewsWorkspace(db, ctx) : ctx.organizationId;
  const scope: CompileScope = {
    mailboxIds,
    organizationId: ctx.organizationId,
    labels: await labelInfo(db, ctx, mailboxIds),
  };
  const inbox: ViewClause = { kind: 'in', value: 'inbox', negated: false };
  let where: SQL | undefined = viewPredicate([inbox], scope);
  let counted = true;
  for (const id of layout.splits) {
    let split;
    try {
      split = await loadView(db, ctx, id, workspace);
    } catch {
      continue; // A deleted view no longer splits the Inbox.
    }
    // A split over no mailbox (its last one was unlinked) takes nothing from Other.
    if (split.mailboxIds?.length === 0) continue;
    const clauses = [...split.clauses, inbox];
    if (viewPath(clauses) === 'search') counted = false;
    let predicate = viewPredicate(clauses, scope);
    // A split over some mailboxes takes threads only from those.
    if (split.mailboxIds) {
      predicate = sql`${predicate} and ${threads.mailboxId} in (${idList(split.mailboxIds)})`;
    }
    where = sql`${where} and not (${predicate})`;
  }
  where = and2(where, await hold());
  return driven(ctx, { kind: 'labels', labelIds: [], system: 'inbox' }, mailboxIds, {
    where,
    counted,
  });
}

function driven(
  ctx: Ctx,
  driver: ReturnType<typeof chooseDriver>,
  mailboxIds: Id<'mbx'>[],
  filtered: Filtered,
): ViewSource {
  if (driver.kind === 'threads') {
    return {
      kind: 'threads',
      filter: driver.filter,
      mailboxIds,
      organizationId: ctx.organizationId,
      ...filtered,
    };
  }
  if (driver.system) {
    return {
      kind: 'labels',
      organizationId: ctx.organizationId,
      unified: { organizationId: ctx.organizationId, systemId: driver.system, mailboxIds },
      ...filtered,
    };
  }
  if (driver.labelIds.length === 0) return { kind: 'empty' };
  return {
    kind: 'labels',
    organizationId: ctx.organizationId,
    labelIds: driver.labelIds,
    ...filtered,
  };
}

/** Whether counts, positions and anchors are offered (index-backed views). */
export function isCounted(source: ViewSource): boolean {
  return source.kind === 'empty' || source.counted !== false;
}

function idList(ids: readonly string[]): SQL {
  return sql.join(
    ids.map((id) => sql`${id}`),
    sql`, `,
  );
}

function labelWhere(source: Extract<ViewSource, { kind: 'labels' }>): SQL {
  if (source.labelIds) {
    return source.labelIds.length === 1
      ? sql`${threadLabels.labelId} = ${source.labelIds[0]}`
      : sql`${threadLabels.labelId} in (${idList(source.labelIds)})`;
  }
  const unified = source.unified!;
  return sql`${threadLabels.organizationId} = ${unified.organizationId}
    and ${threadLabels.systemId} = ${unified.systemId}
    and ${threadLabels.mailboxId} in (${idList(unified.mailboxIds)})`;
}

function mailboxScope(mailboxIds: readonly string[], organizationId?: string): SQL {
  if (mailboxIds.length === 1) return sql`${threads.mailboxId} = ${mailboxIds[0]}`;
  const ids = sql`${threads.mailboxId} in (${idList(mailboxIds)})`;
  return organizationId ? sql`${threads.organizationId} = ${organizationId} and ${ids}` : ids;
}

function threadWhere(source: Extract<ViewSource, { kind: 'threads' }>): SQL {
  const scope = mailboxScope(source.mailboxIds, source.organizationId);
  const filter =
    source.filter === 'starred'
      ? sql` and ${threads.starred}`
      : source.filter === 'unread'
        ? sql` and ${threads.unreadCount} > 0`
        : source.filter === 'attachments'
          ? sql` and ${threads.hasAttachments}`
          : sql``;
  const extra = source.where ? sql` and (${source.where})` : sql``;
  return sql`${scope} and ${threads.inAll}${filter}${extra}`;
}

function stateWhere(source: Extract<ViewSource, { kind: 'states' }>): SQL {
  const extra = source.where ? sql` and (${source.where})` : sql``;
  return sql`${threadStates.userId} = ${source.userId} and (${source.state})
    and ${mailboxScope(source.mailboxIds)}${extra}`;
}

/** The sort-key columns a source orders by. */
function sortColumns(source: Exclude<ViewSource, { kind: 'empty' }>) {
  return source.kind === 'labels'
    ? { at: threadLabels.sortAt, id: threadLabels.threadId }
    : { at: threads.sortAt, id: threads.id };
}

function keyBefore(at: unknown, id: unknown, key: SortKey): SQL {
  return sql`(${at}, ${id}) < (${new Date(key.at).toISOString()}::timestamptz, ${key.id})`;
}

/**
 * Rows of a source restricted by `condition`, through `pick`. Label sources join threads only
 * when a filter needs them; state sources join their threads.
 */
function selectFrom<T extends Record<string, unknown>>(
  db: Executor,
  source: Exclude<ViewSource, { kind: 'empty' }>,
  columns: T,
  condition: SQL | undefined,
  joinThreads = false,
) {
  if (source.kind === 'labels') {
    const where = and(
      labelWhere(source),
      source.where ? sql`(${source.where})` : undefined,
      condition,
    );
    if (joinThreads || source.where) {
      return db
        .select(columns as never)
        .from(threadLabels)
        .innerJoin(
          threads,
          organizationScope(source.organizationId).where(
            threads,
            eq(threads.id, threadLabels.threadId),
          ),
        )
        .where(organizationScope(source.organizationId).where(threadLabels, where));
    }
    return db
      .select(columns as never)
      .from(threadLabels)
      .where(organizationScope(source.organizationId).where(threadLabels, where));
  }
  if (source.kind === 'threads') {
    return db
      .select(columns as never)
      .from(threads)
      .where(
        organizationScope(source.organizationId).where(threads, threadWhere(source), condition),
      );
  }
  return db
    .select(columns as never)
    .from(threadStates)
    .innerJoin(
      threads,
      organizationScope(source.organizationId).where(
        threads,
        eq(threads.id, threadStates.threadId),
      ),
    )
    .where(
      organizationScope(source.organizationId).where(threadStates, stateWhere(source), condition),
    );
}

/** Threads of a view after `after` (exclusive), newest first. */
export async function readWindow(
  db: Executor,
  source: ViewSource,
  after: SortKey | undefined,
  limit: number,
  extra?: SQL,
): Promise<ThreadRow[]> {
  if (source.kind === 'empty') return [];
  const order = sortColumns(source);
  if (source.kind === 'labels') {
    const rows = await db
      .select()
      .from(threadLabels)
      .innerJoin(
        threads,
        organizationScope(source.organizationId).where(
          threads,
          eq(threads.id, threadLabels.threadId),
        ),
      )
      .where(
        organizationScope(source.organizationId).where(
          threadLabels,
          labelWhere(source),
          source.where ? sql`(${source.where})` : undefined,
          after ? keyBefore(order.at, order.id, after) : undefined,
          extra,
        ),
      )
      .orderBy(desc(order.at), desc(order.id))
      .limit(limit);
    return rows.map((row) => row.threads);
  }
  if (source.kind === 'threads') {
    return db
      .select()
      .from(threads)
      .where(
        organizationScope(source.organizationId).where(
          threads,
          threadWhere(source),
          after ? keyBefore(order.at, order.id, after) : undefined,
          extra,
        ),
      )
      .orderBy(desc(order.at), desc(order.id))
      .limit(limit);
  }
  const rows = await db
    .select()
    .from(threadStates)
    .innerJoin(
      threads,
      organizationScope(source.organizationId).where(
        threads,
        eq(threads.id, threadStates.threadId),
      ),
    )
    .where(
      organizationScope(source.organizationId).where(
        threadStates,
        stateWhere(source),
        after ? keyBefore(order.at, order.id, after) : undefined,
        extra,
      ),
    )
    .orderBy(desc(order.at), desc(order.id))
    .limit(limit);
  return rows.map((row) => row.threads);
}

/** Rows tied with `key` on `sort_at` that sort after it (tie completion). */
export async function readTies(
  db: Executor,
  source: ViewSource,
  key: SortKey,
  limit: number,
): Promise<ThreadRow[]> {
  if (source.kind === 'empty') return [];
  const at = new Date(key.at).toISOString();
  return readWindow(db, source, key, limit, sql`${sortColumns(source).at} = ${at}::timestamptz`);
}

function requireCounted(source: ViewSource): void {
  if (!isCounted(source)) {
    throw new ServerError('bad_request', 'This view is not counted (it searches mail)');
  }
}

/** Total and unread thread counts of a view (index-backed views only). */
export async function countView(
  db: Executor,
  source: ViewSource,
): Promise<{ total: number; unread: number }> {
  requireCounted(source);
  if (source.kind === 'empty') return { total: 0, unread: 0 };
  const unread =
    source.kind === 'labels' ? sql`${threadLabels.unread}` : sql`${threads.unreadCount} > 0`;
  const [row] = (await selectFrom(
    db,
    source,
    {
      total: count(),
      unread: sql<number>`count(*) filter (where ${unread})`.mapWith(Number),
    },
    undefined,
  )) as { total: number; unread: number }[];
  return { total: Number(row?.total ?? 0), unread: row?.unread ?? 0 };
}

/**
 * The sort key of the row at 0-based `index`, or null past the end. The client turns it into
 * an `after` cursor, so windows stay sort-key ranges; only this lookup skips rows (over the
 * view's index, like `positionInView` counts them).
 */
export async function keyAtIndex(
  db: Executor,
  source: ViewSource,
  index: number,
): Promise<SortKey | null> {
  requireCounted(source);
  if (source.kind === 'empty') return null;
  const order = sortColumns(source);
  const [row] = (await selectFrom(db, source, { at: order.at, id: order.id }, undefined)
    .orderBy(desc(order.at), desc(order.id))
    .offset(index)
    .limit(1)) as { at: Date; id: string }[];
  return row ? { at: row.at.getTime(), id: row.id } : null;
}

/** 0-based index of a thread in a view, or null when the view does not contain it. */
export async function positionInView(
  db: Executor,
  source: ViewSource,
  threadId: Id<'thr'>,
): Promise<number | null> {
  requireCounted(source);
  if (source.kind === 'empty') return null;
  const order = sortColumns(source);
  const [own] = (await selectFrom(db, source, { at: order.at }, eq(order.id, threadId)).limit(
    1,
  )) as { at: Date }[];
  if (!own) return null;
  const [row] = (await selectFrom(
    db,
    source,
    { before: count() },
    sql`(${order.at}, ${order.id}) > (${own.at.toISOString()}::timestamptz, ${threadId})`,
  )) as { before: number }[];
  return Number(row?.before ?? 0);
}

/**
 * How many rows of a view sort before `key` (exclusive): the rows a list serves before the page
 * `after=<key>` starts, so `rank(key)` plus the rows after the key (plus the key's own row, when
 * the view holds it) is the view's count. A list merged from several workspaces sums the ranks
 * of its legs to find a row's position.
 */
export async function rankInView(db: Executor, source: ViewSource, key: SortKey): Promise<number> {
  requireCounted(source);
  if (source.kind === 'empty') return 0;
  const order = sortColumns(source);
  const [row] = (await selectFrom(
    db,
    source,
    { before: count() },
    sql`(${order.at}, ${order.id}) > (${new Date(key.at).toISOString()}::timestamptz, ${key.id})`,
  )) as { before: number }[];
  return Number(row?.before ?? 0);
}
