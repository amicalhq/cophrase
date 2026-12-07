// SPDX-License-Identifier: AGPL-3.0-only

// `mail.view.create`, `.update` and `.delete` (scope `user`). Built-in views can be renamed,
// recoloured, hidden and moved but keep their query and mailboxes and cannot be deleted. Sidebar
// order is `position` (or `user_settings.layout.sidebar`, which the client writes for a drag
// reorder).
//
// Views live in the person's home workspace (`viewsWorkspace`): the commands read and write
// there whatever workspace the request names, and record their changes in the home's feed.
// Without a registered home settings reader that is the request's workspace, as before.
// `mailboxIds` may name mailboxes of any of the person's workspaces; ids they can't read are
// dropped. From another workspace's request only a person writes the home's views (a token or
// MCP grant there gets `forbidden` / `home_setting`), and never into a suspended home. A write
// from another workspace's request signals the home's clients after the commit. Each command
// takes the account lock (serialized with a handover).
import {
  latestSeq,
  organizationScope,
  idInUse,
  type ScopeOrganizationId,
  lockAccount,
} from '@cophrase/db';
import {
  CreateViewPayload,
  DeleteViewPayload,
  MAIL_COMMANDS,
  UpdateViewPayload,
  type View,
} from '@cophrase/contracts';
import { idVersion, type Id } from '@cophrase/ids';
import {
  ServerError,
  assertWorkspaceUsable,
  defineCommand,
  isPersonCaller,
  type CommandContext,
} from '@cophrase/server';
import { eq, sql } from 'drizzle-orm';
import { ChangeBuffer } from '../change-buffer.ts';
import { ENTITY, toView } from '../mappers.ts';
import { views } from '../schema.ts';
import { viewsWorkspace } from '../settings.ts';
import { readableMailboxIds, VIEWS_HOME_ACTOR } from './home.ts';
import { presetKeyOf, presetViews } from './presets.ts';

type Tx = Parameters<Parameters<typeof defineCommand>[0]['handle']>[2];

/** A workspace's change-log head after the command wrote there (signalled after the commit). */
type Written = { organizationId: Id<'org'>; seq: string };

/** Where the caller's views are, and how their changes are recorded there. */
interface Home {
  organizationId: ScopeOrganizationId;
  record(view: View, op?: 'upsert' | 'delete'): void;
  /** Appends the changes recorded outside the request's workspace; answers what to signal. */
  flush(): Promise<Written[]>;
}

/** Clients of a workspace a command wrote outside the request's workspace. */
export type ViewsNotify = (organizationId: Id<'org'>, seq: string) => void;

async function viewsHome(ctx: CommandContext, tx: Tx): Promise<Home> {
  await lockAccount(tx, ctx.userId);
  const organizationId = await viewsWorkspace(tx, ctx);
  const own = organizationId === ctx.organizationId;
  if (!own) {
    // Writing the home from another workspace's request: only a person may (a token or MCP
    // grant acts in its own workspace only), and only while the home is usable.
    if (!isPersonCaller(ctx)) {
      throw new ServerError('forbidden', 'Views are kept in your home workspace', {
        reason: 'home_setting',
      });
    }
    await assertWorkspaceUsable(tx, organizationId);
  }
  const buffer = own ? null : new ChangeBuffer(organizationId, VIEWS_HOME_ACTOR);
  return {
    organizationId,
    record(view, op = 'upsert') {
      const change = {
        scopeType: 'user' as const,
        scopeId: ctx.userId,
        entity: ENTITY.view,
        entityId: view.id,
        op,
        revision: view.revision,
        ...(op === 'upsert' ? { data: view } : {}),
      };
      if (buffer) buffer.push(change);
      else ctx.recordChange(change);
    },
    async flush() {
      if (!buffer) return [];
      await buffer.flush(tx);
      return [{ organizationId, seq: await latestSeq(tx, organizationId) }];
    },
  };
}

/** Remembers, per command result, the workspaces to signal after the commit. */
class Signals {
  private readonly pending = new WeakMap<object, Written[]>();

  private readonly notify: () => ViewsNotify | undefined;

  constructor(notify: () => ViewsNotify | undefined) {
    this.notify = notify;
  }

  keep<T extends object>(result: T, written: Written[]): T {
    if (written.length > 0) this.pending.set(result, written);
    return result;
  }

  send(result: unknown): void {
    const written = result && typeof result === 'object' ? this.pending.get(result) : undefined;
    for (const entry of written ?? []) this.notify()?.(entry.organizationId, entry.seq);
  }
}

/** Mailbox ids as stored: each once, in the order given, only ones the caller can read. */
async function storedMailboxIds(
  tx: Tx,
  ctx: CommandContext,
  ids: readonly Id<'mbx'>[],
): Promise<Id<'mbx'>[]> {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return [];
  const readable = await readableMailboxIds(tx, ctx.userId, unique);
  return unique.filter((id) => readable.has(id));
}

async function lockView(tx: Tx, ctx: CommandContext, home: Home, id: Id<'vw'>) {
  const [row] = await tx
    .select()
    .from(views)
    .where(
      organizationScope(home.organizationId).where(
        views,
        eq(views.id, id),
        eq(views.userId, ctx.userId),
      ),
    )
    .for('update');
  return row;
}

/** The view commands; `notify` signals a workspace written outside the request's. */
export function createViewCommands(notify: () => ViewsNotify | undefined) {
  const signals = new Signals(notify);
  const createView = defineCommand({
    type: MAIL_COMMANDS.createView,
    apiScope: 'settings',
    payload: CreateViewPayload,
    async handle(ctx, payload, tx) {
      // Client ids are UUIDv7 (`newId`); derived preset ids are UUIDv8, so no client can take
      // another user's preset id.
      if (idVersion(payload.id) !== 7) {
        throw new ServerError('bad_request', 'View ids must be generated with newId');
      }
      const existing = await idInUse(tx, views, payload.id);
      // The same answer whoever owns the id, so it reveals nothing about other users' views.
      if (existing) throw new ServerError('conflict', 'View id unavailable');
      const home = await viewsHome(ctx, tx);
      let position = payload.position;
      if (position === undefined) {
        const [last] = await tx
          .select({ max: sql<number | null>`max(${views.position})` })
          .from(views)
          .where(organizationScope(home.organizationId).where(views, eq(views.userId, ctx.userId)));
        position = Math.max(presetViews(ctx.userId).length, Number(last?.max ?? -1) + 1);
      }
      const [row] = await tx
        .insert(views)
        .values(
          organizationScope(home.organizationId).values({
            id: payload.id,
            userId: ctx.userId,
            name: payload.name,
            icon: payload.icon ?? null,
            color: payload.color?.toLowerCase() ?? null,
            query: payload.query,
            // Left out or null: every included mailbox.
            mailboxIds:
              payload.mailboxIds == null
                ? null
                : await storedMailboxIds(tx, ctx, payload.mailboxIds),
            groupBy: payload.groupBy ?? 'none',
            presetKey: null,
            position,
            revision: 1,
          }),
        )
        .returning();
      const view = toView(row!);
      home.record(view);
      return signals.keep(view, await home.flush());
    },
    afterCommit: (_ctx, _payload, result) => signals.send(result),
  });

  const updateView = defineCommand({
    type: MAIL_COMMANDS.updateView,
    apiScope: 'settings',
    payload: UpdateViewPayload,
    async handle(ctx, payload, tx) {
      const home = await viewsHome(ctx, tx);
      let row = await lockView(tx, ctx, home, payload.id);
      const preset = row?.presetKey ?? presetKeyOf(ctx.userId, payload.id);
      if (!row) {
        const virtual = preset && presetViews(ctx.userId).find((view) => view.id === payload.id);
        if (!virtual) throw new ServerError('not_found', 'View not found', { id: payload.id });
        // First change to a built-in view: store it (the unique preset index guards races).
        [row] = await tx
          .insert(views)
          .values(
            organizationScope(home.organizationId).values({
              id: virtual.id,
              userId: ctx.userId,
              name: virtual.name,
              icon: virtual.icon,
              color: virtual.color,
              query: virtual.query,
              groupBy: virtual.groupBy,
              presetKey: virtual.presetKey,
              hidden: virtual.hidden,
              position: virtual.position,
              revision: 0,
            }),
          )
          .returning();
      }
      if (preset && (payload.query !== undefined || payload.mailboxIds !== undefined)) {
        throw new ServerError(
          'bad_request',
          'A built-in view’s query and mailboxes cannot change',
          {
            id: payload.id,
          },
        );
      }
      const current = row!;
      const next = {
        name: payload.name ?? current.name,
        icon: payload.icon !== undefined ? payload.icon : current.icon,
        color: payload.color !== undefined ? (payload.color?.toLowerCase() ?? null) : current.color,
        query: payload.query ?? current.query,
        // Left out: unchanged; null: every included mailbox; empty: none.
        mailboxIds:
          payload.mailboxIds === undefined
            ? current.mailboxIds
            : payload.mailboxIds === null
              ? null
              : await storedMailboxIds(tx, ctx, payload.mailboxIds),
        groupBy: payload.groupBy ?? current.groupBy,
        hidden: payload.hidden ?? current.hidden,
        position: payload.position ?? current.position,
      };
      const unchanged =
        current.revision > 0 &&
        next.name === current.name &&
        next.icon === current.icon &&
        next.color === current.color &&
        JSON.stringify(next.query) === JSON.stringify(current.query) &&
        JSON.stringify(next.mailboxIds) === JSON.stringify(current.mailboxIds) &&
        next.groupBy === current.groupBy &&
        next.hidden === current.hidden &&
        next.position === current.position;
      if (unchanged) return signals.keep(toView(current), await home.flush());
      const [updated] = await tx
        .update(views)
        .set({ ...next, revision: current.revision + 1, updatedAt: sql`now()` })
        .where(organizationScope(home.organizationId).where(views, eq(views.id, current.id)))
        .returning();
      const view = toView(updated!);
      home.record(view);
      return signals.keep(view, await home.flush());
    },
    afterCommit: (_ctx, _payload, result) => signals.send(result),
  });

  const deleteView = defineCommand({
    type: MAIL_COMMANDS.deleteView,
    apiScope: 'settings',
    payload: DeleteViewPayload,
    async handle(ctx, payload, tx) {
      const home = await viewsHome(ctx, tx);
      const row = await lockView(tx, ctx, home, payload.id);
      if (row?.presetKey || presetKeyOf(ctx.userId, payload.id)) {
        throw new ServerError('bad_request', 'Built-in views can be hidden, not deleted', {
          id: payload.id,
        });
      }
      if (!row) throw new ServerError('not_found', 'View not found', { id: payload.id });
      await tx
        .delete(views)
        .where(organizationScope(home.organizationId).where(views, eq(views.id, row.id)));
      const view = toView({ ...row, revision: row.revision + 1 });
      home.record(view, 'delete');
      return signals.keep({ id: row.id }, await home.flush());
    },
    afterCommit: (_ctx, _payload, result) => signals.send(result),
  });
  return [createView, updateView, deleteView] as const;
}

/** The view commands without signalling (tests that compose them alone). */
export const viewCommands = createViewCommands(() => undefined);
export const [createView, updateView, deleteView] = viewCommands;
