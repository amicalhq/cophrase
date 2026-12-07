// SPDX-License-Identifier: AGPL-3.0-only

// Event fan-out across server processes on one Postgres database (a host's `eventFanout`),
// through `LISTEN`/`NOTIFY` on one channel. Each process keeps one dedicated connection (outside
// the pool) that listens and sends.
//
// - A process delivers its own events at once, in process, and skips them when they come back
//   from the database, so each is delivered once.
// - Payloads are small: events are hints (a seq, scope ids, an AI chat chunk). A message over
//   the NOTIFY limit (8000 bytes) goes as base64 fragments sent in one statement, so they arrive
//   together and in order; the receiver reassembles them.
// - Messages carry their organization (and recipient user); the hub delivers each only to that
//   organization's subscribers, so scoping is the same as in one process.
// - NOTIFY is lossy across a dropped connection. The connection reconnects with backoff; once
//   back, it tells this process's hub (`onGap`) and every other process (a gap message) that
//   messages may have been lost, and each hub tells its subscribers to pull.
// - Messages from another version (a rollout's overlap) that this one can't read are ignored.
// - Every payload carries an HMAC-SHA256 under a key derived from a secret every process shares
//   (the server secret), and the channel name is derived from it too, so it differs per
//   deployment. A payload that fails verification is dropped and counted: anyone who can
//   connect to the database can NOTIFY, so a forged payload must not reach clients. Even so,
//   the database must not be shared with less-trusted roles (they could still read payloads by
//   listening); a replayed genuine payload only repeats a hint.
import { ServerEvent } from '@cophrase/contracts';
import { idSchema } from '@cophrase/ids';
import { createHmac, hkdfSync, randomUUID, timingSafeEqual } from 'node:crypto';
import pg from 'pg';
import { z } from 'zod';
import {
  FANOUT_CONTROLS,
  MAX_FANOUT_RECIPIENTS,
  type EventFanout,
  type FanoutMessage,
} from './events.ts';

/** Postgres refuses a NOTIFY payload of 8000 bytes or more; stay well under it. */
export const NOTIFY_PAYLOAD_LIMIT = 7900;
/** The signature in front of each payload: 43 base64url characters and a `.`. */
const SIGNATURE_LENGTH = 44;
/** Longest message body, leaving room for the signature. */
const BODY_LIMIT = NOTIFY_PAYLOAD_LIMIT - SIGNATURE_LENGTH;
/** Raw bytes per fragment: base64 makes 5000 into 6668 characters, plus the envelope. */
const FRAGMENT_BYTES = 5000;
/** Largest message sent across processes (an AI chunk this size is still delivered locally). */
export const MAX_FANOUT_MESSAGE_BYTES = 4 * 1024 * 1024;
/** Partly received messages are dropped after this long. */
const REASSEMBLY_TIMEOUT_MS = 30_000;
const MAX_PENDING_REASSEMBLIES = 1000;

export interface FanoutLog {
  info?: (obj: object, message: string) => void;
  warn: (obj: object, message: string) => void;
}

export interface FanoutKeys {
  /** HMAC-SHA256 key for payloads. */
  key: Buffer;
  /** `cophrase_events_<16 hex>`, the same for every process sharing the secret. */
  channel: string;
}

/** The payload key and channel name, derived (HKDF-SHA256) from the server secret. */
export function fanoutKeys(secret: string): FanoutKeys {
  if (!secret) throw new Error('The event fan-out needs the server secret');
  const derive = (info: string, length: number) =>
    Buffer.from(hkdfSync('sha256', secret, Buffer.alloc(0), info, length));
  return {
    key: derive('cophrase-event-fanout', 32),
    channel: `cophrase_events_${derive('cophrase-event-fanout-channel', 8).toString('hex')}`,
  };
}

/** `<base64url HMAC-SHA256>.<body>`. */
export function signFanoutPayload(key: Buffer, body: string): string {
  return `${createHmac('sha256', key).update(body).digest('base64url')}.${body}`;
}

/** The body of a payload whose signature verifies under `key`, else undefined. */
export function verifyFanoutPayload(key: Buffer, payload: string): string | undefined {
  if (payload.length < SIGNATURE_LENGTH || payload[SIGNATURE_LENGTH - 1] !== '.') return undefined;
  const given = Buffer.from(payload.slice(0, SIGNATURE_LENGTH - 1), 'base64url');
  const body = payload.slice(SIGNATURE_LENGTH);
  const expected = createHmac('sha256', key).update(body).digest();
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return undefined;
  return body;
}

export interface PostgresEventFanoutOptions {
  connectionString: string;
  /** The secret every process shares: signs payloads and names the channel. */
  secret: string;
  /** Overrides the derived channel name. Lowercase letters, digits and `_`. */
  channel?: string;
  log?: FanoutLog;
  /** First reconnect delay; doubles up to `maxReconnectMs`. Default 250 ms. */
  minReconnectMs?: number;
  /** Default 30 s. */
  maxReconnectMs?: number;
  /** A liveness query this often catches a connection that died silently. Default 30 s. */
  pingIntervalMs?: number;
  /** A query (ping or send) taking longer drops the connection. Default 10 s. */
  queryTimeoutMs?: number;
}

export interface PostgresEventFanout extends EventFanout {
  readonly kind: 'postgres';
  /** This process's id in messages (its own come back and are skipped). */
  readonly origin: string;
  /** Whether the listening connection is up (diagnostics and tests). */
  readonly connected: boolean;
  /** The listening connection's backend process id, while connected (diagnostics and tests). */
  readonly backendPid: number | undefined;
  /** The channel it listens and sends on. */
  readonly channel: string;
  /** Payloads dropped because their signature did not verify. */
  readonly rejected: number;
}

/**
 * Version 2 marks messages addressed to a list of users (`userIds`); version 1, every other
 * message. `readFanoutMessage` reads a list only under version 2 and drops the payload otherwise,
 * so a list-addressed event is lost rather than delivered to every member; such events tolerate
 * loss.
 */
export type WireVersion = 1 | 2;
type Wire =
  | { v: WireVersion; o: string; k: 'm'; m: FanoutMessage }
  | { v: WireVersion; o: string; k: 'f'; id: number; i: number; c: number; d: string }
  | { v: WireVersion; o: string; k: 'g' };

const orgId = idSchema('org');
const usrId = idSchema('usr');

/** The message in a wire payload, or undefined when it isn't one this version reads. */
export function readFanoutMessage(value: unknown, version: WireVersion): FanoutMessage | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const raw = value as Record<string, unknown>;
  const organizationId = orgId.safeParse(raw.organizationId);
  if (raw.control !== undefined) {
    const control = FANOUT_CONTROLS.find((value) => value === raw.control);
    if (!organizationId.success || !control) return undefined;
    return { organizationId: organizationId.data, control };
  }
  const event = ServerEvent.safeParse(raw.event);
  if (!organizationId.success || !event.success) return undefined;
  if (raw.userIds !== undefined) {
    if (version !== 2 || raw.userId !== undefined || !Array.isArray(raw.userIds)) return undefined;
    if (raw.userIds.length > MAX_FANOUT_RECIPIENTS) return undefined;
    const userIds = z.array(usrId).safeParse(raw.userIds);
    if (!userIds.success) return undefined;
    return { organizationId: organizationId.data, event: event.data, userIds: userIds.data };
  }
  if (raw.userId === undefined) return { organizationId: organizationId.data, event: event.data };
  const userId = usrId.safeParse(raw.userId);
  if (!userId.success) return undefined;
  return { organizationId: organizationId.data, event: event.data, userId: userId.data };
}

/**
 * Wire bodies (unsigned) for one message: itself, or its fragments when it is too large.
 * Each fits under the NOTIFY limit once signed.
 */
export function encodeFanoutMessage(
  origin: string,
  id: number,
  message: FanoutMessage,
): string[] | undefined {
  const v: WireVersion = message.userIds !== undefined ? 2 : 1;
  const whole = JSON.stringify({ v, o: origin, k: 'm', m: message } satisfies Wire);
  if (Buffer.byteLength(whole) <= BODY_LIMIT) return [whole];
  const bytes = Buffer.from(JSON.stringify(message));
  if (bytes.byteLength > MAX_FANOUT_MESSAGE_BYTES) return undefined;
  const count = Math.ceil(bytes.byteLength / FRAGMENT_BYTES);
  const parts: string[] = [];
  for (let i = 0; i < count; i += 1) {
    const d = bytes.subarray(i * FRAGMENT_BYTES, (i + 1) * FRAGMENT_BYTES).toString('base64');
    parts.push(JSON.stringify({ v, o: origin, k: 'f', id, i, c: count, d } satisfies Wire));
  }
  return parts;
}

/**
 * Connects the listening connection and resolves once it listens. Rejects when the first
 * connection fails (the server then refuses to start); later drops reconnect on their own.
 */
export async function createPostgresEventFanout(
  options: PostgresEventFanoutOptions,
): Promise<PostgresEventFanout> {
  const keys = fanoutKeys(options.secret);
  const channel = options.channel ?? keys.channel;
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(channel)) throw new Error('Invalid event channel name');
  const minReconnectMs = options.minReconnectMs ?? 250;
  const maxReconnectMs = options.maxReconnectMs ?? 30_000;
  const pingIntervalMs = options.pingIntervalMs ?? 30_000;
  const queryTimeoutMs = options.queryTimeoutMs ?? 10_000;
  const log = options.log;
  const origin = randomUUID();

  const receivers = new Set<(message: FanoutMessage) => void>();
  const gapListeners = new Set<() => void>();
  const reassembly = new Map<string, { parts: (string | undefined)[]; got: number; at: number }>();

  let client: pg.Client | undefined;
  let closed = false;
  let everConnected = false;
  let attempt = 0;
  let reconnectTimer: NodeJS.Timeout | undefined;
  let pingTimer: NodeJS.Timeout | undefined;
  let nextId = 0;
  let queue: string[] = [];
  let sending = false;
  let dropped = 0;
  let rejected = 0;
  let lastRejectionLog = 0;
  const sign = (body: string) => signFanoutPayload(keys.key, body);

  const receiveLocal = (message: FanoutMessage) => {
    for (const receive of [...receivers]) receive(message);
  };
  const announceGap = () => {
    for (const listener of [...gapListeners]) listener();
  };

  const onNotification = (notification: pg.Notification) => {
    if (notification.channel !== channel || !notification.payload) return;
    const body = verifyFanoutPayload(keys.key, notification.payload);
    if (body === undefined) {
      rejected += 1;
      const now = Date.now();
      if (now - lastRejectionLog > 60_000) {
        lastRejectionLog = now;
        log?.warn({ channel, rejected }, 'event fan-out dropped a payload with a bad signature');
      }
      return;
    }
    let wire: Wire;
    try {
      wire = JSON.parse(body) as Wire;
    } catch {
      return;
    }
    if (!wire || (wire.v !== 1 && wire.v !== 2) || typeof wire.o !== 'string') return;
    if (wire.o === origin) return;
    if (wire.k === 'g') {
      announceGap();
      return;
    }
    if (wire.k === 'm') {
      const message = readFanoutMessage(wire.m, wire.v);
      if (message) receiveLocal(message);
      return;
    }
    if (wire.k !== 'f') return;
    const { id, i, c, d } = wire;
    if (!Number.isInteger(i) || !Number.isInteger(c) || i < 0 || i >= c || typeof d !== 'string') {
      return;
    }
    if (c > Math.ceil(MAX_FANOUT_MESSAGE_BYTES / FRAGMENT_BYTES)) return;
    const key = `${wire.o}:${String(id)}`;
    const now = Date.now();
    for (const [pendingKey, pending] of reassembly) {
      if (now - pending.at > REASSEMBLY_TIMEOUT_MS) reassembly.delete(pendingKey);
    }
    let entry = reassembly.get(key);
    if (!entry) {
      if (reassembly.size >= MAX_PENDING_REASSEMBLIES) return;
      entry = { parts: new Array<string | undefined>(c), got: 0, at: now };
      reassembly.set(key, entry);
    }
    if (entry.parts.length !== c || entry.parts[i] !== undefined) return;
    entry.parts[i] = d;
    entry.got += 1;
    if (entry.got < c) return;
    reassembly.delete(key);
    try {
      const bytes = Buffer.concat(entry.parts.map((part) => Buffer.from(part!, 'base64')));
      const message = readFanoutMessage(JSON.parse(bytes.toString('utf8')), wire.v);
      if (message) receiveLocal(message);
    } catch {
      // A malformed message is a lost hint; clients still pull.
    }
  };

  const clearTimers = () => {
    if (pingTimer) clearInterval(pingTimer);
    pingTimer = undefined;
  };

  /** Ends the connection (if any) and schedules a reconnect unless closed. */
  const lose = (current: pg.Client, error?: unknown) => {
    if (client !== current) return;
    client = undefined;
    clearTimers();
    current.removeAllListeners('notification');
    current.end().catch(() => {});
    if (closed) return;
    log?.warn({ err: error }, 'event fan-out connection lost; reconnecting');
    scheduleReconnect();
  };

  const scheduleReconnect = () => {
    if (closed || reconnectTimer) return;
    const base = Math.min(maxReconnectMs, minReconnectMs * 2 ** Math.min(attempt, 16));
    const delay = Math.round(base / 2 + Math.random() * (base / 2));
    attempt += 1;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = undefined;
      void connect().catch(() => scheduleReconnect());
    }, delay);
    reconnectTimer.unref();
  };

  const connect = async () => {
    const next = new pg.Client({
      connectionString: options.connectionString,
      keepAlive: true,
      keepAliveInitialDelayMillis: 10_000,
      query_timeout: queryTimeoutMs,
      application_name: 'cophrase-events',
    });
    // Errors before `client` is set reject `connect()`; later ones drop the connection.
    next.on('error', (error) => lose(next, error));
    next.on('end', () => lose(next));
    try {
      await next.connect();
      await next.query(`LISTEN ${channel}`);
    } catch (error) {
      next.removeAllListeners();
      next.on('error', () => {});
      await next.end().catch(() => {});
      throw error;
    }
    if (closed) {
      await next.end().catch(() => {});
      return;
    }
    next.on('notification', onNotification);
    client = next;
    attempt = 0;
    pingTimer = setInterval(() => {
      next.query('SELECT 1').catch((error: unknown) => lose(next, error));
    }, pingIntervalMs);
    pingTimer.unref();
    if (everConnected) {
      log?.info?.({ dropped }, 'event fan-out reconnected; clients told to pull');
      dropped = 0;
      // This process missed others' messages, and they missed the ones it couldn't send.
      queue.unshift(sign(JSON.stringify({ v: 1, o: origin, k: 'g' } satisfies Wire)));
      announceGap();
    }
    everConnected = true;
    flush();
  };

  const flush = () => {
    if (sending || queue.length === 0) return;
    const current = client;
    if (!current) {
      // Lost with the connection: the gap after reconnecting covers them.
      dropped += queue.length;
      queue = [];
      return;
    }
    const batch = queue;
    queue = [];
    sending = true;
    // One statement: the batch commits as one transaction, so its notifications (an event's
    // fragments among them) arrive together and in this order.
    current
      .query(`SELECT pg_notify($1, payload) FROM unnest($2::text[]) AS payload`, [channel, batch])
      .catch((error: unknown) => {
        dropped += batch.length;
        lose(current, error);
      })
      .finally(() => {
        sending = false;
        if (queue.length > 0) queueMicrotask(flush);
      });
  };

  await connect();

  return {
    kind: 'postgres',
    origin,
    get connected() {
      return client !== undefined;
    },
    channel,
    get rejected() {
      return rejected;
    },
    get backendPid() {
      return (client as { processID?: number } | undefined)?.processID;
    },
    publish(message) {
      // This process's subscribers at once; the others through the database.
      receiveLocal(message);
      if (closed) return;
      nextId += 1;
      const payloads = encodeFanoutMessage(origin, nextId, message);
      if (!payloads) {
        log?.warn(
          { type: message.event?.type ?? message.control },
          'event too large for the fan-out; delivered in this process only',
        );
        return;
      }
      const wasEmpty = queue.length === 0;
      queue.push(...payloads.map(sign));
      if (wasEmpty) queueMicrotask(flush);
    },
    subscribe(onMessage) {
      receivers.add(onMessage);
      return () => receivers.delete(onMessage);
    },
    onGap(listener) {
      gapListeners.add(listener);
      return () => gapListeners.delete(listener);
    },
    async close() {
      closed = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      reconnectTimer = undefined;
      clearTimers();
      receivers.clear();
      gapListeners.clear();
      reassembly.clear();
      const current = client;
      client = undefined;
      queue = [];
      if (current) {
        current.removeAllListeners('notification');
        await current.end().catch(() => {});
      }
    },
  };
}
