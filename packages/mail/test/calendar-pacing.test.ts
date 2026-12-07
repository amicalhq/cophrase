// SPDX-License-Identifier: AGPL-3.0-only

// Pacing seams for calendar: the calendar bucket per Gmail mailbox (Graph shares the mail
// bucket), request gates per mailbox and API (Graph's injected into its mail adapter and shared
// with calendar), and the calendar `instrument()` variant.
import type { Id } from '@cophrase/ids';
import { ProviderError, RequestGate } from '@cophrase/mail-providers';
import type { CalendarAdapter } from '@cophrase/mail-providers/calendar';
import { createGoogleCalendarAdapter } from '@cophrase/mail-providers/google-calendar';
import { createGoogleCalendarScenarioDriver } from '@cophrase/mail-providers/google-calendar/driver';
import {
  FAKE_CALENDAR_ACCESS_TOKEN,
  GoogleCalendarFake,
} from '@cophrase/mail-providers/google-calendar/fake';
import { createGraphCalendarAdapter } from '@cophrase/mail-providers/graph-calendar';
import { createGraphCalendarScenarioDriver } from '@cophrase/mail-providers/graph-calendar/driver';
import {
  FAKE_GRAPH_CALENDAR_TOKEN,
  FAKE_WINDOWS_ZONES,
  GraphCalendarFake,
} from '@cophrase/mail-providers/graph-calendar/fake';
import { describe, expect, it, vi } from 'vitest';
import type { CredentialProvider } from '../src/credentials.ts';
import { noCredentials } from '../src/credentials.ts';
import {
  DEFAULT_CALENDAR_BUCKETS,
  calendarCostOf,
  defaultCreateAdapter,
  instrumentCalendar,
  withPriority,
} from '../src/sync/adapters.ts';
import { SyncEngine } from '../src/sync/engine.ts';
import { TokenBucket } from '../src/sync/token-bucket.ts';

const gmail = { id: 'mbx_01h0000000000000000000000g' as Id<'mbx'>, provider: 'gmail' as const };
const graph = { id: 'mbx_01h0000000000000000000000m' as Id<'mbx'>, provider: 'microsoft' as const };
const imap = { id: 'mbx_01h0000000000000000000000i' as Id<'mbx'>, provider: 'imap' as const };

describe('calendar buckets and request gates', () => {
  const engine = new SyncEngine({ credentials: noCredentials });

  it('gives a Gmail mailbox a second bucket for Google Calendar', () => {
    const mail = engine.bucket(gmail);
    const calendar = engine.bucket(gmail, 'calendar');
    expect(calendar).not.toBe(mail);
    expect(engine.bucket(gmail, 'calendar')).toBe(calendar);
    expect(engine.bucket(gmail, 'mail')).toBe(mail);
    expect(calendar.syncRate).toBeLessThanOrEqual(DEFAULT_CALENDAR_BUCKETS.gmail.capacity);
  });

  it('shares the mail bucket for Graph calendar; an IMAP mailbox CalDAV calendar has its own', () => {
    expect(engine.bucket(graph, 'calendar')).toBe(engine.bucket(graph));
    expect(engine.bucket(imap, 'calendar')).not.toBe(engine.bucket(imap));
    expect(engine.bucket(imap, 'calendar')).toBe(engine.bucket(imap, 'calendar'));
  });

  it('keeps one gate per mailbox and limit: Graph mail and calendar together', () => {
    const graphGate = engine.requestGate(graph);
    expect(engine.requestGate(graph, 'calendar')).toBe(graphGate);
    expect(graphGate.maxInFlight).toBe(4);
    const gmailGate = engine.requestGate(gmail);
    expect(engine.requestGate(gmail, 'calendar')).not.toBe(gmailGate);
    expect(engine.requestGate(gmail)).toBe(gmailGate);
    expect(() => engine.requestGate(imap)).toThrow();
    expect(engine.requestGate(imap, 'calendar')).toBe(engine.requestGate(imap, 'calendar'));
  });

  it('forgets a purged mailbox gates and buckets, mail and calendar', async () => {
    const local = new SyncEngine({ credentials: noCredentials });
    const gates = [local.requestGate(gmail), local.requestGate(gmail, 'calendar')];
    const buckets = [local.bucket(gmail), local.bucket(gmail, 'calendar')];
    const other = local.requestGate(graph);
    await local.forgetMailbox(gmail.id);
    expect(local.requestGate(gmail)).not.toBe(gates[0]);
    expect(local.requestGate(gmail, 'calendar')).not.toBe(gates[1]);
    expect(local.bucket(gmail)).not.toBe(buckets[0]);
    expect(local.bucket(gmail, 'calendar')).not.toBe(buckets[1]);
    expect(local.requestGate(graph)).toBe(other);
  });

  it('hands the gate to the adapter it builds', async () => {
    const contexts: Array<{ gate?: RequestGate }> = [];
    const credentials: CredentialProvider = {
      ...noCredentials,
      getCredentials: () =>
        Promise.resolve({ kind: 'oauth', accessToken: 'token', expiresAt: null, scope: null }),
    };
    const built = new SyncEngine({
      credentials,
      createAdapter: (_mailbox, context) => {
        contexts.push(context);
        return {
          provider: 'microsoft',
          capabilities: {} as never,
          close: () => Promise.resolve(),
        } as never;
      },
    });
    const row = { ...graph, organizationId: 'org_01h0000000000000000000000a' } as never;
    await built.adapterFor({} as never, row);
    expect(contexts[0]?.gate).toBe(built.requestGate(graph));
    await built.close();
  });

  it('routes Graph adapter requests through the injected gate unless settings bring one', async () => {
    // Folder listing fans out: every request waits until released.
    const waiting: Array<() => void> = [];
    let release: (() => void) | null = null;
    const fetch: typeof globalThis.fetch = () =>
      new Promise((resolve) => {
        waiting.push(() => resolve(new Response(JSON.stringify({ value: [] }), { status: 200 })));
        release = () => {
          for (const next of waiting.splice(0)) next();
        };
      });
    const row = { ...graph, address: 'a@example.test', providerConfig: {} } as never;
    const context = (gate: RequestGate) => ({
      credentials: { kind: 'oauth' as const, getAccessToken: () => Promise.resolve('t') },
      fetch,
      gate,
    });
    const injected = new RequestGate();
    const listing = defaultCreateAdapter({ graph: { maxRetries: 0 } })(
      row,
      context(injected),
    ).listFolders();
    await vi.waitFor(() => expect(release).not.toBeNull());
    expect(injected.inFlight.reads).toBeGreaterThan(0);
    release!();
    await listing.catch(() => undefined);

    release = null;
    const own = new RequestGate();
    const ignored = new RequestGate();
    const second = defaultCreateAdapter({ graph: { maxRetries: 0, gate: own } })(
      row,
      context(ignored),
    ).listFolders();
    await vi.waitFor(() => expect(release).not.toBeNull());
    expect(own.inFlight.reads).toBeGreaterThan(0);
    expect(ignored.inFlight.reads).toBe(0);
    release!();
    await second.catch(() => undefined);
  });
});

function stubCalendar(overrides: Partial<CalendarAdapter> = {}): CalendarAdapter {
  const fail = () => Promise.reject(new Error('not stubbed'));
  return {
    provider: 'google',
    listCalendars: () => Promise.resolve([]),
    sync: fail,
    getEvent: () => Promise.resolve(null),
    getSeries: () => Promise.resolve(null),
    resolveInstance: fail,
    findByClientId: fail,
    insert: fail,
    patch: fail,
    delete: () => Promise.resolve({ deleted: true } as never),
    respond: fail,
    instancesInRange: () => Promise.resolve([]),
    capabilities: () => ({}) as never,
    close: () => Promise.resolve(),
    ...overrides,
  };
}

describe('instrumentCalendar', () => {
  const options = (bucket: TokenBucket, credentials: CredentialProvider = noCredentials) => ({
    mailboxId: gmail.id,
    bucket,
    credentials,
    authKind: 'oauth' as const,
    signal: new AbortController().signal,
  });

  it('charges the bucket in the call lane: writes priority, reads background or priority', async () => {
    const bucket = new TokenBucket({ capacity: 100, refillPerSecond: 100 });
    const take = vi.spyOn(bucket, 'take');
    const adapter = instrumentCalendar(stubCalendar(), options(bucket));
    await adapter.listCalendars();
    await adapter.getSeries({ calendarProviderId: 'c', providerEventId: 'e' } as never);
    await adapter.delete({ calendarProviderId: 'c', providerEventId: 'e' } as never, {
      sendUpdates: 'none',
    });
    await withPriority(() => adapter.getEvent({} as never));
    expect(take.mock.calls.map(([cost, , lane]) => [cost, lane])).toEqual([
      [1, 'background'],
      [calendarCostOf('getSeries'), 'background'],
      [1, 'priority'],
      [1, 'priority'],
    ]);
    // Optional methods the adapter lacks stay absent.
    expect('cancel' in adapter).toBe(false);
    expect('importIcs' in adapter).toBe(false);
    expect(adapter.provider).toBe('google');
  });

  it('does not charge reads when the adapter paces them itself', async () => {
    const bucket = new TokenBucket({ capacity: 100, refillPerSecond: 100 });
    const take = vi.spyOn(bucket, 'take');
    const adapter = instrumentCalendar(stubCalendar(), { ...options(bucket), readsPaced: true });
    await adapter.listCalendars();
    await adapter.delete({} as never, { sendUpdates: 'none' });
    expect(take).toHaveBeenCalledTimes(1);
  });

  it('slows the background lane on a throttled read, leaves throttled writes to the job', async () => {
    const bucket = new TokenBucket({ capacity: 100, refillPerSecond: 100, backgroundShare: 0.5 });
    const pause = vi.spyOn(bucket, 'pause');
    const throttled = vi.spyOn(bucket, 'throttled');
    const limited = () => Promise.reject(new ProviderError('rate_limited', 'slow down', 1000));
    const adapter = instrumentCalendar(
      stubCalendar({ listCalendars: limited, delete: limited }),
      options(bucket),
    );
    await expect(adapter.listCalendars()).rejects.toMatchObject({ code: 'rate_limited' });
    expect(pause).toHaveBeenCalledWith(1000, 'background');
    expect(throttled).toHaveBeenCalledWith('background');
    pause.mockClear();
    await expect(adapter.delete({} as never, { sendUpdates: 'none' })).rejects.toMatchObject({
      code: 'rate_limited',
    });
    expect(pause).not.toHaveBeenCalled();
  });

  it('retries once after a single-flight token refresh, then marks the mailbox', async () => {
    const bucket = new TokenBucket({ capacity: 100, refillPerSecond: 100 });
    const refresh = vi.fn(() =>
      Promise.resolve({ kind: 'oauth' as const, accessToken: 'new', expiresAt: null }),
    );
    const markInvalid = vi.fn(() => Promise.resolve());
    const credentials: CredentialProvider = { ...noCredentials, refresh, markInvalid };
    let calls = 0;
    const adapter = instrumentCalendar(
      stubCalendar({
        listCalendars: () => {
          calls += 1;
          return calls === 1
            ? Promise.reject(new ProviderError('auth_expired', 'expired'))
            : Promise.resolve([]);
        },
        getEvent: () => Promise.reject(new ProviderError('auth_revoked', 'revoked')),
      }),
      options(bucket, credentials),
    );
    await expect(adapter.listCalendars()).resolves.toEqual([]);
    expect(refresh).toHaveBeenCalledTimes(1);
    await expect(adapter.getEvent({} as never)).rejects.toMatchObject({ code: 'auth_revoked' });
    expect(markInvalid).toHaveBeenCalledWith(gmail.id, 'auth_revoked', null);
  });
});

describe('Google Calendar through the package exports', () => {
  it('composes the adapter with the mailbox calendar gate and bucket', async () => {
    const engine = new SyncEngine({ credentials: noCredentials });
    const fake = new GoogleCalendarFake({ address: 'user@cophrase.test' });
    expect(typeof createGoogleCalendarScenarioDriver(fake)).toBe('object');
    const gate = engine.requestGate(gmail, 'calendar');
    const bucket = engine.bucket(gmail, 'calendar');
    const take = vi.spyOn(bucket, 'take');
    const signal = new AbortController().signal;
    const raw = createGoogleCalendarAdapter(
      {
        credentials: {
          kind: 'oauth',
          getAccessToken: () => Promise.resolve(FAKE_CALENDAR_ACCESS_TOKEN),
        },
        fetch: fake.fetch,
      },
      { gate, beforeRequest: () => bucket.take(1, signal, 'background') },
    );
    const adapter = instrumentCalendar(raw, {
      mailboxId: gmail.id,
      bucket,
      credentials: noCredentials,
      authKind: 'oauth',
      signal,
      readsPaced: true,
    });
    const calendars = await adapter.listCalendars();
    expect(calendars.length).toBeGreaterThan(0);
    // Paced per request inside the adapter, not again by the wrapper.
    expect(take).toHaveBeenCalled();
    expect(take.mock.calls.every(([cost]) => cost === 1)).toBe(true);
    expect(gate.inFlight).toEqual({ reads: 0, writes: 0, sends: 0 });
  });

  it('composes Graph calendar with the gate and bucket the Graph mail adapter uses', async () => {
    const engine = new SyncEngine({ credentials: noCredentials });
    const fake = new GraphCalendarFake({ address: 'user@cophrase.test' });
    expect(typeof createGraphCalendarScenarioDriver(fake)).toBe('object');
    const gate = engine.requestGate(graph, 'calendar');
    expect(gate).toBe(engine.requestGate(graph, 'mail'));
    const bucket = engine.bucket(graph, 'calendar');
    expect(bucket).toBe(engine.bucket(graph));
    const acquire = vi.spyOn(gate, 'acquire');
    const signal = new AbortController().signal;
    const adapter = instrumentCalendar(
      createGraphCalendarAdapter(
        {
          credentials: {
            kind: 'oauth',
            getAccessToken: () => Promise.resolve(FAKE_GRAPH_CALENDAR_TOKEN),
          },
          fetch: fake.fetch,
        },
        {
          baseUrl: fake.baseUrl,
          gate,
          address: 'user@cophrase.test',
          resolveZone: (name) => FAKE_WINDOWS_ZONES[name] ?? null,
        },
      ),
      { mailboxId: graph.id, bucket, credentials: noCredentials, authKind: 'oauth', signal },
    );
    expect((await adapter.listCalendars()).length).toBeGreaterThan(0);
    expect(acquire).toHaveBeenCalled();
    expect(gate.inFlight).toEqual({ reads: 0, writes: 0, sends: 0 });
  });
});

describe('Gmail quota ledger per account', () => {
  it('shares one ledger between mailboxes of the same Google account', async () => {
    const engine = new SyncEngine({ credentials: noCredentials });
    const a = { ...gmail, accountKey: 'person@example.test' };
    const b = {
      id: 'mbx_01h0000000000000000000000h' as Id<'mbx'>,
      provider: 'gmail' as const,
      accountKey: 'person@example.test',
    };
    const other = {
      id: 'mbx_01h0000000000000000000000j' as Id<'mbx'>,
      provider: 'gmail' as const,
      accountKey: 'someone@example.test',
    };
    const ledger = engine.quota(a);
    expect(ledger).not.toBeNull();
    expect(engine.quota(b)).toBe(ledger);
    expect(engine.quota(other)).not.toBe(ledger);
    expect(engine.quota(graph)).toBeNull();
    // Forgetting one mailbox keeps the account's ledger for the other.
    await engine.forgetMailbox(a.id);
    expect(engine.existingQuota(a.id)).toBeUndefined();
    expect(engine.existingQuota(b.id)).toBe(ledger);
    await engine.forgetMailbox(b.id);
    expect(engine.quota(b)).not.toBe(ledger);
  });
});
