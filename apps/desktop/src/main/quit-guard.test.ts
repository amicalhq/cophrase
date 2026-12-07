// SPDX-License-Identifier: AGPL-3.0-only

// The quit warning against a fake embedded server.
import type { Draft, TransportRequest, TransportResponse } from '@cophrase/contracts';
import { describe, expect, it } from 'vitest';
import {
  PendingWorkRegistry,
  createQuitGuard,
  pendingSends,
  pendingWorkRegistry,
  quitWarningText,
  registerPendingWork,
  type PendingSends,
  type PendingWorkSource,
  type QuitPending,
} from './quit-guard.ts';

const NOW = Date.parse('2026-11-04T12:00:00Z');
const USER = 'usr_01h0000000000000000000000a';
let seq = 0;

function draft(state: Draft['state'], sendAt: number | null, scheduled = false): Draft {
  seq += 1;
  return {
    id: `drf_01h00000000000000000000${String(seq).padStart(3, '0')}`,
    userId: USER,
    mailboxId: 'mbx_01h0000000000000000000000a',
    kind: 'new',
    createdBy: 'user',
    aliasId: null,
    from: null,
    to: [{ email: 'alice@example.test' }],
    cc: [],
    bcc: [],
    subject: 'Plans',
    snippet: '',
    parent: null,
    quote: null,
    threadId: null,
    signatureId: null,
    attachments: [],
    state,
    sendAt: sendAt === null ? null : new Date(sendAt).toISOString(),
    scheduled,
    remindAt: null,
    failure: null,
    sentAt: null,
    providerSync: 'synced',
    notice: null,
    noticeCode: null,
    editedRevision: 0,
    createdAt: new Date(NOW).toISOString(),
    updatedAt: new Date(NOW).toISOString(),
    revision: 1,
  };
}

/**
 * Where the server runs, as `/v1/capabilities` says (none: the read fails, which counts as the
 * built-in server).
 */
type Runs = { deployment: 'embedded' | 'remote'; whileAppClosed: boolean } | null;

function server(drafts: Draft[], status = 200, mode: Runs = null) {
  return (request: TransportRequest): Promise<TransportResponse> => {
    if (request.path === '/v1/capabilities') {
      if (!mode) {
        return Promise.resolve({
          status: 500,
          headers: {},
          body: { code: 'internal', message: 'x' },
        });
      }
      return Promise.resolve({
        status,
        headers: {},
        body: {
          apiVersion: 1,
          minClientVersion: 1,
          deployment: mode.deployment,
          capabilities: {
            mail: { version: 1 },
            scheduledSend: { version: 1, whileAppClosed: mode.whileAppClosed },
          },
          features: {},
        },
      });
    }
    if (request.path === '/v1/session') {
      return Promise.resolve({
        status,
        headers: {},
        body: {
          user: { id: USER, email: 'me@example.test', name: 'Me' },
          organization: { id: 'org_01h0000000000000000000000a', name: 'Me', slug: 'me' },
          scopes: [],
        },
      });
    }
    return Promise.resolve({
      status,
      headers: {},
      body: {
        rows: drafts.map((d) => ({ entityId: d.id, revision: d.revision, data: d })),
        hasMore: false,
        watermark: '1',
      },
    });
  };
}

describe('quit guard', () => {
  it('counts queued and sending drafts and scheduled ones due within 24 hours', () => {
    const pending = pendingSends(
      [
        draft('queued', NOW + 5_000),
        draft('sending', NOW - 1_000),
        draft('queued', NOW + 23 * 3_600_000, true),
        draft('queued', NOW + 25 * 3_600_000, true),
        draft('editing', null),
        draft('failed', null),
        draft('sent', null),
      ],
      NOW,
    );
    expect(pending).toEqual({ count: 3, nextAt: new Date(NOW - 1_000) });
    expect(pendingSends([draft('editing', null)], NOW)).toEqual({ count: 0, nextAt: null });
  });

  it('asks only when sends wait, and quits on the answer', async () => {
    const asked: PendingSends[] = [];
    const guard = (drafts: Draft[], answer: boolean) =>
      createQuitGuard({
        request: server(drafts),
        confirm: (pending) => {
          asked.push(pending);
          return Promise.resolve(answer);
        },
        now: () => NOW,
      });
    expect(await guard([draft('editing', null)], false).mayQuit()).toBe(true);
    expect(asked).toHaveLength(0);
    expect(await guard([draft('queued', NOW + 5_000)], false).mayQuit()).toBe(false);
    expect(await guard([draft('queued', NOW + 5_000)], true).mayQuit()).toBe(true);
    expect(asked.map((p) => p.count)).toEqual([1, 1]);
  });

  it('warns about sends only on the built-in server, not when the server sends with the app closed', async () => {
    const asked: QuitPending[] = [];
    const registry = new PendingWorkRegistry();
    registry.register({
      id: 'calendar',
      builtInOnly: true,
      read: () => Promise.resolve({ source: 'calendar', count: 2, message: 'm', detail: 'd' }),
    });
    registry.register({
      id: 'uploads',
      read: () => Promise.resolve({ source: 'uploads', count: 1, message: 'o', detail: 'd' }),
    });
    const guard = (mode: Runs, sources = registry) =>
      createQuitGuard({
        request: server([draft('queued', NOW + 5_000)], 200, mode),
        confirm: (pending) => {
          asked.push(pending);
          return Promise.resolve(false);
        },
        now: () => NOW,
        registry: sources,
      });
    // The built-in server, and capabilities that cannot be read: sends and every source.
    for (const mode of [{ deployment: 'embedded', whileAppClosed: false } as const, null]) {
      expect(await guard(mode).mayQuit()).toBe(false);
      expect(asked.at(-1)).toMatchObject({
        count: 1,
        other: [{ source: 'calendar' }, { source: 'uploads' }],
      });
    }
    // A server that keeps running after the app quits: its sends and calendar changes go on;
    // other work still asks.
    expect(await guard({ deployment: 'remote', whileAppClosed: true }).mayQuit()).toBe(false);
    expect(asked.at(-1)).toEqual({
      count: 0,
      nextAt: null,
      other: [expect.objectContaining({ source: 'uploads' })],
    });
    // With nothing else pending, a quit goes ahead without asking.
    const calendarOnly = new PendingWorkRegistry();
    calendarOnly.register(registry.sources[0]!);
    const before = asked.length;
    expect(
      await guard({ deployment: 'remote', whileAppClosed: true }, calendarOnly).mayQuit(),
    ).toBe(true);
    expect(asked).toHaveLength(before);
  });

  it('never holds a quit up when the server fails or is slow', async () => {
    const confirm = () => Promise.resolve(false);
    expect(
      await createQuitGuard({ request: server([draft('queued', NOW)], 500), confirm }).mayQuit(),
    ).toBe(true);
    const slow = createQuitGuard({
      request: () => new Promise(() => {}),
      confirm,
      timeoutMs: 10,
    });
    expect(await slow.mayQuit()).toBe(true);
  });

  it('asks about registered pending work besides sends, and tolerates failing sources', async () => {
    const registry = new PendingWorkRegistry();
    const calendar = (count: number): PendingWorkSource => ({
      id: 'calendar',
      read: (request, now) => {
        expect(typeof request).toBe('function');
        expect(now).toBe(NOW);
        return Promise.resolve({
          source: 'calendar',
          count,
          message: `${count} calendar changes have not been saved yet`,
          detail: 'They are saved the next time you open CoPhrase.',
        });
      },
    });
    const asked: QuitPending[] = [];
    const guard = (drafts: Draft[]) =>
      createQuitGuard({
        request: server(drafts),
        confirm: (pending) => {
          asked.push(pending);
          return Promise.resolve(false);
        },
        now: () => NOW,
        registry,
      });
    // Nothing registered, nothing queued.
    expect(await guard([]).mayQuit()).toBe(true);
    // A source with nothing pending does not ask.
    const removeEmpty = registry.register(calendar(0));
    expect(await guard([]).mayQuit()).toBe(true);
    // A later source with the same id replaces it; the old remover no longer removes it.
    registry.register(calendar(2));
    removeEmpty();
    expect(registry.sources).toHaveLength(1);
    expect(await guard([]).mayQuit()).toBe(false);
    expect(asked.at(-1)).toMatchObject({ count: 0, other: [{ source: 'calendar', count: 2 }] });
    // A failing or never-answering source counts as nothing; sends still ask.
    registry.register({ id: 'broken', read: () => Promise.reject(new Error('no')) });
    expect(await guard([draft('queued', NOW + 5_000)]).mayQuit()).toBe(false);
    expect(asked.at(-1)).toMatchObject({ count: 1, other: [{ source: 'calendar' }] });
    // A hung source misses the deadline alone: the queued send still asks, with the
    // sources that did answer.
    registry.register({ id: 'slow', read: () => new Promise(() => {}) });
    const slowAsked: QuitPending[] = [];
    const slow = createQuitGuard({
      request: server([draft('queued', NOW)]),
      confirm: (pending) => {
        slowAsked.push(pending);
        return Promise.resolve(false);
      },
      timeoutMs: 10,
      now: () => NOW,
      registry,
    });
    expect(await slow.mayQuit()).toBe(false);
    expect(slowAsked).toHaveLength(1);
    expect(slowAsked[0]).toMatchObject({ count: 1, other: [{ source: 'calendar' }] });
  });

  it('counts a source that throws synchronously as nothing pending', async () => {
    const registry = new PendingWorkRegistry();
    registry.register({
      id: 'calendar',
      read: () => {
        throw new Error('not ready');
      },
    });
    const asked: QuitPending[] = [];
    const guard = createQuitGuard({
      request: server([draft('queued', NOW + 5_000)]),
      confirm: (pending) => {
        asked.push(pending);
        return Promise.resolve(false);
      },
      now: () => NOW,
      registry,
    });
    expect(await guard.mayQuit()).toBe(false);
    expect(asked[0]).toMatchObject({ count: 1, other: [] });
  });

  it('uses the app registry by default', async () => {
    const remove = registerPendingWork({
      id: 'calendar',
      read: () => Promise.resolve({ source: 'calendar', count: 1, message: 'm', detail: 'd' }),
    });
    try {
      expect(pendingWorkRegistry.sources.map((s) => s.id)).toEqual(['calendar']);
      const guard = createQuitGuard({ request: server([]), confirm: () => Promise.resolve(false) });
      expect(await guard.mayQuit()).toBe(false);
    } finally {
      remove();
    }
    expect(pendingWorkRegistry.sources).toHaveLength(0);
  });

  it('words a warning for other work alone, and for both', () => {
    const work = {
      source: 'calendar',
      count: 2,
      message: '2 calendar changes have not been saved yet',
      detail: 'They are saved the next time you open CoPhrase.',
    };
    expect(quitWarningText({ count: 0, nextAt: null, other: [work] })).toEqual({
      message: work.message,
      detail: work.detail,
    });
    const both = quitWarningText({ count: 1, nextAt: null, other: [work] });
    expect(both.message).toBe('Some of your changes have not finished yet');
    expect(both.detail).toContain('1 message has not been sent yet.');
    expect(both.detail).toContain(`${work.message}. ${work.detail}`);
  });

  it('words the warning by count', () => {
    expect(quitWarningText({ count: 1, nextAt: null }).message).toBe(
      '1 message has not been sent yet',
    );
    expect(quitWarningText({ count: 3, nextAt: null }).message).toBe(
      '3 messages have not been sent yet',
    );
  });
});
