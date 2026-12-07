// SPDX-License-Identifier: AGPL-3.0-only

import type { Notification } from '@cophrase/contracts';
import { newId, type Id } from '@cophrase/ids';
import { describe, expect, it } from 'vitest';
import {
  DESKTOP_CLAIM_DELAY_MS,
  notificationText,
  Notifier,
  parseDockTarget,
  parseEventTarget,
  startsText,
  type ShownNotification,
} from './notifier.ts';

const NOW = Date.parse('2026-11-03T12:00:00Z');

function row(id: string, overrides: Partial<Notification> = {}): Notification {
  return {
    id: id as Id<'ntf'>,
    userId: 'usr_01jbx0000000000000000000a0',
    data: {
      kind: 'new_mail',
      mailboxId: 'mbx_01jbx0000000000000000000a0',
      threadId: 'thr_01jbx0000000000000000000a0',
      senderName: 'Ana',
      subject: 'Lunch?',
    },
    claimedBy: null,
    dismissedAt: null,
    createdAt: new Date(NOW - 1000).toISOString(),
    revision: 1,
    ...overrides,
  };
}

/** The server's first-claim-wins rule. */
function server() {
  const owner = new Map<string, string>();
  return (device: string) => (ids: Id<'ntf'>[]) =>
    Promise.resolve(
      ids.filter((id) => {
        if (!owner.has(id)) owner.set(id, device);
        return owner.get(id) === device;
      }),
    );
}

describe('Notifier', () => {
  it('shows each row on one device: a focused web tab claims before the desktop', async () => {
    const claim = server();
    const timers: (() => void)[] = [];
    const shown: Record<string, ShownNotification[]> = { web: [], desktop: [] };
    const desktop = new Notifier({
      deviceId: 'desktop',
      delayMs: DESKTOP_CLAIM_DELAY_MS,
      claim: claim('desktop'),
      show: (n) => shown.desktop!.push(n),
      now: () => NOW,
      setTimer: (fn) => timers.push(fn),
    });
    const web = new Notifier({
      deviceId: 'web',
      delayMs: 0,
      claim: claim('web'),
      show: (n) => shown.web!.push(n),
      now: () => NOW,
    });
    const rows = [row('ntf_1'), row('ntf_2')];
    desktop.offer(rows);
    web.offer(rows);
    await new Promise((resolve) => setTimeout(resolve, 0));
    timers.forEach((fn) => fn());
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(shown.web!.map((n) => n.id)).toEqual(['ntf_1', 'ntf_2']);
    expect(shown.desktop).toEqual([]);
  });

  it('the desktop notifies when no tab claims (windows closed or unfocused)', async () => {
    const claim = server();
    const timers: (() => void)[] = [];
    const shown: ShownNotification[] = [];
    const desktop = new Notifier({
      deviceId: 'desktop',
      delayMs: DESKTOP_CLAIM_DELAY_MS,
      claim: claim('desktop'),
      show: (n) => shown.push(n),
      now: () => NOW,
      setTimer: (fn) => timers.push(fn),
    });
    const unfocused = new Notifier({
      deviceId: 'web',
      delayMs: 0,
      claim: claim('web'),
      show: () => {},
      canClaim: () => false,
      now: () => NOW,
    });
    unfocused.offer([row('ntf_1')]);
    desktop.offer([row('ntf_1')]);
    timers.forEach((fn) => fn());
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(shown.map((n) => [n.title, n.body])).toEqual([['Ana', 'Lunch?']]);
  });

  it('skips claimed, dismissed, old and already offered rows', async () => {
    const claimed: Id<'ntf'>[][] = [];
    const notifier = new Notifier({
      deviceId: 'web',
      delayMs: 0,
      claim: (ids) => (claimed.push(ids), Promise.resolve(ids)),
      show: () => {},
      now: () => NOW,
    });
    notifier.offer([
      row('ntf_a', { claimedBy: 'other' }),
      row('ntf_b', { dismissedAt: new Date(NOW).toISOString() }),
      row('ntf_c', { createdAt: new Date(NOW - 10 * 60_000).toISOString() }),
      row('ntf_d'),
    ]);
    notifier.offer([row('ntf_d')]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(claimed).toEqual([['ntf_d']]);
  });

  it('hides sender and subject when content is off', () => {
    expect(notificationText(row('x').data, false)).toEqual({
      title: 'New mail',
      body: '',
      threadId: 'thr_01jbx0000000000000000000a0',
    });
  });

  it('shows an automation notify step as plain text on its thread, hidden without content', () => {
    const data = {
      kind: 'ai_notify' as const,
      ruleId: 'rul_01jbx0000000000000000000a0' as const,
      mailboxId: 'mbx_01jbx0000000000000000000a0' as const,
      threadId: 'thr_01jbx0000000000000000000a0' as const,
      text: 'Big client wrote',
    };
    expect(notificationText(data, true)).toEqual({
      title: 'From an automation',
      body: 'Big client wrote',
      threadId: data.threadId,
    });
    expect(notificationText(data, false)!.body).toBe('');
  });

  it('words the AI notices briefly, with no mail content and a brief to open', () => {
    const reasons = [
      'daily_ceiling',
      'provider_auth',
      'provider_unreachable',
      'sample_limit',
    ] as const;
    const bodies = reasons.map(
      (reason) => notificationText({ kind: 'ai_paused', reason }, false)!.body,
    );
    expect(new Set(bodies).size).toBe(4);
    expect(bodies[0]).toBe('Today’s AI limit was reached. It resumes at midnight.');
    const brief = notificationText(
      { kind: 'ai_brief', briefId: 'brf_01jbx0000000000000000000a0' },
      false,
    );
    expect(brief).toEqual({
      title: 'Your brief is ready',
      body: '',
      threadId: null,
      brief: { briefId: 'brf_01jbx0000000000000000000a0' },
    });
    expect(notificationText({ kind: 'ai_proposals', count: 3 }, false)!.body).toBe(
      '3 suggestions are waiting for you',
    );
    const paused = notificationText(
      {
        kind: 'automation_paused',
        ruleId: 'rul_01jbx0000000000000000000a0',
        reason: 'hourly_cap',
      },
      false,
    );
    expect(paused!.body).toBe('It reached its hourly limit. Resume it in Automations.');
    // A skill's output delivered as a notification carries mail-derived text: hidden without content.
    const notify = {
      kind: 'ai_notify' as const,
      ruleId: 'rul_01jbx0000000000000000000a0' as const,
      mailboxId: null,
      threadId: null,
      text: 'Summary of your inbox',
    };
    expect(notificationText(notify, false)).toEqual({
      title: 'From an automation',
      body: '',
      threadId: null,
    });
  });

  it('says what to fix when Done found no Archive folder', () => {
    const data = {
      kind: 'write_failed',
      commandId: newId('cmd'),
      mailboxId: newId('mbx'),
      count: 2,
      code: 'no_archive_folder',
    } as const;
    const shown = notificationText(data, false)!;
    expect(shown.title).toBe('Done needs an Archive folder');
    expect(shown.body).toContain('Create a folder named Archive');
    // Other write failures keep their wording.
    expect(notificationText({ ...data, code: 'missing_target' }, false)!.title).toBe(
      'A change couldn’t be saved',
    );
  });

  it('words an event reminder by how soon it starts and carries the event to open', () => {
    const eventId = 'cev_01jbx0000000000000000000a0' as const;
    const instanceKey = `${eventId}:2026-11-03T12:10:00Z`;
    const data = {
      kind: 'event_reminder' as const,
      eventId,
      instanceKey,
      summary: 'Planning',
      startsAt: new Date(NOW + 10 * 60_000).toISOString(),
      date: '2026-11-03',
    };
    expect(notificationText(data, true, NOW)).toEqual({
      title: 'Planning',
      body: 'Starts in 10 min',
      threadId: null,
      event: { instanceKey, date: '2026-11-03' },
    });
    // Without content the title is generic; the open target stays.
    expect(notificationText(data, false, NOW)!.title).toBe('Upcoming event');
    expect(notificationText(data, false, NOW)!.event).toEqual({ instanceKey, date: '2026-11-03' });
    // Data without a date falls back to the start's UTC date.
    const { date: _date, ...old } = data;
    expect(notificationText(old, true, NOW)!.event?.date).toBe('2026-11-03');
  });

  it('validates the click target by key format, so a moved occurrence (series id) opens', () => {
    const series = 'cev_01jbx0000000000000000000a0';
    expect(
      parseEventTarget({ instanceKey: `${series}:2026-11-05T09:00:00Z`, date: '2026-11-05' }),
    ).toEqual({ instanceKey: `${series}:2026-11-05T09:00:00Z`, date: '2026-11-05' });
    expect(parseEventTarget({ instanceKey: 'nope', date: '2026-11-05' })).toBeNull();
    expect(parseEventTarget({ instanceKey: series, date: '5 Nov' })).toBeNull();
  });

  it('says how long ago a missed reminder started, and rounds far ones', () => {
    const at = (offsetMinutes: number) => new Date(NOW + offsetMinutes * 60_000).toISOString();
    expect(startsText(at(0), NOW)).toBe('Starting now');
    expect(startsText(at(-4), NOW)).toBe('Started 4 min ago');
    expect(startsText(at(90), NOW)).toBe('Starts in 2 h');
    expect(startsText(at(24 * 60), NOW)).toBe('Starts in 1 day');
    expect(startsText(at(3 * 24 * 60), NOW)).toBe('Starts in 3 days');
  });

  it('opens the AI dock on approvals or suggestions', () => {
    expect(
      notificationText({ kind: 'ai_approval', runId: 'run_01jbx0000000000000000000a0' }, true)!
        .dock,
    ).toBe('approvals');
    expect(notificationText({ kind: 'ai_proposals', count: 2 }, true)!.dock).toBe('suggestions');
    expect(parseDockTarget('approvals')).toBe('approvals');
    expect(parseDockTarget('settings')).toBeNull();
  });
});
