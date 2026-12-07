// SPDX-License-Identifier: AGPL-3.0-only

// "Connect calendar": an incremental consent for an account whose grant lacks calendar, bound to
// that account (`POST /v1/mail/mailboxes/:id/oauth/calendar/start`). The desktop shell runs the
// flow through its bridge; the web navigates to the provider, whose callback returns to the app
// with `?linked=<mailbox>` or `?linkError=<code>` (the link-error contract). The result is shown
// once, back on Accounts.
import type { Mailbox } from '@cophrase/contracts';
import { isId } from '@cophrase/ids';
import { toast } from '@cophrase/ui';
import { useNavigate } from '@tanstack/react-router';
import { useEffect, useRef } from 'react';
import { getOAuthHost } from '../api.ts';
import { existingMailStore, mailStore } from '../mail/store.ts';
import { accountsLink } from '../workspace/settings-links.ts';
import { besideMail } from './beside-mail.ts';

const PENDING_KEY = 'cophrase.connect-calendar';
/** The page's query as loaded (before the router normalizes the URL). */
const LANDING_SEARCH = typeof window === 'undefined' ? '' : window.location.search;

/** What a link error means for "Connect calendar"; codes never carry addresses. */
const LINK_ERRORS = new Map<string, string>([
  ['access_denied', 'Calendar access was not granted.'],
  [
    'account_mismatch',
    'You signed in with a different account. Sign in with the account you are connecting.',
  ],
  ['scope_missing', 'Calendar access was not granted. Tick the calendar permission and try again.'],
  ['invalid_flow', 'The sign-in expired. Try again.'],
  ['exchange_failed', 'The provider didn’t finish the sign-in. Try again.'],
  ['provider_unavailable', 'The provider is unavailable right now. Try again later.'],
  ['client_unavailable', 'Sign-in isn’t set up on this server.'],
]);

export function linkErrorText(code: string): string {
  return LINK_ERRORS.get(code) ?? 'Calendar couldn’t be connected.';
}

/** A pending "Connect calendar" counts for this long (an abandoned one must not claim later links). */
const PENDING_MS = 15 * 60_000;

function remember(mailboxId: Mailbox['id'] | null) {
  try {
    if (mailboxId) sessionStorage.setItem(PENDING_KEY, `${mailboxId} ${Date.now()}`);
    else sessionStorage.removeItem(PENDING_KEY);
  } catch {
    // Storage unavailable: the result still lands, only without the message.
  }
}

function pending(): string | null {
  try {
    const [mailboxId, at] = (sessionStorage.getItem(PENDING_KEY) ?? '').split(' ');
    if (!mailboxId || !(Date.now() - Number(at) < PENDING_MS)) return null;
    return mailboxId;
  } catch {
    return null;
  }
}

/** Starts "Connect calendar" for one account. */
export async function connectCalendar(
  mailbox: Pick<Mailbox, 'id' | 'address'>,
): Promise<'redirected' | 'done' | 'opened'> {
  const host = getOAuthHost();
  if (host) {
    const row = mailStore().mailboxes.get(mailbox.id);
    const provider = row?.provider;
    if (provider !== 'gmail' && provider !== 'microsoft') {
      toast.error('Calendar wasn’t connected', { description: mailbox.address });
      return 'done';
    }
    // In the mailbox's own workspace (several workspaces).
    const organizationId = mailStore().workspaces ? row?.organizationId : undefined;
    const result = await host.link(provider, {
      calendarFor: mailbox.id,
      ...(organizationId ? { organizationId } : {}),
    });
    // A backend that finishes the flow in the browser: the calendar arrives in the feed.
    if (result.status === 'opened') {
      toast.info('Continue in your browser', {
        description: 'Calendar shows here once you finish signing in there.',
      });
      return 'opened';
    }
    await mailStore().resync();
    const after = mailStore().mailboxes.get(mailbox.id);
    if (after?.capabilities.calendar?.write)
      toast.success('Calendar connected', { description: mailbox.address });
    else toast.error('Calendar wasn’t connected', { description: mailbox.address });
    return 'done';
  }
  const start = await besideMail().api.connectCalendar(mailbox.id, 'web');
  remember(mailbox.id);
  // Leaving the page drops the in-memory outbox: let queued changes reach the server first.
  await existingMailStore()?.outbox.sent();
  window.location.assign(start.authorizeUrl);
  return 'redirected';
}

/**
 * Back from the provider in a browser: when a "Connect calendar" is pending, say how it went and
 * go to Accounts. Other links (adding an account) are left to their own screens.
 */
export function ConnectCalendarReturn() {
  const navigate = useNavigate();
  const handled = useRef(false);
  useEffect(() => {
    if (handled.current) return;
    const expected = pending();
    if (!expected) return;
    const params = new URLSearchParams(LANDING_SEARCH || window.location.search);
    const linked = params.get('linked');
    const error = params.get('linkError');
    if (!linked && !error) return;
    handled.current = true;
    remember(null);
    // Another account linked (adding an account): not this flow's result.
    if (linked && linked !== expected) return;
    // The connected mailbox's own Accounts (several workspaces: its workspace's Mailboxes).
    const done = () => void navigate({ ...accountsLink({ mailboxId: expected }), replace: true });
    if (error) {
      toast.error('Calendar wasn’t connected', { description: linkErrorText(error) });
      done();
      return;
    }
    const store = mailStore();
    void store.resync().then(() => {
      const box = isId(linked, 'mbx') ? store.mailboxes.get(linked) : undefined;
      if (linked === expected && box?.capabilities.calendar?.write) {
        toast.success('Calendar connected', { description: box.address });
      } else {
        toast.error('Calendar wasn’t connected', { description: linkErrorText('scope_missing') });
      }
      done();
    });
  }, [navigate]);
  return null;
}
