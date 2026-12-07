// SPDX-License-Identifier: AGPL-3.0-only

// Notification hooks: an extension point a server module implements
// (`ModuleDefinition.notificationHook`, `NotificationHook` below) to hear when notification rows
// are created, claimed and cleared, and when a session ends, for example to deliver them through
// another channel while no client is running. No built-in module installs one, and without an
// installed hook nothing here does anything: no job is queued and no query runs.
//
// Where each event comes from:
// - `created`: `createNotificationIn` queues one `platform.notification-hooks` job in the
//   creating transaction, so the hook runs only after the row committed (and never for a rolled
//   back one).
// - `claimed`: the `notification.claim` command, after it commits, once per row the device holds.
// - `cleared`: the `notification.dismiss` command after it commits; and, through the same job,
//   a thread recompute that saw a thread become read or leave the Inbox
//   (`queueThreadNotificationsCleared`, called by the mail module).
// - `sessionEnded`: the server's `closeSessionStreams`, which every path that ends sessions calls
//   after the change commits (only an identity provider with sign-in ends sessions; identity.ts).
//
// Hooks are installed per server (`createServer`) and reachable from module code that runs in
// any transaction, like the module access registry (`access.ts`). A failing hook is logged and
// never fails the caller.
import {
  enqueueJob,
  notifications,
  organizationScope,
  type ScopeOrganizationId,
  type Transaction,
} from '@cophrase/db';
import { idSchema, type Id } from '@cophrase/ids';
import { and, inArray, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { JobDefinition } from './jobs.ts';
import type { ServerModule } from './module.ts';

/** Who claimed a row, where, and whether the user was active there. */
export interface NotificationClaimEvent {
  notificationId: string;
  userId: string;
  /** Where the row was claimed, as the claiming client names itself. */
  deviceId: string;
  active: boolean;
}

/**
 * Called by the server after notification rows change. Implementations must not throw into the
 * caller (failures are theirs to log) and run their own jobs for anything slow. Without one,
 * nothing happens beyond the rows themselves.
 */
export interface NotificationHook {
  created(rows: readonly { id: string; userId: string; organizationId: string }[]): Promise<void>;
  claimed(event: NotificationClaimEvent): Promise<void>;
  /** Dismissed, or its thread read or archived anywhere. */
  cleared(rows: readonly { id: string; userId: string }[]): Promise<void>;
  /** A session ended (`RequestContext.sessionId`). */
  sessionEnded(sessionId: string): Promise<void>;
}

export const NOTIFICATION_HOOKS_JOB = 'platform.notification-hooks';

type HookErrorLog = (error: unknown, event: keyof NotificationHook) => void;

const installed = new Map<NotificationHook, { count: number; onError: HookErrorLog }>();

/** Called by the server at start with its modules; returns the removal for its close. */
export function installNotificationHooks(
  modules: readonly ServerModule[],
  onError: HookErrorLog = () => {},
): () => void {
  const hooks = modules.flatMap((module) =>
    module.notificationHook ? [module.notificationHook] : [],
  );
  for (const hook of hooks) {
    const entry = installed.get(hook);
    installed.set(hook, { count: (entry?.count ?? 0) + 1, onError: entry?.onError ?? onError });
  }
  let removed = false;
  return () => {
    if (removed) return;
    removed = true;
    for (const hook of hooks) {
      const entry = installed.get(hook);
      if (!entry || entry.count <= 1) installed.delete(hook);
      else installed.set(hook, { ...entry, count: entry.count - 1 });
    }
  };
}

/** True when some loaded module implements the hook. */
export function notificationHooksInstalled(): boolean {
  return installed.size > 0;
}

/**
 * Calls every installed hook. A failure is logged; with `rethrow` (the hook job) it is thrown
 * too once every hook ran, so the job retries (hooks are idempotent); fire-and-forget callers
 * never see it.
 */
async function each(
  event: keyof NotificationHook,
  call: (hook: NotificationHook) => Promise<void>,
  rethrow = false,
): Promise<void> {
  const failures: unknown[] = [];
  await Promise.all(
    [...installed].map(async ([hook, { onError }]) => {
      try {
        await call(hook);
      } catch (error) {
        onError(error, event);
        failures.push(error);
      }
    }),
  );
  if (rethrow && failures.length > 0) {
    throw failures.length === 1
      ? failures[0]
      : new AggregateError(failures, `${failures.length} notification hooks failed`);
  }
}

/** Every installed hook, called in turn; a failure is logged, never thrown. */
export const notificationHooks: NotificationHook = {
  created: (rows) =>
    rows.length === 0 ? Promise.resolve() : each('created', (h) => h.created(rows)),
  claimed: (event: NotificationClaimEvent) => each('claimed', (h) => h.claimed(event)),
  cleared: (rows) =>
    rows.length === 0 ? Promise.resolve() : each('cleared', (h) => h.cleared(rows)),
  sessionEnded: (sessionId) => each('sessionEnded', (h) => h.sessionEnded(sessionId)),
};

const HookJobPayload = z.discriminatedUnion('event', [
  z.object({
    event: z.literal('created'),
    rows: z
      .array(
        z.object({ id: idSchema('ntf'), userId: idSchema('usr'), organizationId: idSchema('org') }),
      )
      .min(1),
  }),
  z.object({
    event: z.literal('cleared'),
    rows: z.array(z.object({ id: idSchema('ntf'), userId: idSchema('usr') })).min(1),
  }),
]);
type HookJobPayload = z.infer<typeof HookJobPayload>;

/**
 * Queues a hook call that runs once `tx` commits (as a job). Nothing is queued without an
 * installed hook.
 */
export async function queueNotificationHook(
  tx: Transaction,
  organizationId: Id<'org'>,
  payload: HookJobPayload,
): Promise<void> {
  if (!notificationHooksInstalled() || payload.rows.length === 0) return;
  await enqueueJob(tx, { kind: NOTIFICATION_HOOKS_JOB, organizationId, payload });
}

/**
 * Threads that became read or left the Inbox in `tx`: their open (not dismissed) notifications
 * are cleared on other devices once `tx` commits. The rows themselves don't change. A
 * notification belongs to a thread when its data carries that `threadId`, whatever its kind
 * (built-in or added by a module): that is the rule for every kind that carries one, so a kind
 * names its thread `threadId` only when reading the thread should clear it.
 */
export async function queueThreadNotificationsCleared(
  tx: Transaction,
  organizationId: ScopeOrganizationId,
  threadIds: readonly Id<'thr'>[],
): Promise<void> {
  if (!notificationHooksInstalled() || threadIds.length === 0) return;
  const rows = await tx
    .select({ id: notifications.id, userId: notifications.userId })
    .from(notifications)
    .where(
      organizationScope(organizationId).where(
        notifications,
        and(
          isNull(notifications.dismissedAt),
          inArray(sql<string>`${notifications.data}->>'threadId'`, [...threadIds]),
        ),
      ),
    );
  if (rows.length === 0) return;
  await queueNotificationHook(tx, organizationId, { event: 'cleared', rows });
}

/** Runs queued hook calls after their transaction committed. */
export function notificationHooksJob(): JobDefinition {
  return {
    async handle({ job }) {
      const payload = HookJobPayload.parse(job.payload);
      if (payload.event === 'created') {
        const { rows } = payload;
        await each('created', (h) => h.created(rows), true);
      } else {
        const { rows } = payload;
        await each('cleared', (h) => h.cleared(rows), true);
      }
    },
  };
}
