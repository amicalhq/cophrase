// SPDX-License-Identifier: AGPL-3.0-only

// Test setup for the calendar module: a migrated database per driver (PGlite always, Postgres
// when TEST_DATABASE_URL is set), the local identity, Gmail and Outlook mailboxes with calendar
// on, the Google and Graph calendar fakes behind one fetch, and `calendar.sync` runs driven
// directly (no job runner).
import { loadServerConfig } from '@cophrase/config';
import type { MailboxCapabilities, MailboxService } from '@cophrase/contracts';
import {
  readChanges,
  type DatabaseHandle,
  type ChangeRecord,
  ensureLocalIdentity,
  type LocalIdentity,
  members,
  organizations,
  users,
} from '@cophrase/db';
import {
  createTestPglite,
  createTestPostgres,
  testPostgresUrl,
  type TestDatabaseOptions,
} from '@cophrase/db/testing';
import { newId, type Id } from '@cophrase/ids';
import mailModule, {
  createMailModule,
  createMailSync,
  createMailbox,
  setMailboxServices,
  type CredentialInvalidReason,
  type CredentialProvider,
  type MailboxCredentials,
  type MailSync,
} from '@cophrase/mail';
import { ProviderError } from '@cophrase/mail-providers';
import type {
  CalendarAdapter,
  CalendarAdapterContext,
  CalendarSyncResult,
  ProviderCalendar,
  ProviderEvent,
} from '@cophrase/mail-providers/calendar';
import { createGoogleCalendarAdapter } from '@cophrase/mail-providers/google-calendar';
import { GoogleCalendarFake } from '@cophrase/mail-providers/google-calendar/fake';
import { createGraphCalendarAdapter } from '@cophrase/mail-providers/graph-calendar';
import type { MailboxRow } from '@cophrase/mail';
import { resolveTimeZone } from '../src/time/index.ts';
import {
  FAKE_GRAPH_CALENDAR_BASE_URL,
  GraphCalendarFake,
} from '@cophrase/mail-providers/graph-calendar/fake';
import {
  createServer,
  moduleMigrations,
  type JobContext,
  localServerIdentity,
} from '@cophrase/server';
import { sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import {
  calendarMigrations,
  createCalendarModule,
  type CalendarComposition,
  type CalendarModuleOptions,
} from '../src/index.ts';

export interface TestDriver {
  name: 'pglite' | 'postgres';
  enabled: boolean;
  create: (options?: TestDatabaseOptions) => Promise<DatabaseHandle>;
}

export const DRIVERS: TestDriver[] = [
  { name: 'pglite', enabled: true, create: createTestPglite },
  { name: 'postgres', enabled: testPostgresUrl() !== undefined, create: createTestPostgres },
];

export function createCalendarDatabase(driver: TestDriver): Promise<DatabaseHandle> {
  return driver.create({ modules: [...moduleMigrations([mailModule]), calendarMigrations] });
}

/** Credentials held in memory. */
export class FakeCredentials implements CredentialProvider {
  readonly current = new Map<Id<'mbx'>, MailboxCredentials>();
  readonly invalid = new Map<Id<'mbx'>, CredentialInvalidReason>();

  setOAuth(mailboxId: Id<'mbx'>, accessToken = 'token'): void {
    this.current.set(mailboxId, { kind: 'oauth', accessToken, expiresAt: null });
  }

  getCredentials(mailboxId: Id<'mbx'>): Promise<MailboxCredentials> {
    const value = this.current.get(mailboxId);
    if (!value || this.invalid.has(mailboxId)) {
      return Promise.reject(new ProviderError('auth_revoked', 'no credential'));
    }
    return Promise.resolve(value);
  }

  refresh(mailboxId: Id<'mbx'>): Promise<MailboxCredentials> {
    return this.getCredentials(mailboxId);
  }

  markInvalid(mailboxId: Id<'mbx'>, reason: CredentialInvalidReason): Promise<void> {
    this.invalid.set(mailboxId, reason);
    return Promise.resolve();
  }

  remove(mailboxId: Id<'mbx'>): Promise<void> {
    this.current.delete(mailboxId);
    return Promise.resolve();
  }
}

const CAPABILITIES: MailboxCapabilities = {
  multiLabel: true,
  categories: false,
  folders: false,
  serverSearch: true,
  write: true,
  calendar: { read: true, write: true, conference: null, sendUpdatesChoice: true },
};

export interface MailboxFixture {
  id: Id<'mbx'>;
  organizationId: Id<'org'>;
}

/** Scenario hooks around the real adapters. */
export interface AdapterHooks {
  /** Provider calendar ids left out of `listCalendars` (a calendar that disappeared). */
  hidden: Set<string>;
  /** Runs after the provider answered `listCalendars`, before the list is returned. */
  afterList?: () => Promise<void> | void;
  beforeSync?: (calendar: ProviderCalendar, cursor: string | null) => Promise<void> | void;
  afterSync?: (
    calendar: ProviderCalendar,
    cursor: string | null,
    result: CalendarSyncResult,
  ) => Promise<void> | void;
  /** `getSeries` calls made. */
  seriesFetches?: number;
  /** `getEvent` calls made. */
  eventReads?: number;
  /** Rewrites what `getEvent` answers. */
  mapEvent?: (event: ProviderEvent | null) => ProviderEvent | null;
  /** Runs before each `getEvent`. */
  beforeGetEvent?: () => void;
  /**
   * Wraps every other adapter call (writes, `resolveInstance`, `findByClientId`…): pause it,
   * fail it, or run something before or after the provider answered.
   */
  around?: (method: string, args: unknown[], call: () => Promise<unknown>) => Promise<unknown>;
}

export interface Harness {
  /** Warnings the job logged. */
  warnings: Array<{ obj: object; message?: string }>;
  hooks: AdapterHooks;
  handle: DatabaseHandle;
  identity: LocalIdentity;
  credentials: FakeCredentials;
  google: GoogleCalendarFake;
  graph: GraphCalendarFake;
  sync: MailSync;
  calendar: CalendarComposition;
  app: FastifyInstance;
  /** Seqs notified by sync writes. */
  notified: string[];
  clock: { now: number };
  addMailbox(provider: 'gmail' | 'microsoft', services?: MailboxService[]): Promise<MailboxFixture>;
  /** One `calendar.sync` run for the mailbox. */
  runSync(mailbox: MailboxFixture, options?: { signal?: AbortSignal }): Promise<void>;
  /** Runs until the job stops rescheduling itself sooner than its poll interval (max 20 runs). */
  syncUntilIdle(mailbox: MailboxFixture): Promise<void>;
  setServices(mailbox: MailboxFixture, services: MailboxService[]): Promise<void>;
  get<T = unknown>(url: string): Promise<{ status: number; body: T }>;
  close(): Promise<void>;
}

export const FIXED_NOW = Date.parse('2026-11-04T12:00:00Z');

/** A user in a new organization, so tests sharing a database never see each other's rows. */
export async function freshIdentity(handle: DatabaseHandle): Promise<LocalIdentity> {
  await ensureLocalIdentity(handle.db);
  const userId = newId('usr');
  const organizationId = newId('org');
  await handle.db.insert(users).values({
    id: userId,
    name: 'Tester',
    email: `${userId}@example.com`,
    emailVerified: true,
  });
  await handle.db
    .insert(organizations)
    .values({ id: organizationId, name: 'Test', slug: organizationId, createdAt: new Date() });
  await handle.db.insert(members).values({
    id: newId('mem'),
    organizationId,
    userId,
    role: 'owner',
    createdAt: new Date(),
  });
  return { userId, organizationId };
}

export async function createHarness(
  handle: DatabaseHandle,
  options: {
    calendar?: Partial<CalendarModuleOptions>;
    graph?: ConstructorParameters<typeof GraphCalendarFake>[0];
    google?: ConstructorParameters<typeof GoogleCalendarFake>[0];
    identity?: LocalIdentity;
    /** Mail sync settings (e.g. the mail adapters' fetch, for a mail backfill against a fake). */
    mailSync?: Partial<Parameters<typeof createMailSync>[0]>;
    /** The wall clock instead of the fixed test clock (`clock` then stays unused). */
    realClock?: boolean;
  } = {},
): Promise<Harness> {
  const clock = { now: FIXED_NOW };
  const now = options.realClock ? () => Date.now() : () => clock.now;
  const identity = options.identity ?? (await freshIdentity(handle));
  const credentials = new FakeCredentials();
  const google = new GoogleCalendarFake({
    accessToken: null,
    now,
    address: `g${newId('usr').slice(4)}@example.com`,
    ...options.google,
  });
  const graph = new GraphCalendarFake({
    accessToken: null,
    now,
    address: `o${newId('usr').slice(4)}@example.com`,
    ...options.graph,
  });
  const graphHost = new URL(FAKE_GRAPH_CALENDAR_BASE_URL).host;
  const fetch: typeof globalThis.fetch = (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    return url.host === graphHost ? graph.fetch(input, init) : google.fetch(input, init);
  };
  const sync = createMailSync({
    credentials,
    now,
    // The production budgets would pace the fakes in real time.
    buckets: {
      gmail: { capacity: 1_000_000, refillPerSecond: 1_000_000 },
      microsoft: { capacity: 1_000_000, refillPerSecond: 1_000_000 },
      imap: { capacity: 1_000_000, refillPerSecond: 1_000_000 },
    },
    calendarBuckets: { gmail: { capacity: 1_000_000, refillPerSecond: 1_000_000 } },
    ...options.mailSync,
  });
  const hooks: AdapterHooks = { hidden: new Set() };
  const resolveZone = (name: string) => resolveTimeZone(name);
  // The real provider adapters over the fakes, wrapped for scenario hooks.
  const create = (mailbox: MailboxRow, context: CalendarAdapterContext): CalendarAdapter => {
    const real: CalendarAdapter =
      mailbox.provider === 'gmail'
        ? createGoogleCalendarAdapter(context, { resolveZone, sleep: () => Promise.resolve() })
        : createGraphCalendarAdapter(context, {
            baseUrl: FAKE_GRAPH_CALENDAR_BASE_URL,
            resolveZone,
            address: mailbox.address,
            now,
            sleep: () => Promise.resolve(),
          });
    return new Proxy(real, {
      get(target, property, receiver) {
        if (property === 'listCalendars') {
          return async () => {
            const list = await target.listCalendars();
            await hooks.afterList?.();
            return list.filter((c) => !hooks.hidden.has(c.providerId));
          };
        }
        if (property === 'sync') {
          return async (...args: Parameters<CalendarAdapter['sync']>) => {
            await hooks.beforeSync?.(args[0], args[1]);
            const result = await target.sync(...args);
            await hooks.afterSync?.(args[0], args[1], result);
            return result;
          };
        }
        if (property === 'getEvent') {
          return async (...args: Parameters<CalendarAdapter['getEvent']>) => {
            hooks.eventReads = (hooks.eventReads ?? 0) + 1;
            hooks.beforeGetEvent?.();
            const read = () => target.getEvent(...args);
            const event = hooks.around
              ? ((await hooks.around('getEvent', args, read)) as ProviderEvent | null)
              : await read();
            return hooks.mapEvent ? hooks.mapEvent(event) : event;
          };
        }
        if (property === 'getSeries') {
          return (...args: Parameters<CalendarAdapter['getSeries']>) => {
            hooks.seriesFetches = (hooks.seriesFetches ?? 0) + 1;
            return target.getSeries(...args);
          };
        }
        const value = Reflect.get(target, property, receiver) as unknown;
        if (
          typeof value === 'function' &&
          typeof property === 'string' &&
          property !== 'capabilities' &&
          property !== 'close'
        ) {
          return (...args: unknown[]) => {
            const call = () => (value as (...a: unknown[]) => Promise<unknown>).apply(target, args);
            return hooks.around ? hooks.around(property, args, call) : call();
          };
        }
        return value;
      },
    });
  };
  const calendar = createCalendarModule({
    sync,
    now,
    adapters: { fetch, create },
    runBudgetMs: 60_000,
    ...options.calendar,
  });
  const mail = createMailModule({ sync });
  const serverConfig = loadServerConfig({ NODE_ENV: 'test' });
  const app = await createServer({
    config: serverConfig,
    db: handle.db,
    modules: [mail, calendar.module],
    deployment: 'embedded',
    serverIdentity: localServerIdentity('embedded', {}, identity),
  });
  const notified: string[] = [];
  const warnings: Array<{ obj: object; message?: string }> = [];
  const log = {
    debug: () => {},
    info: () => {},
    warn: (obj: object, message?: string) => {
      warnings.push({ obj, ...(message ? { message } : {}) });
      if (process.env.CALENDAR_TEST_LOG) console.warn(message, obj);
    },
    error: () => {},
  };
  const jobContext = (mailbox: MailboxFixture, signal?: AbortSignal): JobContext =>
    ({
      db: handle.db,
      job: {
        id: newId('job'),
        kind: 'calendar.sync',
        payload: { mailboxId: mailbox.id },
        attempts: 0,
        leaseToken: 'lease',
      },
      signal: signal ?? new AbortController().signal,
      log,
      notifyChanges: (_org: Id<'org'>, seq: string) => notified.push(seq),
      modules: [],
      runCommand: () => Promise.reject(new Error('no command runner in this test')),
      publish: () => {},
      deriveCommandId: () => Promise.reject(new Error('no command ids in this test')),
    }) as unknown as JobContext;

  const harness: Harness = {
    warnings,
    hooks,
    handle,
    identity,
    credentials,
    google,
    graph,
    sync,
    calendar,
    app,
    notified,
    clock,
    async addMailbox(provider, services = ['mail', 'calendar']) {
      const id = await handle.db.transaction((tx) =>
        createMailbox(tx, {
          organizationId: identity.organizationId,
          ownerUserId: identity.userId,
          provider,
          address: provider === 'gmail' ? google.address : graph.address,
          capabilities: CAPABILITIES,
          services,
          authMethod: 'oauth',
          status: 'ready',
        }),
      );
      credentials.setOAuth(id);
      return { id, organizationId: identity.organizationId };
    },
    async runSync(mailbox, runOptions = {}) {
      // As the runner does: the queued job is the one that runs.
      await handle.db.execute(
        sql`delete from public.jobs where kind = 'calendar.sync' and status = 'queued'
          and payload->>'mailboxId' = ${mailbox.id}`,
      );
      await calendar.sync!.handle(jobContext(mailbox, runOptions.signal));
    },
    async syncUntilIdle(mailbox) {
      for (let i = 0; i < 20; i += 1) {
        await harness.runSync(mailbox);
        const due: unknown = await handle.db.execute(
          sql`select run_at from public.jobs where kind = 'calendar.sync' and status = 'queued'
            and payload->>'mailboxId' = ${mailbox.id}`,
        );
        const rows = (due as { rows: Array<{ run_at: Date | string }> }).rows;
        const runAt = rows[0] ? new Date(rows[0].run_at).getTime() : Infinity;
        if (process.env.CALENDAR_TEST_LOG) console.warn('next run in', runAt - clock.now);
        if (runAt > clock.now + 1000) return;
      }
      throw new Error('calendar sync did not settle');
    },
    async setServices(mailbox, services) {
      await handle.db.transaction((tx) =>
        setMailboxServices(tx, mailbox, services, { onServicesChanged: calendar.servicesHook }),
      );
    },
    async get(url) {
      const response = await app.inject({ method: 'GET', url });
      return { status: response.statusCode, body: response.json() };
    },
    async close() {
      await app.close();
    },
  };
  return harness;
}

export async function changesSince(
  handle: DatabaseHandle,
  organizationId: Id<'org'>,
  cursor: string,
  scopes: Array<{ type: 'mailbox' | 'user'; id: string }>,
): Promise<ChangeRecord[]> {
  const result = await readChanges(handle.db, organizationId, cursor, scopes, 10_000);
  if (result.status !== 'ok') throw new Error('changes expired');
  return result.changes;
}

export function rows<T>(result: unknown): T[] {
  return (result as { rows: T[] }).rows;
}

/** A deferred promise (to pause a fake adapter call mid-run). */
export function deferred<T = void>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
} {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}
