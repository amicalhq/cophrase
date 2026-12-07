// SPDX-License-Identifier: AGPL-3.0-only

// Provider push subscriptions: what an account asks its provider for so that changes are announced
// to the server's public endpoints. Each call only manages the subscription; the notifications
// themselves carry nothing the server trusts (it syncs as usual when one arrives).
//
// - Gmail `users.watch` on a Cloud Pub/Sub topic (the operator's push subscription delivers to the
//   server). A watch lasts 7 days and is renewed by calling `watch` again; `users.stop` ends it.
// - Microsoft Graph change-notification subscriptions (mail and calendar): created with a random
//   `clientState` the server checks on every notification, renewed with a PATCH of the expiry,
//   removed with a DELETE. Graph validates the notification URL during the create call.
// - Google Calendar `events.watch` channels, one per calendar, with a random channel token. A
//   channel cannot be extended: renewal opens a new channel and stops the old one.
import { ProviderError } from '../adapter.ts';
import { DEFAULT_GMAIL_BASE_URL } from '../gmail/http.ts';
import { DEFAULT_GOOGLE_CALENDAR_BASE_URL } from '../google-calendar/http.ts';
import { GRAPH_BASE_URL } from '../graph/client.ts';
import { PushRequestError, pushRequest, type PushClientContext } from './http.ts';

export type { PushClientContext } from './http.ts';

const joinUrl = (base: string, path: string) => `${base.replace(/\/+$/, '')}/${path}`;

function dateOf(value: unknown, name: string): Date {
  const date =
    typeof value === 'string' && /^\d+$/.test(value)
      ? new Date(Number(value))
      : typeof value === 'string' || typeof value === 'number'
        ? new Date(value)
        : new Date(Number.NaN);
  if (Number.isNaN(date.getTime())) throw new ProviderError('provider', `${name}: no expiry`);
  return date;
}

// ---- Gmail ------------------------------------------------------------------------------------

export interface GmailWatch {
  /** The mailbox's history id when the watch started. */
  historyId: string;
  expiration: Date;
}

export function gmailPushClient(context: PushClientContext, baseUrl = DEFAULT_GMAIL_BASE_URL) {
  return {
    /** Starts or renews the watch on `topicName` (every label: any change is worth a sync). */
    async watch(topicName: string): Promise<GmailWatch> {
      const body = await pushRequest<{ historyId?: unknown; expiration?: unknown }>(
        context,
        'POST',
        joinUrl(baseUrl, 'watch'),
        'users.watch',
        { topicName, labelFilterBehavior: 'include', labelIds: [] },
      );
      if (typeof body?.historyId !== 'string' && typeof body?.historyId !== 'number') {
        throw new ProviderError('provider', 'users.watch: no history id');
      }
      return {
        historyId: String(body.historyId),
        expiration: dateOf(body.expiration, 'users.watch'),
      };
    },
    async stop(): Promise<void> {
      await pushRequest(context, 'POST', joinUrl(baseUrl, 'stop'), 'users.stop');
    },
  };
}

// ---- Microsoft Graph --------------------------------------------------------------------------

export interface GraphSubscriptionRequest {
  /** `me/messages`, `me/calendars/{id}/events`. */
  resource: string;
  notificationUrl: string;
  /** Lifecycle events (removal, reauthorization, missed notifications). */
  lifecycleNotificationUrl?: string;
  /** Random per subscription; echoed in every notification. At most 128 characters. */
  clientState: string;
  expiration: Date;
  changeType?: string;
}

export interface GraphSubscription {
  id: string;
  expiration: Date;
}

/**
 * Graph codes of a 400 to a renewal that say the subscription itself is gone. Graph documents a
 * 404 for a subscription it no longer has ("create a new subscription instead of retrying the
 * update"); some Outlook resources answer the same with a 400 carrying one of these codes.
 */
const GONE_CODES = new Set(['resourcenotfound', 'subscriptionnotfound', 'itemnotfound']);

/**
 * A 400 message that clearly says the subscription doesn't exist or expired (Outlook wraps these
 * in generic codes such as `ExtensionError` or `InvalidRequest`, which on their own also cover
 * fixable mistakes like a bad expiry, so the code alone is not enough).
 */
const GONE_MESSAGE =
  /\bsubscription\b[^.;\]]{0,80}?\b(?:(?:was |is )?not found|does not exist|doesn't exist|no longer exists|(?:has |is )?expired)\b|\bno (?:such )?subscription\b/i;

/**
 * Whether a refused renewal (`PATCH /subscriptions/{id}`) means the subscription cannot be renewed
 * and a new one should be created: a 404, or a 400 with a subscription-gone code or a message that
 * says the subscription doesn't exist or expired. Anything else (other 400s, throttling, outages,
 * auth failures) retries the renewal later with backoff.
 */
export function isUnrenewableSubscription(error: unknown): boolean {
  if (!(error instanceof PushRequestError)) return false;
  if (error.status === 404) return true;
  if (error.status !== 400) return false;
  if (GONE_CODES.has(error.providerCode?.toLowerCase() ?? '')) return true;
  return GONE_MESSAGE.test(error.providerMessage ?? '');
}

export function graphSubscriptionClient(context: PushClientContext, baseUrl = GRAPH_BASE_URL) {
  return {
    async create(request: GraphSubscriptionRequest): Promise<GraphSubscription> {
      const body = await pushRequest<{ id?: unknown; expirationDateTime?: unknown }>(
        context,
        'POST',
        joinUrl(baseUrl, 'subscriptions'),
        'subscriptions.create',
        {
          changeType: request.changeType ?? 'created,updated,deleted',
          notificationUrl: request.notificationUrl,
          ...(request.lifecycleNotificationUrl
            ? { lifecycleNotificationUrl: request.lifecycleNotificationUrl }
            : {}),
          resource: request.resource,
          expirationDateTime: request.expiration.toISOString(),
          clientState: request.clientState,
        },
      );
      if (typeof body?.id !== 'string' || body.id === '') {
        throw new ProviderError('provider', 'subscriptions.create: no subscription id');
      }
      return {
        id: body.id,
        expiration: dateOf(body.expirationDateTime, 'subscriptions.create'),
      };
    },
    async renew(id: string, expiration: Date): Promise<GraphSubscription> {
      const body = await pushRequest<{ expirationDateTime?: unknown }>(
        context,
        'PATCH',
        joinUrl(baseUrl, `subscriptions/${encodeURIComponent(id)}`),
        'subscriptions.update',
        { expirationDateTime: expiration.toISOString() },
      );
      return { id, expiration: dateOf(body?.expirationDateTime, 'subscriptions.update') };
    },
    async remove(id: string): Promise<void> {
      try {
        await pushRequest(
          context,
          'DELETE',
          joinUrl(baseUrl, `subscriptions/${encodeURIComponent(id)}`),
          'subscriptions.delete',
        );
      } catch (error) {
        // Already gone (expired or removed by Graph): nothing left to remove.
        if (error instanceof ProviderError && error.code === 'not_found') return;
        throw error;
      }
    },
  };
}

// ---- Google Calendar --------------------------------------------------------------------------

export interface GoogleChannelRequest {
  /** Our channel id (unique per channel, at most 64 characters of `[A-Za-z0-9\-_+/=]`). */
  id: string;
  address: string;
  /** Random per channel; echoed as `X-Goog-Channel-Token`. At most 256 characters. */
  token: string;
  expiration: Date;
}

export interface GoogleChannel {
  id: string;
  /** Google's id of the watched resource, needed to stop the channel. */
  resourceId: string;
  expiration: Date;
}

export function googleCalendarPushClient(
  context: PushClientContext,
  baseUrl = DEFAULT_GOOGLE_CALENDAR_BASE_URL,
) {
  return {
    async watchEvents(calendarId: string, request: GoogleChannelRequest): Promise<GoogleChannel> {
      const body = await pushRequest<{ id?: unknown; resourceId?: unknown; expiration?: unknown }>(
        context,
        'POST',
        joinUrl(baseUrl, `calendars/${encodeURIComponent(calendarId)}/events/watch`),
        'events.watch',
        {
          id: request.id,
          type: 'web_hook',
          address: request.address,
          token: request.token,
          expiration: String(request.expiration.getTime()),
        },
      );
      if (typeof body?.resourceId !== 'string' || body.resourceId === '') {
        throw new ProviderError('provider', 'events.watch: no resource id');
      }
      return {
        id: request.id,
        resourceId: body.resourceId,
        expiration: dateOf(body.expiration, 'events.watch'),
      };
    },
    async stop(channel: { id: string; resourceId: string }): Promise<void> {
      try {
        await pushRequest(context, 'POST', joinUrl(baseUrl, 'channels/stop'), 'channels.stop', {
          id: channel.id,
          resourceId: channel.resourceId,
        });
      } catch (error) {
        if (error instanceof ProviderError && error.code === 'not_found') return;
        throw error;
      }
    },
  };
}
