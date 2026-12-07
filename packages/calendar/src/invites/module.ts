// SPDX-License-Identifier: AGPL-3.0-only

// Invitations as their own server module (`calendar-invites`, after `calendar`): the
// `calendar_invite` feed entity, `GET /v1/calendar/invites/:id`, `calendar.invite.respond` and
// `calendar.invite.add`, the `calendar.invites` job's work (its kind is listed by the calendar
// module) and the `inbound` ingest handler that queues it.
//
// Composition (the host that boots the server, the desktop utility), next to the calendar
// module and on the same mail engine:
//
//   const invites = createCalendarInvitesModule({ sync });
//   modules: [..., mail, calendar.module, invites.module]
import { organizationScope } from '@cophrase/db';
import { CALENDAR_ENTITIES, CalendarInvite } from '@cophrase/contracts';
import type { Database } from '@cophrase/db';
import { isId, type Id } from '@cophrase/ids';
import {
  CALENDAR_JOBS,
  registerCalendarJob,
  registerIngestHandler,
  type IngestEvent,
  type MailSync,
} from '@cophrase/mail';
import {
  ServerError,
  defineEntity,
  defineModule,
  type ServerModule,
  type SnapshotPage,
} from '@cophrase/server';
import { asc, eq, gt } from 'drizzle-orm';
import { invites } from '../schema.ts';
import type { CalendarAdapterSettings } from '../sync/adapter.ts';
import { inviteCapabilities, inviteCommands } from './commands.ts';
import { inviteDetail } from './detail.ts';
import { mailImipSender, type ImipReplySender } from './imip.ts';
import {
  createInvitesJob,
  invitesIngestHandler,
  type InvitesJob,
  type InvitesJobOptions,
} from './job.ts';
import { toCalendarInvite } from './store.ts';

export const CALENDAR_INVITES_MODULE_ID = 'calendar-invites';

const EMPTY: SnapshotPage = { rows: [], hasMore: false };

export const calendarInviteEntity = defineEntity({
  name: CALENDAR_ENTITIES.calendarInvite,
  schema: CalendarInvite,
  async read(ctx, scope, cursor, limit, tx) {
    if (scope.type !== 'mailbox') return EMPTY;
    const rows = await tx
      .select()
      .from(invites)
      .where(
        organizationScope(ctx.organizationId).where(
          invites,
          eq(invites.mailboxId, scope.id as Id<'mbx'>),
          cursor ? gt(invites.id, cursor as Id<'civ'>) : undefined,
        ),
      )
      .orderBy(asc(invites.id))
      .limit(limit + 1);
    const hasMore = rows.length > limit;
    const kept = hasMore ? rows.slice(0, limit) : rows;
    return {
      rows: kept.map((row) => ({
        entityId: row.id,
        revision: row.revision,
        data: toCalendarInvite(row),
      })),
      ...(hasMore ? { cursor: kept.at(-1)!.id } : {}),
      hasMore,
    };
  },
});

export interface CalendarInvitesOptions {
  /** Mail's sync (engine: mail and calendar adapters). Without it nothing is read or imported. */
  sync?: MailSync;
  adapters?: CalendarAdapterSettings;
  /**
   * Queues an iMIP REPLY in the send pipeline: RSVP without a linked event (Decision 5).
   * Default: mail's `queueCalendarReply`; `false` turns iMIP answers off.
   */
  sendImipReply?: ImipReplySender | false;
  /** Where a failed ingest handler is reported (the scheduler retries through `orphaned`). */
  onIngestError?: (error: unknown, event: IngestEvent) => void;
  now?: () => number;
  /** DNS TXT lookups for our own DKIM check of IMAP invitations (tests inject keys). */
  resolveTxt?: InvitesJobOptions['resolveTxt'];
}

export interface CalendarInvitesComposition {
  module: ServerModule;
  /** The `calendar.invites` work (exposed for tests and hosts that drive jobs directly). */
  job: InvitesJob | null;
}

export function createCalendarInvitesModule(
  options: CalendarInvitesOptions = {},
): CalendarInvitesComposition {
  const engine = options.sync?.engine;
  const job = engine
    ? createInvitesJob({
        engine,
        ...(options.adapters ? { adapters: options.adapters } : {}),
        ...(options.now ? { now: options.now } : {}),
        ...(options.resolveTxt ? { resolveTxt: options.resolveTxt } : {}),
      })
    : null;
  let database: Database | undefined;
  const deps = {
    db: () => {
      if (!database) throw new Error('The invites module is not attached to a database');
      return database;
    },
    ...(engine ? { engine } : {}),
    ...(options.adapters ? { adapters: options.adapters } : {}),
    ...(options.sendImipReply !== false
      ? { sendImipReply: options.sendImipReply ?? mailImipSender(options.now) }
      : {}),
    ...(options.now ? { now: options.now } : {}),
  };
  const module = defineModule({
    id: CALENDAR_INVITES_MODULE_ID,
    requires: { modules: ['calendar'] },
    entities: [calendarInviteEntity],
    commands: inviteCommands(deps),
    routes(api) {
      const { fastify, db } = api;
      database = db;
      const unregister = [
        registerIngestHandler('inbound', invitesIngestHandler, {
          onError: (error, event) => options.onIngestError?.(error, event),
        }),
        ...(job
          ? [
              registerCalendarJob(CALENDAR_JOBS.invites, {
                handle: job.handle,
                orphaned: job.orphaned,
              }),
            ]
          : []),
      ];
      fastify.addHook('onClose', () => {
        for (const fn of unregister) fn();
        return Promise.resolve();
      });

      fastify.get(
        '/v1/calendar/invites/:id',
        { config: { apiScope: 'read', summary: 'An invitation in a message' } },
        async (request) => {
          const ctx = api.context(request);
          const { id } = request.params as { id?: string };
          if (!isId(id, 'civ')) throw new ServerError('not_found', 'Invitation not found');
          return inviteDetail(db, ctx, id, inviteCapabilities(deps));
        },
      );
    },
  });
  return { module, job };
}
