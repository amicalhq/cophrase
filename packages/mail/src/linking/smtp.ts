// SPDX-License-Identifier: AGPL-3.0-only

// SMTP for IMAP mailboxes: the login check shared by `mail.mailbox.link_imap` and
// `mail.mailbox.set_smtp`, and the `set_smtp` command. The check connects under the IMAP host
// policy, requires TLS and logs in; it never sends mail. Network work and encryption run in
// `prepare`, outside the command's transaction; nothing is stored unless the login worked.
//
// Credentials: the IMAP username and password unless a separate SMTP login is given. A separate
// SMTP password is stored encrypted in the mailbox's own credential secret (`smtpPassword` next to
// the IMAP password), so it shares that secret's row binding, key rotation and deletion.
import { organizationScope } from '@cophrase/db';
import {
  MAIL_COMMANDS,
  SetSmtpPayload,
  type MailboxCapabilities,
  type SetSmtpResult,
  type SmtpServer,
} from '@cophrase/contracts';
import type { Id } from '@cophrase/ids';
import {
  attachmentLimitFromSize,
  verifySmtp,
  type SmtpCheckStatus,
} from '@cophrase/mail-providers/imap';
import {
  KeyUnavailableError,
  ServerError,
  defineCommand,
  keysUnavailable,
  type RequestContext,
} from '@cophrase/server';
import { eq } from 'drizzle-orm';
import { isIP } from 'node:net';
import {
  SECRET_KIND,
  openSecret,
  replaceSecret,
  seal,
  type PasswordSecret,
  type SealedSecret,
  type SecretRef,
} from '../broker/secrets.ts';
import { SELF_BROKER } from '../broker/self-broker.ts';
import { setMailboxStatus } from '../repository.ts';
import { mailboxes } from '../schema.ts';
import { ensureSendJobTx } from '../send/state.ts';
import { imapHostPolicy, type LinkingOptions } from './options.ts';

export interface SmtpCheck {
  status: SmtpCheckStatus;
  /** `capabilities.maxAttachmentBytes` from the server's SIZE (25 MB without one). */
  maxAttachmentBytes: number;
}

/** Checks an SMTP login under the deployment's host policy (no mail is sent). */
export async function checkSmtpLogin(
  options: LinkingOptions,
  ctx: Pick<RequestContext, 'deployment'>,
  login: { server: SmtpServer; username: string; password: string },
): Promise<SmtpCheck> {
  const imap = imapHostPolicy(options, ctx) ?? {};
  const result = await verifySmtp(login, {
    ...options.smtp,
    ...(imap.hostPolicy ? { hostPolicy: imap.hostPolicy } : {}),
    ...(imap.resolveHost ? { resolveHost: imap.resolveHost } : {}),
  });
  return {
    status: result.status,
    maxAttachmentBytes: attachmentLimitFromSize(result.maxMessageBytes),
  };
}

const SMTP_MESSAGES: Record<Exclude<SmtpCheckStatus, 'ok'>, string> = {
  auth_failed: 'The SMTP server rejected the username or password',
  tls_required: 'The SMTP server did not offer a secure connection',
  certificate_invalid:
    "The SMTP server's certificate is not valid for this host name (expired, untrusted or issued for another name)",
  unreachable: 'Could not connect to the SMTP server',
  host_refused: 'This SMTP server address or port is not allowed',
};

/** `link_imap` with a failed SMTP check: rejected, with `details.reason` `smtp_<status>`. */
export function smtpLinkFailure(status: Exclude<SmtpCheckStatus, 'ok'>): ServerError {
  return new ServerError(
    status === 'unreachable' ? 'provider_error' : 'bad_request',
    SMTP_MESSAGES[status],
    { reason: `smtp_${status}` },
  );
}

function normalizeHost(host: string): string {
  return host
    .trim()
    .replace(/^\[(.*)\]$/, '$1')
    .replace(/\.$/, '')
    .toLowerCase();
}

/** First labels of IMAP hosts, and of the SMTP hosts conventionally beside them. */
const IMAP_LABELS = new Set(['imap', 'imaps', 'imap4', 'mail']);
const SMTP_LABELS = new Set(['smtp', 'smtps', 'mail', 'submission', 'send']);

/**
 * Whether `host` may receive the stored IMAP password without the caller typing it: the IMAP
 * host itself, or its conventional SMTP sibling (`imap.example.com` → `smtp.example.com`: the
 * IMAP host's first label is an IMAP name, the target's an SMTP name, and the rest, at least two
 * labels, is identical). IP literals match only exactly. Anything else needs the password typed.
 * Only the sibling with a conventional SMTP label qualifies, never an arbitrary one, so under a
 * shared suffix (`imap.<suffix>`) the name allowed is the one the suffix's own operator holds.
 */
export function relatedHost(host: string, imapHost: string | undefined): boolean {
  if (!imapHost) return false;
  const target = normalizeHost(host);
  const imap = normalizeHost(imapHost);
  if (target === imap) return true;
  if (isIP(target) !== 0 || isIP(imap) !== 0) return false;
  const [targetFirst = '', ...targetRest] = target.split('.');
  const [imapFirst = '', ...imapRest] = imap.split('.');
  return (
    IMAP_LABELS.has(imapFirst) &&
    SMTP_LABELS.has(targetFirst) &&
    imapRest.length >= 2 &&
    targetRest.join('.') === imapRest.join('.')
  );
}

type Prepared =
  | { status: Exclude<SmtpCheckStatus, 'ok' | 'certificate_invalid'> }
  | {
      status: 'ok';
      sealed: SealedSecret;
      credentialRef: Id<'sec'>;
      maxAttachmentBytes: number;
    };

export function setSmtpCommand(options: LinkingOptions) {
  const broker = options.broker;
  return defineCommand({
    type: MAIL_COMMANDS.setSmtp,
    apiScope: 'person',
    payload: SetSmtpPayload,
    secretPayloadFields: ['password'],
    async prepare(ctx, payload): Promise<Prepared> {
      const [row] = await broker.db
        .select()
        .from(mailboxes)
        .where(
          organizationScope(ctx.organizationId).where(
            mailboxes,
            eq(mailboxes.id, payload.mailboxId),
            eq(mailboxes.ownerUserId, ctx.userId),
          ),
        );
      if (!row || row.status === 'removing')
        throw new ServerError('not_found', 'Mailbox not found');
      if (
        row.provider !== 'imap' ||
        row.authMethod !== 'password' ||
        row.credentialBroker !== SELF_BROKER ||
        !row.credentialRef
      )
        throw new ServerError(
          'bad_request',
          'Only IMAP mailboxes signed in with a password use SMTP',
        );
      const ref: SecretRef = {
        id: row.credentialRef as Id<'sec'>,
        organizationId: row.organizationId,
        owner: row.ownerUserId ?? row.organizationId,
        kind: SECRET_KIND.imapPassword,
      };
      const current = await openSecret<PasswordSecret>(broker.db, broker.cipher, ref).catch(
        (error: unknown) => {
          // The server's keys failing is not the mailbox's fault: no reconnect prompt.
          if (error instanceof KeyUnavailableError) throw keysUnavailable();
          throw new ServerError('conflict', 'The mailbox needs to be reconnected');
        },
      );
      if (!current) throw new ServerError('conflict', 'The mailbox needs to be reconnected');
      // The stored password goes only to a server related to the IMAP one: anywhere else the
      // caller types it, so a hijacked session cannot point the stored secret at its own host.
      if (!payload.password && !relatedHost(payload.host, row.providerConfig.imap?.host))
        throw new ServerError('bad_request', 'Enter the password for this SMTP server', {
          reason: 'password_required',
        });
      // A new login name takes its own password: the stored one belongs to the current login.
      const currentLogin =
        row.providerConfig.smtpUsername ?? row.providerConfig.username ?? row.address;
      if (!payload.password && payload.username && payload.username !== currentLogin)
        throw new ServerError('bad_request', 'Enter the password for this SMTP login', {
          reason: 'password_required',
        });
      const check = await checkSmtpLogin(options, ctx, {
        server: { host: payload.host, port: payload.port, security: payload.security },
        username: payload.username ?? row.providerConfig.username ?? row.address,
        password: payload.password ?? current.password,
      });
      // `set_smtp`'s result has no certificate status: a rejection names it instead, so the user
      // gets the fix (another host name, or the provider's certificate), never "unreachable".
      if (check.status === 'certificate_invalid')
        throw new ServerError('bad_request', SMTP_MESSAGES.certificate_invalid, {
          reason: 'certificate_invalid',
        });
      if (check.status !== 'ok') return { status: check.status };
      // The IMAP password stays; a separate SMTP password replaces (or, without one, clears)
      // the stored one.
      const next: PasswordSecret = {
        v: 1,
        password: current.password,
        ...(payload.password ? { smtpPassword: payload.password } : {}),
      };
      return {
        status: 'ok',
        sealed: await seal(broker.cipher, ref, next),
        credentialRef: ref.id,
        maxAttachmentBytes: check.maxAttachmentBytes,
      };
    },
    async handle(ctx, payload, tx, prepared): Promise<SetSmtpResult> {
      if (prepared.status !== 'ok') return { status: prepared.status };
      const [row] = await tx
        .select()
        .from(mailboxes)
        .where(
          organizationScope(ctx.organizationId).where(
            mailboxes,
            eq(mailboxes.id, payload.mailboxId),
            eq(mailboxes.ownerUserId, ctx.userId),
          ),
        )
        .for('update');
      if (!row || row.status === 'removing')
        throw new ServerError('not_found', 'Mailbox not found');
      // Re-linked or reconnected since the check: the sealed secret belongs to the old one.
      if (
        row.credentialRef !== prepared.credentialRef ||
        !(await replaceSecret(tx, prepared.sealed))
      )
        throw new ServerError('conflict', 'The mailbox changed; try again');
      const {
        smtpUsername: _previousUsername,
        smtpSavesSent: _previousHint,
        ...config
      } = row.providerConfig;
      // A corrected login ends the pause on this mailbox's queued sends.
      const { smtpLoginRejected, ...kept } = row.capabilities;
      const capabilities: MailboxCapabilities = {
        ...kept,
        send: true,
        maxAttachmentBytes: prepared.maxAttachmentBytes,
      };
      await tx
        .update(mailboxes)
        .set({
          providerConfig: {
            ...config,
            smtp: { host: payload.host, port: payload.port, security: payload.security },
            ...(payload.username ? { smtpUsername: payload.username } : {}),
          },
          capabilities,
        })
        .where(organizationScope(ctx).where(mailboxes, eq(mailboxes.id, row.id)));
      // Bumps the revision and sends the mailbox (with its capabilities) to clients.
      await setMailboxStatus(tx, { id: row.id, organizationId: ctx.organizationId }, row.status, {
        actor: ctx.actor,
      });
      if (smtpLoginRejected) await ensureSendJobTx(tx, row, new Date());
      return { status: 'ok' };
    },
  });
}
