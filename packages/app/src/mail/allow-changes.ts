// SPDX-License-Identifier: AGPL-3.0-only

// "Allow changes": re-consent through the normal linking flow so the grant gains write scope
// (Gmail `gmail.modify`, Graph `Mail.ReadWrite`). Re-linking updates `capabilities.write`.
import { createMailApi, type ApiClient, type WorkspaceApiClient } from '@cophrase/client';
import type { Mailbox } from '@cophrase/contracts';
import type { Id } from '@cophrase/ids';
import { toast } from '@cophrase/ui';
import { useSyncExternalStore } from 'react';
import { getOAuthHost } from '../api.ts';
import { currentSettingsScope } from '../workspace/scope.tsx';
import { apiFor } from '../workspace/set.ts';
import { googleClientFor, mailLinkingOf, readGoogleApps } from './google-app.ts';
import { existingMailStore, mailStore } from './store.ts';

/**
 * Starts an OAuth link: in the desktop shell through its bridge (`opened` when it goes on in the
 * system browser), in a browser by navigating. The mailbox is linked in the workspace of `api`
 * (the server takes it from the link request): by default the settings page's workspace, else
 * the home.
 */
export async function startOAuth(
  provider: 'gmail' | 'microsoft',
  api?: ApiClient,
  /** The linked account being reconnected: it stays possible while new links are switched off. */
  loginHint?: string,
  /**
   * One of the person's saved OAuth clients to sign in with. Without it a Gmail sign-in goes
   * through the app the account was linked with, else the server's own client (`googleClientFor`).
   */
  oauthClientId?: Id<'oac'>,
): Promise<'redirected' | 'done' | 'opened'> {
  const scope = currentSettingsScope();
  const via = api ?? (scope.key ? scope.api : undefined);
  const organizationId = via
    ? ((via as Partial<WorkspaceApiClient>).organizationId ?? undefined)
    : undefined;
  const client =
    oauthClientId ??
    (provider === 'gmail' ? await ownGoogleClient(via ?? scope.api, loginHint) : undefined);
  const host = getOAuthHost();
  if (host) {
    const result = await host.link(provider, {
      ...(organizationId ? { organizationId } : {}),
      ...(loginHint ? { loginHint } : {}),
      ...(client ? { oauthClientId: client } : {}),
    });
    // A backend that finishes the flow in the browser: the mailbox arrives in the feed.
    if (result.status === 'opened') {
      toast.info('Continue in your browser', {
        description: 'The account appears here once you finish signing in there.',
      });
      return 'opened';
    }
    await mailStore().resync();
    return 'done';
  }
  const start = await (via ? createMailApi(via) : mailStore().mail).oauth.start(provider, 'web', {
    ...(loginHint ? { loginHint } : {}),
    ...(client ? { oauthClientId: client } : {}),
  });
  // Leaving the page drops the in-memory outbox: let queued changes reach the server first.
  await existingMailStore()?.outbox.sent();
  window.location.assign(start.authorizeUrl);
  return 'redirected';
}

/** The saved Google app a sign-in that names none goes through, where own apps are offered. */
async function ownGoogleClient(api: ApiClient, address?: string): Promise<Id<'oac'> | undefined> {
  const linking = mailLinkingOf(await api.capabilities.get());
  if (!linking.ownClients) return undefined;
  const { apps } = await readGoogleApps(api);
  const hint = address?.trim().toLowerCase();
  const mailbox = hint
    ? [...(existingMailStore()?.mailboxes.state.values() ?? [])].find(
        (box) => box.provider === 'gmail' && box.address.toLowerCase() === hint,
      )
    : undefined;
  return googleClientFor(linking, apps, mailbox?.id);
}

/** Re-consent for one mailbox (OAuth providers only). */
export function allowChanges(
  mailbox: Pick<Mailbox, 'provider'> & Partial<Pick<Mailbox, 'organizationId' | 'address'>>,
): Promise<'redirected' | 'done' | 'opened'> {
  if (mailbox.provider === 'imap') return Promise.resolve('done');
  // Re-linked in the mailbox's own workspace.
  return startOAuth(
    mailbox.provider,
    mailbox.organizationId ? apiFor(mailbox.organizationId) : undefined,
    mailbox.address,
  );
}

// The prompt shown when an action targets a read-only mailbox.
let prompt: { mailboxIds: readonly string[] } | null = null;
const listeners = new Set<() => void>();

export function promptAllowChanges(mailboxIds: readonly string[]) {
  prompt = { mailboxIds: [...new Set(mailboxIds)] };
  for (const listener of listeners) listener();
}

export function closeAllowChangesPrompt() {
  prompt = null;
  for (const listener of listeners) listener();
}

export function useAllowChangesPrompt() {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => prompt,
  );
}
