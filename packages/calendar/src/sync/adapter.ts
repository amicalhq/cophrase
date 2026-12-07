// SPDX-License-Identifier: AGPL-3.0-only

// Calendar adapters per mailbox, built on mail's engine: the mailbox's credentials, its calendar
// token bucket (Google Calendar has its own; Graph shares the mail bucket) and request gate
// (Graph: the four slots shared with mail), instrumented like mail adapters.
//
// A refusal for missing calendar scopes (`CalendarScopeError`, an `auth_revoked` with
// `scope: 'calendar'`) must never reach mail's instrumentation, which would mark the whole
// grant invalid and pause mail: it is turned into `CalendarAccessLost` first, and the sync job
// switches the account's calendar off through the linking revoker.
import {
  credentialSource,
  currentLane,
  currentSignal,
  instrumentCalendar,
  type MailboxRow,
  type SyncEngine,
} from '@cophrase/mail';
import type { CalendarAdapter, CalendarAdapterContext } from '@cophrase/mail-providers/calendar';
import { isCalendarScopeError } from '@cophrase/mail-providers/google-calendar';
import {
  createGoogleCalendarAdapter,
  type GoogleCalendarAdapterOptions,
} from '@cophrase/mail-providers/google-calendar';
import {
  createGraphCalendarAdapter,
  type GraphCalendarAdapter,
  type GraphCalendarAdapterOptions,
} from '@cophrase/mail-providers/graph-calendar';
import { resolveTimeZone } from '../time/index.ts';
import { createCalDavAdapter } from '../caldav/adapter.ts';
import { publicOnlyFetch } from '../caldav/http.ts';

/** The grant lacks calendar scopes: switch the account's calendar off, never pause mail. */
export class CalendarAccessLost extends Error {
  constructor(cause: unknown) {
    super('Calendar access was refused for missing scopes', { cause });
    this.name = 'CalendarAccessLost';
  }
}

export interface CalendarAdapterSettings {
  /** Injected for tests (fake servers). */
  fetch?: typeof globalThis.fetch;
  google?: Omit<GoogleCalendarAdapterOptions, 'gate' | 'beforeRequest' | 'onRateLimited'>;
  graph?: Omit<
    GraphCalendarAdapterOptions,
    'gate' | 'beforeRequest' | 'onRateLimited' | 'address' | 'allDayTimeZone'
  >;
  /**
   * CalDAV (IMAP mailboxes set up with a calendar). `publicOnly` turns on the SSRF guard (only
   * public addresses); `allowHttp` lets tests reach a local fake.
   */
  caldav?: { publicOnly?: boolean; allowHttp?: boolean };
  /** Replaces the provider adapters (tests). */
  create?: (mailbox: MailboxRow, context: CalendarAdapterContext) => CalendarAdapter;
}

export interface MailboxCalendarAdapter {
  adapter: CalendarAdapter;
  /** Graph only: a series' own instances (unexpandable series, read-through). */
  seriesInstances?: GraphCalendarAdapter['seriesInstances'];
  close(): Promise<void>;
}

const resolveZone = (name: string) => resolveTimeZone(name);

/** Wraps every method so a calendar scope refusal leaves as `CalendarAccessLost`. */
function scopeGuard<T extends object>(adapter: T): T {
  return new Proxy(adapter, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver) as unknown;
      if (typeof value !== 'function') return value;
      return (...args: unknown[]) => {
        try {
          const out = (value as (...a: unknown[]) => unknown).apply(target, args);
          return out instanceof Promise
            ? out.catch((error: unknown) => {
                throw isCalendarScopeError(error) ? new CalendarAccessLost(error) : error;
              })
            : out;
        } catch (error) {
          throw isCalendarScopeError(error) ? new CalendarAccessLost(error) : error;
        }
      };
    },
  });
}

/** Builds the calendar adapter of a Gmail or Outlook mailbox, or an IMAP mailbox's CalDAV one. */
export async function calendarAdapterFor(
  engine: SyncEngine,
  mailbox: MailboxRow,
  settings: CalendarAdapterSettings,
  options: { signal: AbortSignal; allDayTimeZone?: string },
): Promise<MailboxCalendarAdapter> {
  const caldav = mailbox.provider === 'imap' ? mailbox.providerConfig.caldav : undefined;
  if (mailbox.provider === 'imap' && !caldav) throw new Error('This IMAP mailbox has no calendar');
  const { source, kind, generation } = await credentialSource(engine.credentials, mailbox.id);
  const bucket = engine.bucket(mailbox, 'calendar');
  const gate = engine.requestGate(mailbox, 'calendar');
  const baseFetch = settings.fetch ?? globalThis.fetch.bind(globalThis);
  const context: CalendarAdapterContext = {
    credentials: source,
    fetch: (input, init) =>
      baseFetch(input, {
        ...init,
        signal: init?.signal
          ? AbortSignal.any([init.signal, currentSignal(options.signal)])
          : currentSignal(options.signal),
      }),
    signal: options.signal,
  };
  let raw: CalendarAdapter;
  if (settings.create) raw = settings.create(mailbox, context);
  else if (caldav) {
    if (source.kind !== 'password') throw new Error('A CalDAV calendar needs a password mailbox');
    // The host is user-supplied: with `publicOnly` the public-only guard always wins, even over
    // an injected fetch, and it checks every connection (redirects and partition hosts too).
    const fetch = settings.caldav?.publicOnly
      ? publicOnlyFetch()
      : settings.fetch
        ? context.fetch!
        : undefined;
    raw = createCalDavAdapter({
      url: caldav.url,
      username: caldav.username,
      address: mailbox.address,
      getPassword: source.getPassword,
      signal: options.signal,
      ...(fetch ? { fetch } : {}),
      ...(settings.caldav?.allowHttp ? { allowHttp: true } : {}),
    });
  } else if (mailbox.provider === 'gmail') {
    raw = createGoogleCalendarAdapter(context, {
      resolveZone,
      ...settings.google,
      gate,
      // Google Calendar reads take a token per HTTP request from the calendar bucket.
      beforeRequest: () => bucket.take(1, currentSignal(options.signal), currentLane()),
      onRateLimited: () => bucket.throttled('background'),
    });
  } else {
    raw = createGraphCalendarAdapter(context, {
      resolveZone,
      ...settings.graph,
      gate,
      onRateLimited: () => bucket.throttled('background'),
      address: mailbox.address,
      ...(options.allDayTimeZone ? { allDayTimeZone: options.allDayTimeZone } : {}),
    });
  }
  const guarded = scopeGuard(raw);
  const adapter = instrumentCalendar(guarded, {
    mailboxId: mailbox.id,
    bucket,
    credentials: engine.credentials,
    authKind: kind,
    generation,
    signal: options.signal,
    readsPaced: mailbox.provider === 'gmail' && !settings.create,
  });
  const graph = raw as Partial<GraphCalendarAdapter>;
  return {
    adapter,
    ...(typeof graph.seriesInstances === 'function'
      ? {
          seriesInstances: async (master, from, to) => {
            await bucket.take(1, currentSignal(options.signal), currentLane());
            return (guarded as unknown as GraphCalendarAdapter).seriesInstances(master, from, to);
          },
        }
      : {}),
    close: () => adapter.close(),
  };
}
