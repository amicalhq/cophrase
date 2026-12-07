// SPDX-License-Identifier: AGPL-3.0-only

// The `calendar` server module: schema and migrations, the `calendar` and `calendar_event` feed
// entities, the calendar job kinds (`calendarJobDefinitions()`; this module supplies
// `calendar.sync`), the instance, event, context and availability reads, mail's purge hook for
// mailbox removal, and the services hook composition passes to linking.
//
// Composition (the host that boots the server, the desktop utility):
//
//   const calendar = createCalendarModule({ sync, ... });
//   const mail = createMailModule({ sync, linking: { ...linking, onServicesChanged: calendar.servicesHook, caldav: calendar.caldav } });
//   modules: [..., mail, calendar.module]
import { manageCalendarCommands } from './manage/commands.ts';
import { organizationScope, trustedScope } from '@cophrase/db';
import { calendarArchiveLifecycle } from './lifecycle/index.ts';
import {
  CalendarAvailabilityQuery,
  CalendarContextQuery,
  CalendarInstancesQuery,
  type CalendarAvailability,
  type CalendarEventDetail,
  type CalendarInstance,
} from '@cophrase/contracts';
import type { Database, ScopeOrganizationId } from '@cophrase/db';
import { isId, type Id } from '@cophrase/ids';
import {
  calendarAccessRevoker,
  calendarJobDefinitions,
  CALENDAR_JOBS,
  isolateServicesHook,
  registerCalendarJob,
  registerMailboxPurgeHook,
  withPriority,
  type MailboxRow,
  type MailSync,
  type LinkingOptions,
  type ServicesChange,
  type ServicesHook,
} from '@cophrase/mail';
import { caldavLinking } from './caldav/index.ts';
import { ServerError, badRequestFromZod, defineModule, type ServerModule } from '@cophrase/server';
import { fileURLToPath } from 'node:url';
import type { z } from 'zod';
import { availability } from './availability/index.ts';
import { threadCalendarContext } from './context/index.ts';
import { calendarEntities } from './entities.ts';
import { calendarLifecycle } from './lifecycle.ts';
import { CALENDAR_MODULE_ID, CALENDAR_SCHEMA } from './index.ts';
import { defaultCalendar } from './preferences/default-calendar.ts';
import { calendarPreferenceEntity, setCalendarPreference } from './preferences/index.ts';
import {
  createCalendarReminders,
  ensureReminders,
  type CalendarReminders,
} from './reminders/job.ts';
import { ExpansionCache, ReadThroughCache } from './read/cache.ts';
import { calendarEventDetail, type DescriptionSanitizer } from './read/event.ts';
import { calendarInstanceDetail } from './read/instance-detail.ts';
import {
  calendarInstancesJson,
  providerReader,
  readInstances,
  type ReadDeps,
} from './read/instances.ts';
import { calendarSettings, calendarTimeZone } from './read/settings.ts';
import { calendarAdapterFor, type CalendarAdapterSettings } from './sync/adapter.ts';
import { createCalendarSync, type CalendarSync } from './sync/job.ts';
import { calendarCommands } from './commands/index.ts';
import { pendingOpCount } from './writeback/outbox.ts';
import {
  createCalendarWriteback,
  type CalendarWriteback,
  type CalendarWritebackOptions,
} from './writeback/job.ts';
import { calendarPurgeHook, onServicesChanged } from './sync/purge.ts';
import { calendars } from './schema.ts';
import { eq, isNull, ne } from 'drizzle-orm';

export interface CalendarModuleOptions {
  /** Mail's sync (engine: credentials, buckets, gates). Without it nothing syncs or reads through. */
  sync?: MailSync;
  adapters?: CalendarAdapterSettings;
  /** The `calendar` sanitizer profile for description HTML; without it only text is served. */
  sanitizeDescription?: DescriptionSanitizer;
  /** Where a failed services hook is reported (its calendar work is retried by the scheduler). */
  onServicesError?: (error: unknown, change: ServicesChange) => void;
  now?: () => number;
  syncIntervalMs?: number;
  runBudgetMs?: number;
  /** Read-through calls give up after this long (offline answers `partial`). Default 15 s. */
  readThroughTimeoutMs?: number;
  /** Write-back tuning (tests): backoff, stale rule, notifier. */
  writeback?: Omit<
    CalendarWritebackOptions,
    'engine' | 'adapters' | 'revokeCalendarAccess' | 'allDayTimeZone'
  >;
}

export interface CalendarComposition {
  module: ServerModule;
  /** Linking's `onServicesChanged` (already isolated in a savepoint). */
  servicesHook: ServicesHook;
  /** Linking's `caldav` option: CalDAV calendars for IMAP links (iCloud). */
  caldav: NonNullable<LinkingOptions['caldav']>;
  /** The `calendar.sync` work (exposed for tests and hosts that drive jobs directly). */
  sync: CalendarSync | null;
  /** The `calendar.writeback` work (exposed for tests and hosts that drive jobs directly). */
  writeback: CalendarWriteback | null;
  /** The `calendar.reminders` work (exposed for tests and hosts that drive jobs directly). */
  reminders: CalendarReminders;
  /** In-memory caches of the read path. */
  caches: { expansions: ExpansionCache; readThrough: ReadThroughCache };
  /**
   * The user's instance and availability reads for other modules (AI context: today's calendar,
   * availability), on the attached database. Throws before the module is attached.
   */
  reader: CalendarReader;
}

export interface CalendarReader {
  /** Instances overlapping the range in calendars shown in Today. */
  instances(
    ctx: { organizationId: ScopeOrganizationId; userId: Id<'usr'> },
    range: { from: Date; to: Date },
  ): Promise<CalendarInstance[]>;
  availability(
    ctx: { organizationId: ScopeOrganizationId; userId: Id<'usr'> },
    range: { from: Date; to: Date },
  ): Promise<CalendarAvailability>;
  /**
   * One instance's detail (attendees, description, series) keyed by `(eventId, instanceKey)`, as
   * `CalendarInstance` carries them: a locally expanded series is one stored row with many
   * instances, so the master's detail comes back with the instance's start, end and status. Null
   * when the event or instance is gone or not readable by the caller.
   */
  event(
    ctx: { organizationId: ScopeOrganizationId; userId: Id<'usr'> },
    eventId: Id<'cev'>,
    instanceKey: string,
  ): Promise<CalendarEventDetail | null>;
}

function parse<S extends z.ZodType>(schema: S, value: unknown, message: string): z.output<S> {
  const result = schema.safeParse(value);
  if (!result.success) throw badRequestFromZod(result.error, message);
  return result.data;
}

export function createCalendarModule(options: CalendarModuleOptions = {}): CalendarComposition {
  const servicesHook = isolateServicesHook(onServicesChanged, (error, change) => {
    options.onServicesError?.(error, change);
  });
  const revokeCalendarAccess = calendarAccessRevoker({ onServicesChanged: servicesHook });
  const engine = options.sync?.engine;
  const allDayTimeZone = async (db: Database, mailbox: MailboxRow) => {
    if (!mailbox.ownerUserId) return undefined;
    const settings = await calendarSettings(db, {
      organizationId: trustedScope(mailbox.organizationId),
      userId: mailbox.ownerUserId,
    });
    return calendarTimeZone(settings);
  };
  const caches = {
    expansions: new ExpansionCache(),
    readThrough: new ReadThroughCache(options.now ? { now: options.now } : {}),
  };
  const reminders = createCalendarReminders({
    deps: caches,
    ...(options.now ? { now: options.now } : {}),
  });
  const sync = engine
    ? createCalendarSync({
        engine,
        revokeCalendarAccess,
        allDayTimeZone,
        onCalendarChanged: (calendarId) => caches.readThrough.dropCalendar(calendarId),
        // Synced changes (a new event, a moved start, a declined one) move reminder times.
        afterRun: async (mailbox) => {
          const db = database;
          if (db)
            await ensureReminders(
              db,
              mailbox.organizationId,
              new Date(options.now?.() ?? Date.now()),
            );
        },
        ...(options.adapters ? { adapters: options.adapters } : {}),
        ...(options.now ? { now: options.now } : {}),
        ...(options.syncIntervalMs !== undefined ? { intervalMs: options.syncIntervalMs } : {}),
        // Push sync (`sync.push`): channels and subscriptions per calendar.
        ...(options.sync?.push
          ? {
              pollDelay: (
                db: Database,
                mailbox: { id: Id<'mbx'>; organizationId: Id<'org'> },
                base: number,
                startedAt: number,
              ) => options.sync!.push!.nextPollDelay(db, mailbox, 'calendar', base, startedAt),
            }
          : {}),
        ...(options.runBudgetMs !== undefined ? { runBudgetMs: options.runBudgetMs } : {}),
      })
    : null;
  const writeback = engine
    ? createCalendarWriteback({
        engine,
        revokeCalendarAccess,
        allDayTimeZone,
        ...(options.adapters ? { adapters: options.adapters } : {}),
        ...(options.now ? { now: options.now } : {}),
        ...options.writeback,
      })
    : null;
  let database: Database | undefined;
  const deps: ReadDeps = {
    ...caches,
    ...(engine
      ? {
          provider: providerReader((mailbox) =>
            withPriority(async () => {
              const db = database;
              if (!db) throw new Error('The calendar module is not attached to a database');
              const zone = await allDayTimeZone(db, mailbox);
              return calendarAdapterFor(engine, mailbox, options.adapters ?? {}, {
                signal: AbortSignal.timeout(options.readThroughTimeoutMs ?? 15_000),
                ...(zone ? { allDayTimeZone: zone } : {}),
              });
            }),
          ),
        }
      : {}),
  };

  const module = defineModule({
    id: CALENDAR_MODULE_ID,
    capabilities: { calendar: { version: 1 } },
    requires: { modules: ['mail'] },
    migrations: {
      schema: CALENDAR_SCHEMA,
      folder: fileURLToPath(new URL('./migrations', import.meta.url)),
    },
    entities: [...calendarEntities, calendarPreferenceEntity],
    commands: [
      ...calendarCommands,
      setCalendarPreference,
      ...manageCalendarCommands({
        db: () => {
          if (!database) throw new Error('The calendar module is not attached to a database');
          return database;
        },
        ...(engine ? { engine } : {}),
        ...(options.adapters ? { adapters: options.adapters } : {}),
      }),
    ],
    // Removal (purge) and export share the hook.
    dataLifecycle: { ...calendarLifecycle, ...calendarArchiveLifecycle },
    jobs: calendarJobDefinitions(),
    routes(api) {
      const { fastify, db } = api;
      database = db;
      const unregister = [
        ...(sync
          ? [
              registerCalendarJob(CALENDAR_JOBS.sync, {
                handle: sync.handle,
                orphaned: sync.orphaned,
              }),
            ]
          : []),
        ...(writeback
          ? [
              registerCalendarJob(CALENDAR_JOBS.writeback, {
                handle: writeback.handle,
                orphaned: writeback.orphaned,
              }),
            ]
          : []),
        registerCalendarJob(CALENDAR_JOBS.reminders, {
          handle: reminders.handle,
          orphaned: reminders.orphaned,
        }),
        registerMailboxPurgeHook(calendarPurgeHook(options.now ? { now: options.now } : {})),
      ];
      // Push sync: a channel or subscription per live calendar of the account.
      const push = options.sync?.push;
      if (push) {
        push.setCalendarTargets(async (database, mailbox) => {
          const rows = await database
            .select({ providerCalendarId: calendars.providerCalendarId })
            .from(calendars)
            .where(
              organizationScope(trustedScope(mailbox.organizationId)).where(
                calendars,
                eq(calendars.mailboxId, mailbox.id),
                isNull(calendars.removedAt),
                ne(calendars.status, 'unavailable'),
              ),
            );
          return rows.map((row) => row.providerCalendarId);
        });
        unregister.push(() => push.setCalendarTargets(null));
      }
      fastify.addHook('onClose', () => {
        for (const fn of unregister) fn();
        return Promise.resolve();
      });

      fastify.get(
        '/v1/calendar/instances',
        { config: { apiScope: 'read', summary: 'Event occurrences in a time range' } },
        async (request, reply) => {
          const ctx = api.context(request);
          const query = parse(CalendarInstancesQuery, request.query, 'Invalid instances query');
          // Served as JSON text joined from per-instance JSON kept with the series cache.
          const json = await calendarInstancesJson(
            db,
            ctx,
            {
              from: new Date(query.from),
              to: new Date(query.to),
              ...(query.calendarIds ? { calendarIds: query.calendarIds } : {}),
            },
            deps,
          );
          return reply.type('application/json; charset=utf-8').send(json);
        },
      );

      fastify.get(
        '/v1/calendar/events/:id',
        { config: { apiScope: 'read', summary: 'An event' } },
        async (request) => {
          const ctx = api.context(request);
          const { id } = request.params as { id?: string };
          if (!isId(id, 'cev')) throw new ServerError('not_found', 'Event not found');
          return calendarEventDetail(db, ctx, id, options.sanitizeDescription);
        },
      );

      fastify.get(
        '/v1/calendar/context',
        { config: { apiScope: 'read', summary: 'Events around a time, for context' } },
        async (request) => {
          const ctx = api.context(request);
          const query = parse(CalendarContextQuery, request.query, 'Invalid context query');
          return threadCalendarContext(db, ctx, query.threadId, deps);
        },
      );

      fastify.get(
        '/v1/calendar/availability',
        { config: { apiScope: 'read', summary: 'Free and busy time' } },
        async (request) => {
          const ctx = api.context(request);
          const query = parse(
            CalendarAvailabilityQuery,
            request.query,
            'Invalid availability query',
          );
          return availability(
            db,
            ctx,
            { from: new Date(query.from), to: new Date(query.to) },
            deps,
          );
        },
      );

      // The calendar a new event goes to when the user picks none (their setting, else the
      // first writable primary one); null without a writable calendar.
      fastify.get(
        '/v1/calendar/default-calendar',
        { config: { apiScope: 'read', summary: 'The calendar new events go to' } },
        async (request) => {
          const ctx = api.context(request);
          const calendar = await defaultCalendar(db, ctx);
          return { calendarId: calendar?.id ?? null };
        },
      );

      // Calendar changes not at the provider yet (the desktop quit guard asks before quitting).
      fastify.get(
        '/v1/calendar/pending',
        { config: { apiScope: 'read', summary: 'Changes not yet written to the provider' } },
        async (request) => {
          const ctx = api.context(request);
          return { count: await pendingOpCount(db, ctx) };
        },
      );
    },
  });
  const attachedDb = (): Database => {
    if (!database) throw new Error('The calendar module is not attached to a database');
    return database;
  };
  const reader: CalendarReader = {
    async instances(ctx, range) {
      const read = await readInstances(attachedDb(), ctx, { ...range, todayOnly: true }, deps);
      return read.items.map((item) => item.instance);
    },
    availability: (ctx, range) => availability(attachedDb(), ctx, range, deps),
    event: (ctx, eventId, instanceKey) =>
      calendarInstanceDetail(
        attachedDb(),
        ctx,
        eventId,
        instanceKey,
        deps,
        options.sanitizeDescription,
      ),
  };
  const caldav = caldavLinking({
    ...(options.adapters?.caldav?.allowHttp ? { allowHttp: true } : {}),
    ...(options.adapters?.caldav?.publicOnly ? { publicOnly: true } : {}),
    ...(options.adapters?.fetch ? { fetch: options.adapters.fetch } : {}),
  });
  return { module, servicesHook, caldav, sync, writeback, reminders, caches, reader };
}
