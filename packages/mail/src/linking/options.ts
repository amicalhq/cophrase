// SPDX-License-Identifier: AGPL-3.0-only

// What the host supplies to link mailboxes: the credential broker (with its cipher and OAuth
// clients), URLs, the IMAP host policy and provider test overrides.
import type { Transaction } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import type { ImapAdapterOptions, SmtpTransportOptions } from '@cophrase/mail-providers/imap';
import type {
  FeatureFlagReader,
  RequestContext,
  WorkspaceLimitSource,
  WorkspacePolicy,
} from '@cophrase/server';
import type { SelfBroker } from '../broker/self-broker.ts';
import type { ServicesHook } from './services.ts';

/**
 * The IMAP (and SMTP) host policy: a server outside the app (`deployment: 'remote'`) never reaches
 * private addresses unless the host passes its own policy.
 */
export function imapHostPolicy(
  options: LinkingOptions,
  ctx: Pick<RequestContext, 'deployment'>,
): LinkingOptions['imap'] {
  const imap = options.imap ?? {};
  if (ctx.deployment === 'remote' && !imap.hostPolicy) {
    return { ...imap, hostPolicy: { allowPrivate: false } };
  }
  return imap;
}

export interface CalDavLinkCheck {
  url: string;
  username: string;
  password: string;
  address: string;
  /** Only public addresses may be reached: set outside the app (`deployment: 'remote'`). */
  publicOnly: boolean;
}

export type CalDavLinkStatus = 'ok' | 'auth_failed' | 'not_found' | 'unreachable';

export interface LinkingOptions {
  /** Stores and refreshes credentials; the same instance serves the sync engine. */
  broker: SelfBroker;
  /**
   * The server's public URL: web flows redirect to
   * `<publicUrl>/connect/callback/<provider>`, which must be registered with the client.
   */
  publicUrl: string;
  /**
   * Where the browser goes after the web callback: `?linked=<mailboxId>` or
   * `?linkError=<code>` is appended. Default: `<publicUrl>/`.
   */
  appReturnUrl?: string;
  /**
   * Where a browser that reaches the callback of a flow that does not return to `appReturnUrl`
   * (one started by an app client over the network, or one of a return kind the identity
   * provider names) without a caller goes to identify itself, given by the identity a host uses.
   * When it shares the server's origin, `?next=` brings the browser back to the callback. Without
   * it, such a callback answers 401: the result page says the browser could not be matched, and
   * a flow with a linked redirect ends with `error=sign_in_required`. The flow is kept until it
   * expires.
   */
  signInUrl?: string;
  /** The text of the pages that point the browser at `signInUrl`. Default: neutral text. */
  identityText?: IdentityPageText;
  /**
   * Absolute URLs, by return kind (`RequestContext.client.flowReturn`), where a flow of that kind
   * ends once the browser is done with it: `?flow=<flow id>` is appended, and `&error=<code>`
   * when linking failed (`sign_in_required` when the browser had no caller and `signInUrl` is on
   * another origin). A kind without one ends on the result page.
   */
  linkedRedirects?: Readonly<Record<string, string>>;
  /**
   * IMAP connection rules. Outside the app the default is `{ allowPrivate: false }` (SSRF guard;
   * see `imapHostPolicy`); the desktop app omits it so a local mail bridge on 127.0.0.1 works. Plus
   * test TLS options.
   */
  imap?: Pick<ImapAdapterOptions, 'hostPolicy' | 'resolveHost' | 'tls' | 'connectionTimeout'>;
  /**
   * SMTP login checks: TLS options and timeout (tests). The host policy is `imap.hostPolicy`;
   * ports are 465 and 587 (`extraPorts` lets tests reach a local server; 25 is never allowed).
   */
  smtp?: Pick<
    SmtpTransportOptions,
    'tls' | 'connectionTimeout' | 'extraPorts' | 'createConnection'
  >;
  /**
   * Feature flags: Gmail and Outlook linking refuse when their flag is off (`MAIL_LINK_FLAGS`).
   * The linking routes pass the server's; without it every provider is allowed.
   */
  features?: Pick<FeatureFlagReader, 'enabled'>;
  /** Pending authorization lifetime. Default 10 minutes. */
  flowTtlMs?: number;
  /** Provider API base URLs, for fakes. */
  gmailBaseUrl?: string;
  graphBaseUrl?: string;
  /**
   * Queues the new mailbox's first sync, inside the linking transaction. Default: a
   * `mail.sync` job with `{ mailboxId }`.
   */
  scheduleSync?: (
    tx: Transaction,
    mailbox: { id: Id<'mbx'>; organizationId: Id<'org'> },
  ) => Promise<void>;
  /** Called after a mailbox got new credentials (a re-link), e.g. to drop cached adapters. */
  onCredentialsChanged?: (mailboxId: Id<'mbx'>) => Promise<void> | void;
  /**
   * Called inside the transaction that changed a mailbox's services or calendar capability
   * (link, re-consent, `mail.mailbox.set_services`, a calendar scope refusal), so the calendar
   * module can start, or stop and purge. A throw rolls the mail change back: compose it through
   * `isolateServicesHook`, which runs it in a savepoint and hands failures to the host to log
   * and defer.
   */
  onServicesChanged?: ServicesHook;
  /**
   * CalDAV calendars for password mailboxes (iCloud): the login check `link_imap` runs when the
   * link asks for the calendar too (the calendar module's `verifyCalDavLogin`). Without it such a
   * link is refused. `allowHttp` (tests, local servers) lets a plain-HTTP entry point through;
   * leave it unset wherever only public hosts may be reached.
   */
  caldav?: {
    verify: (input: CalDavLinkCheck) => Promise<CalDavLinkStatus>;
    allowHttp?: boolean;
  };
  /**
   * The workspace's limits (the host's limit source): a link past the member's mailbox count is refused, and a new
   * mailbox is indexed back as far as the window allows. Default: no limits.
   */
  limits?: WorkspaceLimitSource;
  /**
   * The host's workspace policy: a new mailbox is linked only when it answers yes (its reason
   * passed through on refusal), and an OAuth completion is refused in a suspended workspace.
   * Default: none (always allowed).
   */
  workspacePolicy?: Pick<WorkspacePolicy, 'canLinkMailbox' | 'access'>;
  /**
   * Whether the caller's IMAP mailbox waits for its password to arrive on its own, as
   * `mail.mailbox.transfer_password` (one brought in without its credential, by an import for
   * example). The command is offered only with it.
   */
  awaitsPassword?: AwaitsPassword;
  now?: () => number;
}

/**
 * The text of the callback pages a host with its own identity shows (`LinkingOptions.signInUrl`).
 * Each field given replaces the neutral default.
 */
export interface IdentityPageText {
  /** The title of the page that points the browser at `signInUrl`. */
  title?: string;
  /** Its prompt when `signInUrl` shares the server's origin (the browser comes back by itself). */
  prompt?: string;
  /** Its prompt when `signInUrl` is on another origin (the page then offers to continue). */
  promptThenContinue?: string;
  /** The label of the link to `signInUrl`. */
  link?: string;
  /** The `user_mismatch` refusal: the browser is identified as someone else than the flow's user. */
  userMismatch?: string;
}

/** See `LinkingOptions.awaitsPassword`. */
export type AwaitsPassword = (
  tx: Transaction,
  caller: { organizationId: Id<'org'>; userId: Id<'usr'> },
  mailboxId: Id<'mbx'>,
) => Promise<boolean>;
