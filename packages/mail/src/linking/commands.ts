// SPDX-License-Identifier: AGPL-3.0-only

// Linking commands: `mail.mailbox.link_imap` (validate by logging in with the IMAP adapter under
// the host policy, then store the password through the broker) and bring-your-own OAuth clients.
// Network work and encryption run in `prepare`, outside the command's transaction.
import { organizationScope } from '@cophrase/db';
import {
  CreateOAuthClientPayload,
  DeleteOAuthClientPayload,
  LinkImapPayload,
  MAIL_COMMANDS,
  type MailboxCapabilities,
} from '@cophrase/contracts';
import { ProviderError } from '@cophrase/mail-providers';
import { createImapAdapter } from '@cophrase/mail-providers/imap';
import { ServerError, defineCommand, type RequestContext } from '@cophrase/server';
import { eq, ne, sql } from 'drizzle-orm';
import {
  deleteSecret,
  insertSecret,
  newSecretRef,
  seal,
  SECRET_KIND,
  type PasswordSecret,
} from '../broker/secrets.ts';
import { SELF_BROKER } from '../broker/self-broker.ts';
import { oauthClients } from '../oauth-schema.ts';
import {
  assertMayLinkMailbox,
  lockMemberLinks,
  mailboxLimitError,
  mailboxLimitReached,
  syncTargetFor,
} from '../limits.ts';
import { createMailbox } from '../repository.ts';
import { mailboxes } from '../schema.ts';
import { defaultScheduleSync } from './oauth-flow.ts';
import { imapHostPolicy, type LinkingOptions } from './options.ts';
import { servicesAfterGrant, servicesCommands } from './services.ts';
import { assertAccountLinkable } from './uniqueness.ts';
import { checkSmtpLogin, setSmtpCommand, smtpLinkFailure } from './smtp.ts';

/** Why an IMAP link was refused (`details.reason`). */
export type ImapLinkFailure =
  'auth_failed' | 'host_not_allowed' | 'tls_required' | 'certificate_invalid' | 'unreachable';

function imapFailure(error: unknown): ServerError {
  const reason: ImapLinkFailure =
    error instanceof ProviderError
      ? error.code === 'auth_expired' || error.code === 'auth_revoked'
        ? 'auth_failed'
        : /not allowed/.test(error.message)
          ? 'host_not_allowed'
          : /certificate/.test(error.message)
            ? 'certificate_invalid'
            : /secure connection|TLS/.test(error.message)
              ? 'tls_required'
              : 'unreachable'
      : 'unreachable';
  const messages: Record<ImapLinkFailure, string> = {
    auth_failed: 'The IMAP server rejected the username or password',
    host_not_allowed: 'This IMAP server address or port is not allowed',
    tls_required: 'The IMAP server did not offer a secure connection',
    certificate_invalid: 'The IMAP server certificate is not valid for this host',
    unreachable: 'Could not connect to the IMAP server',
  };
  return new ServerError(
    reason === 'unreachable' ? 'provider_error' : 'bad_request',
    messages[reason],
    {
      reason,
    },
  );
}

export { imapHostPolicy };

/** Why a CalDAV calendar could not be added at link time (`details.reason`). */
export type CalDavLinkFailure =
  'caldav_not_supported' | 'caldav_auth_failed' | 'caldav_not_found' | 'caldav_unreachable';

/** Checks the CalDAV login of an IMAP link that asks for the calendar too. */
async function checkCalDav(
  options: LinkingOptions,
  ctx: Pick<RequestContext, 'deployment'>,
  payload: {
    address: string;
    username: string;
    password: string;
    caldav: { url: string; username?: string | undefined };
  },
): Promise<NonNullable<MailboxCapabilities['calendar']>> {
  const refuse = (reason: CalDavLinkFailure, message: string): never => {
    throw new ServerError('bad_request', message, { reason });
  };
  if (!options.caldav) refuse('caldav_not_supported', 'This server does not sync CalDAV calendars');
  const url = new URL(payload.caldav.url);
  if (url.protocol !== 'https:' && !options.caldav!.allowHttp) {
    refuse('caldav_not_found', 'The calendar server must use HTTPS');
  }
  const status = await options.caldav!.verify({
    url: payload.caldav.url,
    username: payload.caldav.username ?? payload.username,
    password: payload.password,
    address: payload.address,
    publicOnly: ctx.deployment === 'remote',
  });
  if (status === 'auth_failed') {
    refuse('caldav_auth_failed', 'The calendar server rejected the login or password');
  }
  if (status === 'not_found') refuse('caldav_not_found', 'No calendar account at this address');
  if (status === 'unreachable')
    refuse('caldav_unreachable', 'Could not connect to the calendar server');
  return { read: true, write: true, conference: null, sendUpdatesChoice: false };
}

export function linkingCommands(options: LinkingOptions) {
  const broker = options.broker;
  const scheduleSync = options.scheduleSync ?? defaultScheduleSync;

  const linkImap = defineCommand({
    type: MAIL_COMMANDS.linkImap,
    apiScope: 'person',
    payload: LinkImapPayload,
    secretPayloadFields: ['password', 'smtpPassword'],
    async prepare(ctx, payload) {
      const adapter = createImapAdapter(
        {
          credentials: {
            kind: 'password',
            username: payload.username,
            getPassword: () => Promise.resolve(payload.password),
            imap: payload.imap,
          },
        },
        {
          ...imapHostPolicy(options, ctx),
          address: payload.address,
          displayName: payload.displayName ?? null,
        },
      );
      let capabilities: MailboxCapabilities;
      try {
        // Connects, upgrades or requires TLS, and logs in: the credential works.
        await adapter.serverFeatures();
        capabilities = adapter.capabilities;
      } catch (error) {
        throw imapFailure(error);
      } finally {
        await adapter.close().catch(() => {});
      }
      // SMTP, when given: its login is checked the same way (no mail is sent).
      capabilities = { ...capabilities, send: false };
      if (payload.smtp) {
        const check = await checkSmtpLogin(options, ctx, {
          server: payload.smtp,
          username: payload.smtpUsername ?? payload.username,
          password: payload.smtpPassword ?? payload.password,
        });
        if (check.status !== 'ok') throw smtpLinkFailure(check.status);
        capabilities = {
          ...capabilities,
          send: true,
          maxAttachmentBytes: check.maxAttachmentBytes,
        };
      }
      // The calendar, when asked for: the CalDAV login is checked with the same password.
      if (payload.caldav) {
        capabilities = {
          ...capabilities,
          calendar: await checkCalDav(options, ctx, payload as typeof payload & { caldav: object }),
        };
      }
      const ref = newSecretRef({
        organizationId: ctx.organizationId,
        owner: ctx.userId,
        kind: SECRET_KIND.imapPassword,
      });
      const secret: PasswordSecret = {
        v: 1,
        password: payload.password,
        ...(payload.smtp && payload.smtpPassword ? { smtpPassword: payload.smtpPassword } : {}),
      };
      const sealed = await seal(broker.cipher, ref, secret);
      return { sealed, capabilities };
    },
    async handle(ctx, payload, tx, prepared) {
      // One link of this member at a time when the workspace limits them: the count below and the
      // insert can't interleave with another link's.
      if (options.limits) await lockMemberLinks(tx, ctx);
      const [taken] = await tx
        .select({ id: mailboxes.id, ownerUserId: mailboxes.ownerUserId })
        .from(mailboxes)
        .where(organizationScope(ctx).where(mailboxes, eq(mailboxes.id, payload.mailboxId)));
      if (taken) throw new ServerError('conflict', 'Mailbox id is already used');
      const [duplicate] = await tx
        .select({ id: mailboxes.id })
        .from(mailboxes)
        .where(
          organizationScope(ctx.organizationId).where(
            mailboxes,
            eq(mailboxes.ownerUserId, ctx.userId),
            eq(mailboxes.provider, 'imap'),
            sql`lower(${mailboxes.address}) = lower(${payload.address})`,
            ne(mailboxes.status, 'removing'),
          ),
        );
      if (duplicate) {
        throw new ServerError('conflict', 'This mailbox is already linked', {
          mailboxId: duplicate.id,
        });
      }
      // One link per person (across their workspaces) and per workspace (across its members).
      await assertAccountLinkable(tx, {
        organizationId: ctx.organizationId,
        userId: ctx.userId,
        provider: 'imap',
        address: payload.address,
      });
      await assertMayLinkMailbox(options.workspacePolicy, tx, ctx.organizationId);
      const max = await mailboxLimitReached(options.limits, tx, ctx);
      if (max !== null) throw mailboxLimitError(max);
      const syncTargetSince = await syncTargetFor(
        options.limits,
        tx,
        ctx.organizationId,
        (options.now ?? Date.now)(),
      );
      const secretId = await insertSecret(tx, prepared.sealed);
      // Calendar on when its login was checked, as for an OAuth grant with calendar scopes.
      const services = servicesAfterGrant(['mail'], null, prepared.capabilities);
      await createMailbox(
        tx,
        {
          id: payload.mailboxId,
          organizationId: ctx.organizationId,
          ownerUserId: ctx.userId,
          provider: 'imap',
          address: payload.address,
          displayName: payload.displayName ?? null,
          status: 'connecting',
          capabilities: prepared.capabilities,
          services: services.services,
          authMethod: 'password',
          credentialBroker: SELF_BROKER,
          credentialRef: secretId,
          providerConfig: {
            imap: payload.imap,
            ...(payload.smtp ? { smtp: payload.smtp } : {}),
            ...(payload.smtp && payload.smtpUsername ? { smtpUsername: payload.smtpUsername } : {}),
            username: payload.username,
            ...(prepared.capabilities.calendar && payload.caldav
              ? {
                  caldav: {
                    url: payload.caldav.url,
                    username: payload.caldav.username ?? payload.username,
                  },
                }
              : {}),
          },
          ...(syncTargetSince ? { syncTargetSince } : {}),
        },
        { actor: ctx.actor },
      );
      const ref = { id: payload.mailboxId, organizationId: ctx.organizationId };
      await scheduleSync(tx, ref);
      if (services.reason) {
        await options.onServicesChanged?.(tx, {
          mailbox: ref,
          before: ['mail'],
          after: services.services,
          reason: services.reason,
        });
      }
      return { mailboxId: payload.mailboxId };
    },
  });

  const createOAuthClient = defineCommand({
    type: MAIL_COMMANDS.createOAuthClient,
    apiScope: 'person',
    payload: CreateOAuthClientPayload,
    secretPayloadFields: ['clientSecret'],
    async prepare(ctx, payload) {
      if (!payload.clientSecret) return null;
      const ref = newSecretRef({
        organizationId: ctx.organizationId,
        owner: ctx.userId,
        kind: SECRET_KIND.oauthClientSecret,
      });
      return seal(broker.cipher, ref, { v: 1, clientSecret: payload.clientSecret });
    },
    async handle(ctx, payload, tx, sealed) {
      if (payload.kind === 'web' && !sealed) {
        throw new ServerError('bad_request', 'A web-application client needs its client secret');
      }
      const secretId = sealed ? await insertSecret(tx, sealed) : null;
      await tx.insert(oauthClients).values(
        organizationScope(ctx.organizationId).values({
          id: payload.id,
          ownerUserId: ctx.userId,
          provider: payload.provider,
          kind: payload.kind,
          clientId: payload.clientId,
          clientSecretRef: secretId,
        }),
      );
      return { id: payload.id };
    },
  });

  const deleteOAuthClient = defineCommand({
    type: MAIL_COMMANDS.deleteOAuthClient,
    apiScope: 'person',
    payload: DeleteOAuthClientPayload,
    async handle(ctx, payload, tx) {
      const [row] = await tx
        .delete(oauthClients)
        .where(
          organizationScope(ctx.organizationId).where(
            oauthClients,
            eq(oauthClients.id, payload.id),
            eq(oauthClients.ownerUserId, ctx.userId),
          ),
        )
        .returning();
      if (!row) throw new ServerError('not_found', 'OAuth client not found');
      if (row.clientSecretRef) {
        await deleteSecret(tx, ctx.organizationId, row.clientSecretRef);
      }
      // Mailboxes linked with it are marked `reconnect_required` at their next refresh.
      return { id: payload.id };
    },
  });

  return [
    linkImap,
    setSmtpCommand(options),
    createOAuthClient,
    deleteOAuthClient,
    ...servicesCommands(options),
  ] as const;
}
