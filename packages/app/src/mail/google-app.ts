// SPDX-License-Identifier: AGPL-3.0-only

// "Use your own Google app": linking Gmail with an OAuth client the person registered in their
// own Google Cloud project. Offered by the desktop app's own server only (`mailLinking.ownClients`
// on an embedded deployment); the main way to link Gmail when that server has no built-in Google
// client. The screen is routes/settings/google-app.tsx.
import { createMailApi, type ApiClient, type WorkspaceApiClient } from '@cophrase/client';
import {
  MailLinkingCapability,
  type CapabilitiesResponse,
  type OAuthClientSummary,
} from '@cophrase/contracts';
import type { Id } from '@cophrase/ids';
import { useQuery } from '@tanstack/react-query';
import { useCapabilities } from '../data.ts';
import { UserFacingError } from '../errors.ts';
import { useSettingsScope } from '../workspace/scope.tsx';

export interface MailLinking {
  /** The person may save their own Google OAuth clients and link Gmail with them. */
  ownClients: boolean;
  /** The server has a Google client of its own: "Continue with Google" works without setup. */
  builtInGoogle: boolean;
  /** The server has a Microsoft client of its own; without one, Microsoft sign-in is not offered. */
  builtInMicrosoft: boolean;
}

/**
 * What `/v1/capabilities` says about linking with Google and Microsoft. A server that says
 * nothing has its own clients.
 */
export function mailLinkingOf(capabilities: CapabilitiesResponse | undefined): MailLinking {
  const parsed = MailLinkingCapability.safeParse(capabilities?.capabilities.mailLinking);
  if (!parsed.success) return { ownClients: false, builtInGoogle: true, builtInMicrosoft: true };
  return {
    // Only from the server built into the app, whatever another server reports.
    ownClients: capabilities?.deployment === 'embedded' && parsed.data.ownClients,
    builtInGoogle: parsed.data.builtIn.gmail,
    builtInMicrosoft: parsed.data.builtIn.microsoft,
  };
}

export function useMailLinking(): MailLinking {
  return mailLinkingOf(useCapabilities().data);
}

/** The saved clients this screen is about: Google apps of the desktop kind. */
export function googleApps(clients: readonly OAuthClientSummary[]): OAuthClientSummary[] {
  return clients.filter((client) => client.provider === 'gmail' && client.kind === 'desktop');
}

export const GOOGLE_APPS_QUERY = 'mail-oauth-clients';

/** The saved Google apps and the scopes a link requests, read only where they are offered. */
export function useGoogleApps(enabled: boolean, api?: ApiClient) {
  const scope = useSettingsScope();
  const via = api ?? scope.api;
  return useQuery({
    queryKey: [GOOGLE_APPS_QUERY, workspaceOf(via) ?? scope.key],
    queryFn: () => readGoogleApps(via),
    enabled,
  });
}

function workspaceOf(api: ApiClient): string | undefined {
  return (api as Partial<WorkspaceApiClient>).organizationId ?? undefined;
}

export async function readGoogleApps(api: ApiClient) {
  const { clients, scopes } = await createMailApi(api).oauth.clients();
  return { apps: googleApps(clients), scopes: scopes.gmail };
}

const GOOGLE_CLIENT_ID_SUFFIX = '.apps.googleusercontent.com';

/** What is wrong with a typed client ID, or null. Catches a secret pasted into the wrong field. */
export function googleClientIdProblem(
  value: string,
  saved: readonly Pick<OAuthClientSummary, 'clientId'>[] = [],
): string | null {
  const clientId = value.trim();
  if (!clientId) return 'Enter the client ID.';
  if (!clientId.endsWith(GOOGLE_CLIENT_ID_SUFFIX) || clientId === GOOGLE_CLIENT_ID_SUFFIX)
    return `A Google client ID ends with ${GOOGLE_CLIENT_ID_SUFFIX}`;
  if (/\s/.test(clientId)) return 'A client ID has no spaces.';
  if (saved.some((client) => client.clientId === clientId)) return 'This app is already saved.';
  return null;
}

export const NO_GOOGLE_APP_MESSAGE =
  'Add your own Google app in Settings → Accounts to connect Gmail.';

/**
 * The client a Gmail sign-in that names none goes through (a reconnect, "Allow changes"): the
 * saved app the account was linked with, else the server's own client, else the newest saved app
 * (`apps` is newest first). `undefined` is the server's own client; with nothing to sign in with,
 * an error to show.
 */
export function googleClientFor(
  linking: Pick<MailLinking, 'ownClients' | 'builtInGoogle'>,
  apps: readonly Pick<OAuthClientSummary, 'id' | 'mailboxIds'>[],
  mailboxId?: string,
): Id<'oac'> | undefined {
  if (!linking.ownClients) return undefined;
  const linkedWith = mailboxId
    ? apps.find((app) => (app.mailboxIds as readonly string[]).includes(mailboxId))
    : undefined;
  if (linkedWith) return linkedWith.id;
  if (linking.builtInGoogle) return undefined;
  if (apps[0]) return apps[0].id;
  throw new UserFacingError(NO_GOOGLE_APP_MESSAGE);
}
