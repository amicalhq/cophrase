// SPDX-License-Identifier: AGPL-3.0-only

// User-addressed server events (`ai_chat` deltas): delivered only to that user's subscribers, in
// the hub and through the in-process dispatcher in the desktop app. Unaddressed events still reach everyone in the organization.
import type { ServerEvent } from '@cophrase/contracts';
import { createTestPglite } from '@cophrase/db/testing';
import { newId, type Id } from '@cophrase/ids';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bootServer, type BootedServer } from '../src/boot.ts';
import { createInProcessDispatcher } from '../src/dispatcher.ts';
import { createEventHub, eventRecipient, MAX_AI_REPLAY_EVENTS } from '../src/events.ts';
import { replaysAiChat } from '../src/server.ts';
import { DEMO_MODULES, testConfig } from './helpers.ts';

const chat = (userId: Id<'usr'>, seq = 0): ServerEvent => ({
  type: 'ai_chat',
  userId,
  runId: newId('run'),
  seq,
  chunk: { type: 'text-delta', id: 't1', delta: 'hi' },
});

describe('event hub addressing', () => {
  it('delivers ai_chat only to its user and unaddressed events to everyone', () => {
    const hub = createEventHub();
    const org = newId('org');
    const ada = newId('usr');
    const bob = newId('usr');
    const got = {
      ada: [] as ServerEvent[],
      bob: [] as ServerEvent[],
      anonymous: [] as ServerEvent[],
    };
    hub.subscribe(org, (event) => got.ada.push(event), { userId: ada });
    hub.subscribe(org, (event) => got.bob.push(event), { userId: bob });
    hub.subscribe(org, (event) => got.anonymous.push(event));
    hub.subscribe(
      newId('org'),
      () => {
        throw new Error('another organization must see nothing');
      },
      { userId: ada },
    );

    hub.publish(org, chat(ada));
    hub.publish(org, { type: 'capabilities' });
    hub.publish(org, { type: 'capabilities' }, { userId: bob });

    expect(got.ada.map((event) => event.type)).toEqual(['ai_chat', 'capabilities']);
    expect(got.bob.map((event) => event.type)).toEqual(['capabilities', 'capabilities']);
    // A subscriber that names no user gets no addressed event (fails closed).
    expect(got.anonymous.map((event) => event.type)).toEqual(['capabilities']);
    hub.close();
  });

  it('refuses to address an ai_chat event to anyone but its own user', () => {
    const ada = newId('usr');
    expect(eventRecipient(chat(ada))).toBe(ada);
    expect(eventRecipient(chat(ada), { userId: ada })).toBe(ada);
    expect(() => eventRecipient(chat(ada), { userId: newId('usr') })).toThrow(/own user/);
    expect(eventRecipient({ type: 'capabilities' })).toBeUndefined();
  });
});

describe('ai_chat replay buffer', () => {
  it("keeps each user's recent ai_chat events per organization, in order", () => {
    let now = 0;
    const hub = createEventHub({ aiReplayMs: 1000, now: () => now });
    const org = newId('org');
    const other = newId('org');
    const ada = newId('usr');
    const bob = newId('usr');
    const first = chat(ada, 0);
    const second = chat(ada, 1);
    hub.publish(org, first);
    hub.publish(org, chat(bob, 0));
    hub.publish(other, chat(ada, 0));
    hub.publish(org, { type: 'capabilities' });
    now = 500;
    hub.publish(org, second);
    // Recorded with no subscriber at all (the client was reconnecting).
    expect(hub.recentAiChat(org, ada)).toEqual([first, second]);
    expect(hub.recentAiChat(org, bob)).toHaveLength(1);
    expect(hub.recentAiChat(newId('org'), ada)).toEqual([]);
    // Older than the window: gone.
    now = 1200;
    expect(hub.recentAiChat(org, ada)).toEqual([second]);
    now = 5000;
    expect(hub.recentAiChat(org, ada)).toEqual([]);
    hub.close();
  });

  it('keeps at most MAX_AI_REPLAY_EVENTS per user, dropping the oldest', () => {
    const hub = createEventHub();
    const org = newId('org');
    const ada = newId('usr');
    for (let seq = 0; seq < MAX_AI_REPLAY_EVENTS + 5; seq += 1) hub.publish(org, chat(ada, seq));
    const kept = hub.recentAiChat(org, ada);
    expect(kept).toHaveLength(MAX_AI_REPLAY_EVENTS);
    expect(kept[0]).toMatchObject({ seq: 5 });
    hub.close();
  });

  it('keeps nothing when the window is zero', () => {
    const hub = createEventHub({ aiReplayMs: 0 });
    const org = newId('org');
    const ada = newId('usr');
    hub.publish(org, chat(ada));
    expect(hub.recentAiChat(org, ada)).toEqual([]);
    hub.close();
  });

  it('reads ?replay=ai_chat', () => {
    expect(replaysAiChat({ replay: 'ai_chat' })).toBe(true);
    expect(replaysAiChat({ replay: 'other,ai_chat' })).toBe(true);
    expect(replaysAiChat({ replay: 'ai' })).toBe(false);
    expect(replaysAiChat({})).toBe(false);
    expect(replaysAiChat(undefined)).toBe(false);
  });
});

describe('ai_chat in the desktop app (in-process dispatcher)', () => {
  let server: BootedServer;

  beforeAll(async () => {
    server = await bootServer({
      config: testConfig(),
      deployment: 'embedded',
      modules: DEMO_MODULES,
      database: await createTestPglite({ migrate: false }),
      jobRunner: false,
    });
  });
  afterAll(async () => {
    await server?.close();
    await server?.database.close();
  });

  it("reaches the local user's subscription and not another user's event", () => {
    const local = server.localIdentity!;
    const received: ServerEvent[] = [];
    const unsubscribe = createInProcessDispatcher(server.app).subscribe((event) =>
      received.push(event),
    );
    try {
      const mine = chat(local.userId, 0);
      server.app.cophrase.events.publish(local.organizationId, mine);
      server.app.cophrase.events.publish(local.organizationId, chat(newId('usr'), 1));
      expect(received).toEqual([mine]);
    } finally {
      unsubscribe();
    }
  });
});
