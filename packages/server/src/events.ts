// SPDX-License-Identifier: AGPL-3.0-only

// Server events per organization. `changes` events are hints: after commits the hub waits a
// short window (default 100 ms) and emits one event with the highest seq seen, so a bulk
// import does not cause one refresh per row. SSE and the in-process dispatcher both subscribe
// here.
//
// Events are per organization; an event may also be addressed to one user (`ai_chat` deltas,
// which carry a user's conversation), and is then delivered only to that user's subscribers. A
// subscriber that names no user receives only unaddressed events, so a forgotten user id fails
// closed.
//
// Every event goes through an `EventFanout` before delivery: the local fan-out hands it straight
// back to this process's subscribers; a fan-out across processes (a host's `eventFanout`)
// delivers it to every server process on the database, this one included. Without one, a client on another
// process still catches up on its next pull of the feed. When a fan-out may have lost messages
// (a dropped database connection), the hub tells each organization's subscribers to pull: a
// `changes` event with the organization's latest seq from the change log (`latestSeq`).
import type { ServerEvent } from '@cophrase/contracts';
import type { Id } from '@cophrase/ids';

export type EventListener = (event: ServerEvent) => void;

export interface EventPublishOptions {
  /** Deliver only to this user's subscribers. */
  userId?: Id<'usr'>;
  /**
   * Deliver only to these users' subscribers (a module's events for some readers, `scopes_revoked`). An
   * empty list delivers to nobody. Lists longer than `MAX_FANOUT_RECIPIENTS` are split.
   */
  userIds?: readonly Id<'usr'>[];
}

/** Recipients per fan-out message; longer lists go as several messages. */
export const MAX_FANOUT_RECIPIENTS = 200;

export interface EventSubscribeOptions {
  /** The subscriber's user: it also receives events addressed to this user. */
  userId?: Id<'usr'>;
}

/** The user an event is for: `ai_chat` events always go to their `userId`. */
export function eventRecipient(
  event: ServerEvent,
  options: EventPublishOptions = {},
): Id<'usr'> | undefined {
  const own = event.type === 'ai_chat' ? event.userId : undefined;
  if (own && options.userId && own !== options.userId) {
    throw new Error('An ai_chat event can only be addressed to its own user');
  }
  if (own && options.userIds) throw new Error('An ai_chat event goes to its own user only');
  if (options.userId && options.userIds) throw new Error('Address one user or a list, not both');
  return own ?? options.userId;
}

export interface EventHub {
  /** Records that changes up to `seq` committed; emits a debounced `changes` event. */
  notifyChanges: (organizationId: Id<'org'>, seq: string) => void;
  /** Emits an event at once; with a recipient (see `eventRecipient`) only to that user. */
  publish: (organizationId: Id<'org'>, event: ServerEvent, options?: EventPublishOptions) => void;
  subscribe: (
    organizationId: Id<'org'>,
    listener: EventListener,
    options?: EventSubscribeOptions,
  ) => () => void;
  /** Tells every process (this one included) a control note (`FanoutControl`). */
  publishControl: (organizationId: Id<'org'>, control: FanoutControl) => void;
  /** Receives control notes from every process; returns an unsubscribe function. */
  onControl: (listener: (organizationId: Id<'org'>, control: FanoutControl) => void) => () => void;
  /**
   * Hears every organization's `changes` events from every process (not user-addressed ones),
   * whether or not this process has subscribers there; returns an unsubscribe function.
   */
  onChanges: (listener: (organizationId: Id<'org'>, seq: string) => void) => () => void;
  /** Number of subscribers for an organization (diagnostics and tests). */
  listenerCount: (organizationId: Id<'org'>) => number;
  /**
   * The `ai_chat` events of one user in one organization from the last `aiReplayMs`, in the
   * order this process received them, whichever process published them. An event stream that
   * reopens replays them (`?replay=ai_chat`), so an answer streamed while a client was
   * reconnecting still reaches it; clients drop the chunks they already have by `seq`.
   */
  recentAiChat: (organizationId: Id<'org'>, userId: Id<'usr'>) => ServerEvent[];
  /** Emits pending debounced events now. */
  flush: () => void;
  close: () => void;
}

/**
 * A note between server processes, never to clients: `organization_key_destroyed` makes every
 * process drop its cached data key of the organization at once.
 */
export const FANOUT_CONTROLS = ['organization_key_destroyed'] as const;
export type FanoutControl = (typeof FANOUT_CONTROLS)[number];

/**
 * One event on its way to every process: its organization and, if addressed, its user. Or a
 * control note for the processes themselves (`control`, no event).
 */
export type FanoutMessage =
  | {
      organizationId: Id<'org'>;
      event: ServerEvent;
      /** The recipient (`eventRecipient`); absent for an event every member's subscribers get. */
      userId?: Id<'usr'>;
      /**
       * Recipients, for an event addressed to a list (at most `MAX_FANOUT_RECIPIENTS`); never
       * with `userId`. Sent across processes as wire version 2; a payload with a list under any
       * other version is dropped, so a list-addressed event never reaches every member.
       */
      userIds?: readonly Id<'usr'>[];
      control?: undefined;
    }
  | {
      organizationId: Id<'org'>;
      control: FanoutControl;
      event?: undefined;
      userId?: undefined;
      userIds?: undefined;
    };

/**
 * Carries events between server processes, under the hub. `publish` sends to every process,
 * this one included; each receives through `subscribe`. Delivery is best effort: events are
 * hints, and clients pull the feed after a reconnect.
 */
export interface EventFanout {
  /** Implementation name for logs (`local`, …). */
  readonly kind: string;
  publish(message: FanoutMessage): void;
  /** Receives every process's messages; returns an unsubscribe function. */
  subscribe(onMessage: (message: FanoutMessage) => void): () => void;
  /**
   * Calls `listener` whenever messages may have been lost (this process's connection dropped, or
   * another process's did while it published), so subscribers must pull. Returns an unsubscribe
   * function. Absent on fan-outs that never lose messages.
   */
  onGap?(listener: () => void): () => void;
  /** Stops sending and receiving (after the hub closed). */
  close(): Promise<void>;
}

/** One process: a message goes straight back to this process's subscribers, synchronously. */
export function createLocalEventFanout(): EventFanout {
  const receivers = new Set<(message: FanoutMessage) => void>();
  return {
    kind: 'local',
    publish(message) {
      for (const receive of [...receivers]) receive(message);
    },
    subscribe(onMessage) {
      receivers.add(onMessage);
      return () => receivers.delete(onMessage);
    },
    close() {
      receivers.clear();
      return Promise.resolve();
    },
  };
}

export interface EventHubOptions {
  debounceMs?: number;
  onListenerError?: (error: unknown) => void;
  /** How events reach every process. Default: this process only (`createLocalEventFanout`). */
  fanout?: EventFanout;
  /**
   * The organization's highest committed seq (`latestSeq` in `@cophrase/db`). After a fan-out
   * gap, each organization with subscribers here gets a `changes` event with it, so clients
   * pull what they missed. Without it a gap goes unannounced (clients catch up on their next
   * pull).
   */
  latestSeq?: (organizationId: Id<'org'>) => Promise<string>;
  /** A failed `latestSeq` after a gap (that organization's clients catch up on their next pull). */
  onGapError?: (error: unknown) => void;
  /** How long `ai_chat` events are kept for a reopened stream's replay. Default 2 minutes. */
  aiReplayMs?: number;
  /** The clock (tests). */
  now?: () => number;
}

/** Most `ai_chat` events kept per user and organization (older ones go first). */
export const MAX_AI_REPLAY_EVENTS = 2000;

export function createEventHub(options: EventHubOptions = {}): EventHub {
  const debounceMs = options.debounceMs ?? 100;
  interface Subscriber {
    listener: EventListener;
    userId: Id<'usr'> | undefined;
  }
  const listeners = new Map<Id<'org'>, Set<Subscriber>>();
  const pending = new Map<Id<'org'>, { seq: bigint; timer: NodeJS.Timeout }>();

  const fanout = options.fanout ?? createLocalEventFanout();
  const aiReplayMs = options.aiReplayMs ?? 120_000;
  const now = options.now ?? Date.now;
  /** `organizationId \u0000 userId` → recent `ai_chat` events with when they arrived. */
  const aiRecent = new Map<string, { at: number; event: ServerEvent }[]>();
  const aiKey = (organizationId: Id<'org'>, userId: Id<'usr'>) =>
    `${organizationId}\u0000${userId}`;
  const pruneAi = (key: string, list: { at: number }[], at: number) => {
    let drop = 0;
    while (drop < list.length && at - list[drop]!.at > aiReplayMs) drop += 1;
    if (list.length - drop > MAX_AI_REPLAY_EVENTS) drop = list.length - MAX_AI_REPLAY_EVENTS;
    if (drop > 0) list.splice(0, drop);
    if (list.length === 0) aiRecent.delete(key);
  };
  const rememberAi = (organizationId: Id<'org'>, event: ServerEvent) => {
    if (event.type !== 'ai_chat' || aiReplayMs <= 0) return;
    const key = aiKey(organizationId, event.userId);
    const at = now();
    let list = aiRecent.get(key);
    if (!list) {
      list = [];
      aiRecent.set(key, list);
    }
    list.push({ at, event });
    pruneAi(key, list, at);
  };
  // Users who stopped asking leave nothing behind for long.
  const aiSweep =
    aiReplayMs > 0
      ? setInterval(() => {
          const at = now();
          for (const [key, list] of [...aiRecent]) pruneAi(key, list, at);
        }, aiReplayMs)
      : undefined;
  aiSweep?.unref();

  const controlListeners = new Set<(organizationId: Id<'org'>, control: FanoutControl) => void>();
  const changeListeners = new Set<(organizationId: Id<'org'>, seq: string) => void>();
  const deliver = (message: FanoutMessage) => {
    if (
      message.control === undefined &&
      message.event.type === 'changes' &&
      message.userId === undefined &&
      message.userIds === undefined
    ) {
      for (const listener of [...changeListeners]) {
        try {
          listener(message.organizationId, message.event.seq);
        } catch (error) {
          options.onListenerError?.(error);
        }
      }
    }
    if (message.control !== undefined) {
      for (const listener of [...controlListeners]) {
        try {
          listener(message.organizationId, message.control);
        } catch (error) {
          options.onListenerError?.(error);
        }
      }
      return;
    }
    const { organizationId, event, userId: recipient, userIds } = message;
    rememberAi(organizationId, event);
    const recipients = userIds ? new Set(userIds) : undefined;
    for (const subscriber of [...(listeners.get(organizationId) ?? [])]) {
      if (recipient !== undefined && subscriber.userId !== recipient) continue;
      if (
        recipients !== undefined &&
        (subscriber.userId === undefined || !recipients.has(subscriber.userId))
      ) {
        continue;
      }
      try {
        subscriber.listener(event);
      } catch (error) {
        options.onListenerError?.(error);
      }
    }
  };
  const stopReceiving = fanout.subscribe(deliver);

  // A gap: tell every organization with subscribers in this process to pull. Delivered here
  // only: every process hears of the gap itself.
  let closed = false;
  const announceGap = () => {
    const latest = options.latestSeq;
    if (!latest || closed) return;
    for (const organizationId of [...listeners.keys()]) {
      latest(organizationId).then(
        (seq) => {
          if (!closed) deliver({ organizationId, event: { type: 'changes', seq } });
        },
        (error: unknown) => options.onGapError?.(error),
      );
    }
  };
  const stopGaps = fanout.onGap?.(announceGap);

  const publish = (
    organizationId: Id<'org'>,
    event: ServerEvent,
    publishOptions?: EventPublishOptions,
  ) => {
    const recipient = eventRecipient(event, publishOptions);
    const list = publishOptions?.userIds;
    if (list !== undefined) {
      const unique = [...new Set(list)];
      for (let i = 0; i < unique.length; i += MAX_FANOUT_RECIPIENTS) {
        fanout.publish({
          organizationId,
          event,
          userIds: unique.slice(i, i + MAX_FANOUT_RECIPIENTS),
        });
      }
      return;
    }
    fanout.publish({
      organizationId,
      event,
      ...(recipient !== undefined ? { userId: recipient } : {}),
    });
  };

  const fire = (organizationId: Id<'org'>) => {
    const entry = pending.get(organizationId);
    if (!entry) return;
    clearTimeout(entry.timer);
    pending.delete(organizationId);
    publish(organizationId, { type: 'changes', seq: entry.seq.toString() });
  };

  return {
    notifyChanges(organizationId, seq) {
      const value = BigInt(seq);
      const entry = pending.get(organizationId);
      if (entry) {
        if (value > entry.seq) entry.seq = value;
        return;
      }
      // The window starts at the first commit and is not extended by later ones, so a
      // steady stream of commits still produces an event every `debounceMs`.
      const timer = setTimeout(() => fire(organizationId), debounceMs);
      timer.unref();
      pending.set(organizationId, { seq: value, timer });
    },
    publish,
    subscribe(organizationId, listener, subscribeOptions = {}) {
      let set = listeners.get(organizationId);
      if (!set) {
        set = new Set();
        listeners.set(organizationId, set);
      }
      const subscriber: Subscriber = { listener, userId: subscribeOptions.userId };
      set.add(subscriber);
      return () => {
        set.delete(subscriber);
        if (set.size === 0 && listeners.get(organizationId) === set) {
          listeners.delete(organizationId);
        }
      };
    },
    publishControl(organizationId, control) {
      fanout.publish({ organizationId, control });
    },
    onControl(listener) {
      controlListeners.add(listener);
      return () => controlListeners.delete(listener);
    },
    onChanges(listener) {
      changeListeners.add(listener);
      return () => changeListeners.delete(listener);
    },
    listenerCount(organizationId) {
      return listeners.get(organizationId)?.size ?? 0;
    },
    recentAiChat(organizationId, userId) {
      const key = aiKey(organizationId, userId);
      const list = aiRecent.get(key);
      if (!list) return [];
      pruneAi(key, list, now());
      return list.map((entry) => entry.event);
    },
    flush() {
      for (const organizationId of [...pending.keys()]) fire(organizationId);
    },
    close() {
      for (const entry of pending.values()) clearTimeout(entry.timer);
      pending.clear();
      listeners.clear();
      changeListeners.clear();
      aiRecent.clear();
      if (aiSweep) clearInterval(aiSweep);
      // The fan-out itself belongs to whoever created it (boot closes it after the hub).
      closed = true;
      stopReceiving();
      stopGaps?.();
    },
  };
}
