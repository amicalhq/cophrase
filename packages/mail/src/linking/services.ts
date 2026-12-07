// SPDX-License-Identifier: AGPL-3.0-only

// What a linked account is used for (`mailboxes.services`): mail always, calendar when the grant
// allows it and the user has not turned it off. The link and re-consent set it from the grant
// (calendar on by default when granted), `mail.mailbox.set_services` is the per-account toggle,
// and a calendar call refused for missing scopes turns calendar off without touching mail.
//
// The calendar module reacts to changes through `LinkingOptions.onServicesChanged` (stop
// syncing, cancel queued changes, purge); this file only keeps the state.
import { organizationScope } from '@cophrase/db';
import {
  MAIL_COMMANDS,
  MAILBOX_SERVICES,
  SetMailboxServicesPayload,
  type MailboxCapabilities,
  type MailboxService,
} from '@cophrase/contracts';
import type { Transaction } from '@cophrase/db';
import { ServerError, defineCommand } from '@cophrase/server';
import { eq, ne } from 'drizzle-orm';
import { setMailboxStatus, type MailboxRef } from '../repository.ts';
import { mailboxes } from '../schema.ts';
import type { LinkingOptions } from './options.ts';

/**
 * Why services changed: `user` (the toggle), `granted` (a link or re-consent granted calendar),
 * `scope_missing` (a re-consent came back without calendar), `scope_revoked` (the provider
 * refused a calendar call for missing scopes), `capability_changed` (calendar stays on but a
 * re-consent changed `capabilities.calendar`, e.g. write access dropped to read).
 */
export type ServicesChangeReason =
  'user' | 'granted' | 'scope_missing' | 'scope_revoked' | 'capability_changed';

export interface ServicesChange {
  mailbox: MailboxRef;
  before: readonly MailboxService[];
  after: readonly MailboxService[];
  reason: ServicesChangeReason;
}

/**
 * The services hook (`LinkingOptions.onServicesChanged`). It runs inside the transaction that
 * links, re-consents or toggles: a throw rolls the mail change back. Hosts wrap calendar-side
 * work in `isolateServicesHook` so it cannot fail mail linking.
 */
export type ServicesHook = (tx: Transaction, change: ServicesChange) => Promise<void> | void;

/**
 * Runs `hook` in a savepoint and turns its failure into `onError` (log it and defer the
 * calendar-side work, e.g. leave it to the scheduler's self-heal): the hook's own writes roll
 * back, the surrounding mail transaction goes on. `onError` itself must not throw.
 */
export function isolateServicesHook(
  hook: ServicesHook,
  onError: (error: unknown, change: ServicesChange) => Promise<void> | void,
): ServicesHook {
  return async (tx, change) => {
    try {
      await tx.transaction(async (savepoint) => {
        await hook(savepoint, change);
      });
    } catch (error) {
      await onError(error, change);
    }
  };
}

/** Services in canonical order, unknown values dropped, `mail` always present. */
export function normalizeServices(services: readonly string[]): MailboxService[] {
  const set = new Set<string>(services);
  set.add('mail');
  return MAILBOX_SERVICES.filter((service) => set.has(service));
}

/** Whether the mailbox's grant allows calendar. */
export function calendarGranted(capabilities: Pick<MailboxCapabilities, 'calendar'>): boolean {
  return capabilities.calendar?.read === true;
}

/**
 * Services after a link or re-consent: calendar comes on when the grant newly allows it (on by
 * default), stays as the user set it while the grant keeps allowing it, and goes off when the
 * grant no longer does.
 */
export function servicesAfterGrant(
  before: readonly string[],
  previous: Pick<MailboxCapabilities, 'calendar'> | null,
  next: Pick<MailboxCapabilities, 'calendar'>,
): { services: MailboxService[]; reason: ServicesChangeReason | null } {
  const current = normalizeServices(before);
  const had = current.includes('calendar');
  if (!calendarGranted(next)) {
    return had
      ? { services: normalizeServices(['mail']), reason: 'scope_missing' }
      : { services: current, reason: null };
  }
  if (previous && calendarGranted(previous)) return { services: current, reason: null };
  return had
    ? { services: current, reason: null }
    : { services: normalizeServices([...current, 'calendar']), reason: 'granted' };
}

function sameServices(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((service, i) => service === b[i]);
}

/**
 * Turns calendar off for a mailbox whose grant lacks calendar scopes (a calendar call was
 * refused with `insufficientPermissions`): drops `capabilities.calendar` and the `calendar`
 * service so the account shows "Connect calendar". Mail, the mailbox status and the grant stay
 * as they are. Fires the services hook with `scope_revoked`. Returns false when the mailbox is
 * gone or calendar was already off.
 */
export type RevokeCalendarAccess = (
  tx: Transaction,
  mailbox: MailboxRef,
  options?: { actor?: string },
) => Promise<boolean>;

/** `revokeCalendarAccess` bound to the host's services hook (the same one linking uses). */
export function calendarAccessRevoker(
  options: Pick<LinkingOptions, 'onServicesChanged'>,
): RevokeCalendarAccess {
  return (tx, mailbox, revokeOptions = {}) =>
    revokeCalendarAccess(tx, mailbox, { ...revokeOptions, ...options });
}

export async function revokeCalendarAccess(
  tx: Transaction,
  mailbox: MailboxRef,
  options: { actor?: string; onServicesChanged?: ServicesHook | undefined } = {},
): Promise<boolean> {
  const [row] = await tx
    .select()
    .from(mailboxes)
    .where(
      organizationScope(mailbox.organizationId).where(
        mailboxes,
        eq(mailboxes.id, mailbox.id),
        ne(mailboxes.status, 'removing'),
      ),
    )
    .for('no key update');
  if (!row) return false;
  const before = normalizeServices(row.services);
  const services = normalizeServices(row.services.filter((service) => service !== 'calendar'));
  const hadCapability = row.capabilities.calendar !== undefined;
  if (!hadCapability && sameServices(services, before)) return false;
  const { calendar: _dropped, ...capabilities } = row.capabilities;
  await tx.update(mailboxes).set({ services, capabilities }).where(eq(mailboxes.id, row.id));
  // Bumps the revision and records the `mailbox` upsert.
  await setMailboxStatus(tx, mailbox, row.status, { actor: options.actor });
  await options.onServicesChanged?.(tx, {
    mailbox: { id: row.id, organizationId: row.organizationId },
    before,
    after: services,
    reason: 'scope_revoked',
  });
  return true;
}

export function servicesCommands(options: Pick<LinkingOptions, 'onServicesChanged'>) {
  const setServices = defineCommand({
    type: MAIL_COMMANDS.setServices,
    apiScope: 'person',
    payload: SetMailboxServicesPayload,
    async handle(ctx, payload, tx) {
      const [row] = await tx
        .select()
        .from(mailboxes)
        .where(
          organizationScope(ctx.organizationId).where(
            mailboxes,
            eq(mailboxes.id, payload.mailboxId),
            eq(mailboxes.ownerType, 'user'),
            eq(mailboxes.ownerUserId, ctx.userId),
            ne(mailboxes.status, 'removing'),
          ),
        )
        .for('no key update');
      if (!row) {
        throw new ServerError('not_found', 'Mailbox not found', { mailboxId: payload.mailboxId });
      }
      const before = normalizeServices(row.services);
      const after = normalizeServices(payload.services);
      if (after.includes('calendar') && !calendarGranted(row.capabilities)) {
        throw new ServerError('bad_request', 'Calendar access was not granted for this account', {
          reason: 'calendar_not_granted',
        });
      }
      if (!sameServices(before, after)) {
        const ref = { id: row.id, organizationId: row.organizationId };
        await tx
          .update(mailboxes)
          .set({ services: after })
          .where(organizationScope(ctx).where(mailboxes, eq(mailboxes.id, row.id)));
        await setMailboxStatus(tx, ref, row.status, { actor: ctx.actor });
        await options.onServicesChanged?.(tx, { mailbox: ref, before, after, reason: 'user' });
      }
      return { mailboxId: row.id, services: after };
    },
  });
  return [setServices] as const;
}
