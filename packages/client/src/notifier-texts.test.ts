// SPDX-License-Identifier: AGPL-3.0-only

import {
  BuiltInNotificationData,
  NotificationData,
  type Notification,
  type NotificationData as Data,
} from '@cophrase/contracts';

import { afterEach, describe, expect, it } from 'vitest';
import {
  BUILT_IN_NOTIFICATION_KINDS,
  describeNotification,
  isBuiltInNotificationKind,
  Notifier,
  notificationText,
  registerNotificationTexts,
  resetNotificationTexts,
  type ExtraNotificationTexts,
  type ShownNotification,
} from './notifier.ts';

const NOW = Date.parse('2026-11-03T12:00:00Z');

/** Data of a kind this build does not know. */
const unknownKind: Data = { kind: 'reports.ready', reportId: 'r1' };

const extra: ExtraNotificationTexts = {
  notifications: {
    'reports.ready': (data) => ({
      title: 'Report ready',
      body: String((data as { reportId: string }).reportId),
      threadId: null,
    }),
    new_mail: () => ({ title: 'Overridden', body: '', threadId: null }),
    'reports.hidden': () => null,
  },
  aiPauseReasons: {
    report_limit: () => ({ title: 'Reports paused', body: 'The report limit was reached.' }),
    daily_ceiling: () => ({ title: 'Overridden', body: '' }),
  },
};

describe('describeNotification', () => {
  it('reads a built-in kind as notificationText does, over any extra text', () => {
    const data: Data = { kind: 'check_in', count: 2, checkpoint: 'c1' };
    expect(describeNotification(data, true, NOW, extra)).toEqual(notificationText(data, true, NOW));
    const mail: Data = {
      kind: 'new_mail',
      mailboxId: 'mbx_01jbx0000000000000000000a0',
      threadId: 'thr_01jbx0000000000000000000a0',
      senderName: 'Ana',
      subject: 'Lunch?',
    };
    expect(describeNotification(mail, true, NOW, extra)?.title).toBe('Ana');
  });

  it('reads an unknown kind from the extra texts', () => {
    expect(describeNotification(unknownKind, true, NOW, extra)).toEqual({
      title: 'Report ready',
      body: 'r1',
      threadId: null,
    });
  });

  it('gives an added text the content preference and the time', () => {
    const seen: unknown[] = [];
    const texts: ExtraNotificationTexts = {
      notifications: {
        'reports.ready': (_data, context) => {
          seen.push(context);
          return { title: 'Report ready', body: context.showContent ? 'r1' : '', threadId: null };
        },
      },
    };
    expect(describeNotification(unknownKind, false, NOW, texts)?.body).toBe('');
    expect(seen).toEqual([{ showContent: false, now: NOW }]);
  });

  it('shows nothing for an unknown kind with no text, or text that is null', () => {
    expect(describeNotification(unknownKind, true, NOW)).toBeNull();
    expect(describeNotification(unknownKind, true, NOW, {})).toBeNull();
    const hidden = { kind: 'reports.hidden' } as unknown as Data;
    expect(describeNotification(hidden, true, NOW, extra)).toBeNull();
  });

  it('reads an AI pause reason from the extra texts, over the built-in text', () => {
    const unknown = { kind: 'ai_paused', reason: 'report_limit' } as unknown as Data;
    expect(describeNotification(unknown, true, NOW, extra)).toEqual({
      title: 'Reports paused',
      body: 'The report limit was reached.',
      threadId: null,
    });
    const known: Data = { kind: 'ai_paused', reason: 'daily_ceiling' };
    expect(describeNotification(known, true, NOW, extra)).toEqual({
      title: 'Overridden',
      body: '',
      threadId: null,
    });
    expect(describeNotification(known, true, NOW)).toEqual(notificationText(known, true, NOW));
  });

  it('words an AI pause reason with no text anywhere generically', () => {
    const unknown = { kind: 'ai_paused', reason: 'sample_limit' } as unknown as Data;
    expect(describeNotification(unknown, true, NOW)).toEqual({
      title: 'AI is paused',
      body: 'Some AI work stopped for now. Check AI settings for more.',
      threadId: null,
    });
  });

  it('falls back as without the text when an added text throws', () => {
    const throwing: ExtraNotificationTexts = {
      notifications: {
        'reports.ready': () => {
          throw new Error('broken text');
        },
      },
      aiPauseReasons: {
        report_limit: () => {
          throw new Error('broken text');
        },
      },
    };
    expect(describeNotification(unknownKind, true, NOW, throwing)).toBeNull();
    const pause = { kind: 'ai_paused', reason: 'report_limit' } as unknown as Data;
    expect(describeNotification(pause, true, NOW, throwing)).toEqual(
      notificationText(pause, true, NOW),
    );
  });

  it('has text of its own for each built-in kind, all of them kinds the contract lists', () => {
    const listed = new Set<string>(
      BuiltInNotificationData.options.map((option) => option.shape.kind.value),
    );
    for (const kind of BUILT_IN_NOTIFICATION_KINDS) {
      expect(listed.has(kind), kind).toBe(true);
      expect(isBuiltInNotificationKind(kind), kind).toBe(true);
    }
    expect(isBuiltInNotificationKind('reports.ready')).toBe(false);
  });

  it('parses a kind a module adds, and refuses a malformed kind', () => {
    expect(NotificationData.parse(unknownKind)).toEqual(unknownKind);
    expect(NotificationData.safeParse({ kind: 'report_ready' }).success).toBe(false);
    expect(NotificationData.safeParse({ kind: 'Reports.Ready' }).success).toBe(false);
    expect(NotificationData.safeParse({ kind: 'new_mail' }).success).toBe(false);
  });

  it('leaves out a listed kind with no text of its own and none added', () => {
    const textless = BuiltInNotificationData.options
      .map((option) => option.shape.kind.value as string)
      .filter((kind) => !isBuiltInNotificationKind(kind));
    for (const kind of textless) {
      expect(describeNotification({ kind } as unknown as Data, true, NOW), kind).toBeNull();
    }
  });
});

describe('Notifier with extra texts', () => {
  afterEach(() => resetNotificationTexts());

  function row(data: unknown): Notification {
    return {
      id: 'ntf_01jbx0000000000000000000a0',
      userId: 'usr_01jbx0000000000000000000a0',
      data,
      claimedBy: null,
      dismissedAt: null,
      createdAt: new Date(NOW - 1000).toISOString(),
      revision: 1,
    } as Notification;
  }

  async function shown(data: unknown, texts?: ExtraNotificationTexts) {
    return shownBatch([row(data)], texts);
  }

  async function shownBatch(rows: Notification[], texts?: ExtraNotificationTexts) {
    const out: ShownNotification[] = [];
    const notifier = new Notifier({
      deviceId: 'd',
      delayMs: 0,
      claim: (ids) => Promise.resolve(ids),
      show: (n) => out.push(n),
      now: () => NOW,
      ...(texts ? { texts } : {}),
    });
    notifier.offer(rows);
    await new Promise((resolve) => setTimeout(resolve, 0));
    return out;
  }

  it('shows an unknown kind only when a text is given', async () => {
    expect(await shown(unknownKind)).toEqual([]);
    expect(await shown(unknownKind, extra)).toMatchObject([{ title: 'Report ready' }]);
  });

  it('shows the rest of a batch when one added text throws', async () => {
    const texts: ExtraNotificationTexts = {
      notifications: {
        ...extra.notifications,
        broken_kind: () => {
          throw new Error('broken text');
        },
      },
    };
    const broken = { ...row({ kind: 'broken_kind' }), id: 'ntf_01jbx0000000000000000000a1' };
    const ready = { ...row(unknownKind), id: 'ntf_01jbx0000000000000000000a2' };
    expect(await shownBatch([broken as Notification, ready as Notification], texts)).toMatchObject([
      { id: 'ntf_01jbx0000000000000000000a2', title: 'Report ready' },
    ]);
  });

  it('reads texts registered for the process, after its own', async () => {
    registerNotificationTexts({
      aiPauseReasons: {
        sample_limit: () => ({ title: 'Sample paused', body: 'Registered.' }),
        report_limit: () => ({ title: 'Registered', body: '' }),
      },
    });
    expect(await shown({ kind: 'ai_paused', reason: 'sample_limit' })).toMatchObject([
      { title: 'Sample paused', body: 'Registered.' },
    ]);
    expect(await shown({ kind: 'ai_paused', reason: 'report_limit' }, extra)).toMatchObject([
      { title: 'Reports paused' },
    ]);
  });
});
