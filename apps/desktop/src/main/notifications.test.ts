// SPDX-License-Identifier: AGPL-3.0-only

// The main-process notifier against a fake embedded server and a mock Electron Notification.
import type { ServerEvent, TransportRequest, TransportResponse } from '@cophrase/contracts';
import { newId } from '@cophrase/ids';
import { describe, expect, it } from 'vitest';
import { nativeText, startDesktopNotifier, type NativeNotification } from './notifications.ts';

const USER = 'usr_01jbx0000000000000000000a0';
const NOW = Date.parse('2026-11-03T12:00:00Z');

const IDS = new Map<string, string>();
const ntf = (name: string) => {
  if (!IDS.has(name)) IDS.set(name, newId('ntf'));
  return IDS.get(name)!;
};

function row(name: string, extra: Record<string, unknown> = {}) {
  return {
    id: ntf(name),
    userId: USER,
    data: {
      kind: 'new_mail',
      mailboxId: 'mbx_01jbx0000000000000000000a0',
      threadId: 'thr_01jbx0000000000000000000a0',
      senderName: 'Ana',
      subject: 'Lunch?',
    },
    claimedBy: null,
    dismissedAt: null,
    createdAt: new Date(NOW - 500).toISOString(),
    revision: 1,
    ...extra,
  };
}

function fakeServer() {
  const changes: { seq: string; entity: string; data: unknown }[] = [];
  const owner = new Map<string, string>();
  const listeners = new Set<(event: ServerEvent) => void>();
  let seq = 10;
  const ok = (body: unknown): TransportResponse => ({ status: 200, headers: {}, body });
  return {
    snapshotRows: [] as unknown[],
    listeners,
    push(entity: string, data: unknown) {
      seq += 1;
      changes.push({ seq: String(seq), entity, data });
      for (const listener of listeners) listener({ type: 'changes', seq: String(seq) });
    },
    /** Another client claims first. */
    claimElsewhere(id: string) {
      owner.set(id, 'other-client');
    },
    // eslint-disable-next-line @typescript-eslint/require-await -- a fake that answers at once
    async request(request: TransportRequest): Promise<TransportResponse> {
      const url = new URL(request.path, 'http://x');
      if (url.pathname === '/v1/session') {
        return ok({
          user: { id: USER, name: 'Sam', email: 'sam@example.com' },
          organization: { id: 'org_01jbx0000000000000000000a0', name: 'O', slug: 'o' },
          scopes: [{ type: 'user', id: USER }],
        });
      }
      if (url.pathname === '/v1/snapshot') {
        const rows = url.searchParams.get('entity') === 'notification' ? this.snapshotRows : [];
        return ok({
          rows: rows.map((data) => ({ entityId: (data as { id: string }).id, revision: 1, data })),
          hasMore: false,
          watermark: '10',
        });
      }
      if (url.pathname === '/v1/changes') {
        const after = BigInt(url.searchParams.get('cursor') ?? '0');
        const page = changes.filter((c) => BigInt(c.seq) > after);
        return ok({
          changes: page.map((c) => ({
            seq: c.seq,
            scopeType: 'user',
            scopeId: USER,
            entity: c.entity,
            entityId:
              (c.data as { id?: string; key?: string }).id ?? (c.data as { key: string }).key,
            op: 'upsert',
            revision: 1,
            actor: 'system:test',
            data: c.data,
          })),
          cursor: page.at(-1)?.seq ?? String(after),
          hasMore: false,
        });
      }
      if (url.pathname === '/v1/commands') {
        const { payload } = request.body as { payload: { ids: string[]; deviceId: string } };
        const claimed = payload.ids.filter((id) => {
          if (!owner.has(id)) owner.set(id, payload.deviceId);
          return owner.get(id) === payload.deviceId;
        });
        return ok({ status: 'applied', result: { claimed } });
      }
      return { status: 404, headers: {}, body: null };
    },
  };
}

function setup(
  server = fakeServer(),
  platform: NodeJS.Platform = 'darwin',
  organizationId?: string,
) {
  const workspaces: (string | undefined)[] = [];
  const shown: { title: string; body: string }[] = [];
  const clicks: (() => void)[] = [];
  const opened: (string | null)[] = [];
  const openedEvents: { instanceKey: string; date: string }[] = [];
  const openedBriefs: string[] = [];
  const timers: (() => void)[] = [];
  class FakeNotification implements NativeNotification {
    static isSupported() {
      return true;
    }
    readonly options: { title: string; body: string };
    constructor(options: { title: string; body: string }) {
      this.options = options;
    }
    on(_event: 'click', listener: () => void) {
      clicks.push(listener);
      return this;
    }
    show() {
      shown.push(this.options);
    }
  }
  const notifier = startDesktopNotifier({
    request: (request) => server.request(request),
    subscribe: (listener) => {
      server.listeners.add(listener);
      return () => server.listeners.delete(listener);
    },
    Native: FakeNotification,
    ...(organizationId ? { organizationId } : {}),
    open: (threadId, workspace) => {
      opened.push(threadId);
      workspaces.push(workspace);
    },
    openEvent: (event) => openedEvents.push(event),
    openBrief: (briefId) => openedBriefs.push(briefId),
    deviceId: 'desktop-main-1',
    setTimer: (fn) => timers.push(fn),
    now: () => NOW,
    platform,
  });
  const flush = async () => {
    await notifier.sync();
    await new Promise((resolve) => setTimeout(resolve, 0));
    while (timers.length) timers.shift()!();
    await new Promise((resolve) => setTimeout(resolve, 0));
  };
  return {
    server,
    notifier,
    shown,
    clicks,
    opened,
    openedEvents,
    openedBriefs,
    workspaces,
    flush,
  };
}

describe('desktop notifier', () => {
  it('shows a new row after the claim delay, and a click opens its thread', async () => {
    const { server, shown, clicks, opened, flush, notifier } = setup();
    await flush();
    server.push('notification', row('ntf_1'));
    await flush();
    expect(shown).toEqual([{ title: 'Ana', body: 'Lunch?' }]);
    clicks[0]!();
    expect(opened).toEqual(['thr_01jbx0000000000000000000a0']);
    notifier.stop();
  });

  it('a click opens the thread in the workspace the notification was read from', async () => {
    const team = 'org_01jbx0000000000000000000t1';
    const { server, clicks, opened, workspaces, flush, notifier } = setup(
      fakeServer(),
      'darwin',
      team,
    );
    await flush();
    server.push('notification', row('ntf_1'));
    await flush();
    clicks[0]!();
    expect(opened).toEqual(['thr_01jbx0000000000000000000a0']);
    expect(workspaces).toEqual([team]);
    notifier.stop();
  });

  it('shows an event reminder, and a click opens the event instead of a thread', async () => {
    const { server, shown, clicks, opened, openedEvents, flush, notifier } = setup();
    await flush();
    server.push(
      'notification',
      row('ntf_ev', {
        data: {
          kind: 'event_reminder',
          // A moved occurrence: its own row (…a1), keyed by the series (…a0).
          eventId: 'cev_01jbx0000000000000000000a1',
          instanceKey: 'cev_01jbx0000000000000000000a0:2026-11-05T09:00:00Z',
          summary: 'Planning',
          startsAt: new Date(NOW + 10 * 60_000).toISOString(),
          date: '2026-11-03',
        },
      }),
    );
    await flush();
    expect(shown).toEqual([{ title: 'Planning', body: 'Starts in 10 min' }]);
    clicks[0]!();
    expect(openedEvents).toEqual([
      { instanceKey: 'cev_01jbx0000000000000000000a0:2026-11-05T09:00:00Z', date: '2026-11-03' },
    ]);
    expect(opened).toEqual([]);
    notifier.stop();
  });

  it('a brief notification click opens that brief, an ai_notify click opens its thread', async () => {
    const { server, clicks, opened, openedBriefs, flush, notifier } = setup();
    await flush();
    const briefId = 'brf_01jbx0000000000000000000b0';
    server.push('notification', row('ntf_b', { data: { kind: 'ai_brief', briefId } }));
    server.push(
      'notification',
      row('ntf_n', {
        data: {
          kind: 'ai_notify',
          ruleId: 'rul_01jbx0000000000000000000c0',
          mailboxId: null,
          threadId: 'thr_01jbx0000000000000000000a0',
          text: 'Hello',
        },
      }),
    );
    server.push(
      'notification',
      row('ntf_n2', {
        data: {
          kind: 'ai_notify',
          ruleId: 'rul_01jbx0000000000000000000c0',
          mailboxId: null,
          threadId: null,
          text: 'No thread',
        },
      }),
    );
    await flush();
    expect(clicks).toHaveLength(3);
    clicks[0]!();
    expect(openedBriefs).toEqual([briefId]);
    expect(opened).toEqual([]);
    clicks[1]!();
    expect(opened).toEqual(['thr_01jbx0000000000000000000a0']);
    clicks[2]!();
    expect(opened).toEqual(['thr_01jbx0000000000000000000a0', null]);
    expect(openedBriefs).toEqual([briefId]);
    notifier.stop();
  });

  it('stays quiet when a web tab claimed the row first', async () => {
    const { server, shown, flush } = setup();
    await flush();
    server.claimElsewhere(ntf('ntf_2'));
    server.push('notification', row('ntf_2'));
    await flush();
    expect(shown).toEqual([]);
  });

  it('never shows rows that existed before it connected', async () => {
    const server = fakeServer();
    server.snapshotRows = [row('ntf_old')];
    const { shown, flush } = setup(server);
    await flush();
    expect(shown).toEqual([]);
  });

  it('follows the notifications setting: off, and without content', async () => {
    const { server, shown, flush } = setup();
    await flush();
    server.push('user_setting', { key: 'notifications', value: { enabled: false } });
    server.push('notification', row('ntf_3'));
    await flush();
    expect(shown).toEqual([]);
    server.push('user_setting', {
      key: 'notifications',
      value: { enabled: true, showContent: false },
    });
    server.push('notification', row('ntf_4'));
    await flush();
    expect(shown).toEqual([{ title: 'New mail', body: '' }]);
  });
});

describe('native notification text', () => {
  it('escapes markup on Linux and strips control and bidi characters everywhere', async () => {
    const { server, shown, flush } = setup(fakeServer(), 'linux');
    await flush();
    server.push(
      'notification',
      row('ntf_markup', {
        data: {
          kind: 'new_mail',
          mailboxId: 'mbx_01jbx0000000000000000000a0',
          threadId: 'thr_01jbx0000000000000000000a0',
          senderName: '<a href="https://evil.example">Bank</a>',
          subject: '<img src="https://evil.example/x.png"> \u202eRe: & more',
        },
      }),
    );
    await flush();
    expect(shown).toEqual([
      {
        title: '&lt;a href="https://evil.example"&gt;Bank&lt;/a&gt;',
        body: '&lt;img src="https://evil.example/x.png"&gt; Re: &amp; more',
      },
    ]);
  });

  it('leaves macOS and Windows text unescaped but capped', () => {
    expect(nativeText('<b>Hi</b>', 100, 'darwin')).toBe('<b>Hi</b>');
    expect(nativeText('x'.repeat(400), 300, 'win32')).toHaveLength(300);
  });
});
