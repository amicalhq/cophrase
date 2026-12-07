// SPDX-License-Identifier: AGPL-3.0-only

import { canAllowChanges, type ApiClient } from '@cophrase/client';
import type { Mailbox } from '@cophrase/contracts';
import { MAIL_COMMANDS, MAIL_LINK_FLAGS, SetSmtpResult, featureEnabled } from '@cophrase/contracts';
import { isId, newId } from '@cophrase/ids';
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  Badge,
  Button,
  Card,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DropdownMenuItem,
  DropdownMenuSeparator,
  Input,
  Label,
  MailboxDot,
  Notice,
  PROVIDER_LABELS,
  ProviderIcon,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  SettingsEmpty,
  SettingsListRow,
  SettingsRowMenu,
  SettingsSection,
  SignInButton,
  ProviderLogo,
  cn,
  SkeletonRows,
  Switch,
  toast,
  WorkspaceIcon,
} from '@cophrase/ui';
import { IconArrowLeft, IconCheck, IconMailPlus, IconPlus } from '@tabler/icons-react';
import { useNavigate } from '@tanstack/react-router';
import { useEffect, useId, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import type { WorkspaceSummary } from '@cophrase/contracts';
import { startOAuth } from '../../mail/allow-changes.ts';
import { connectCalendar } from '../../calendar/connect.tsx';
import { useCapabilities, useServer, useSession } from '../../data.ts';
import { listTime } from '../../mail/format.ts';
import { useMailboxes, type MailboxEntry } from '../../mail/hooks.ts';
import { existingMailStore, mailStore } from '../../mail/store.ts';
import { WorkspaceScope, currentSettingsScope } from '../../workspace/scope.tsx';
import { apiFor, useWorkspaceMode, useWorkspaceSummaries } from '../../workspace/set.ts';
import {
  accountDetailsLabel,
  ownedByLine,
  Region,
  useMailboxOwnerNames,
  useWorkspaceMarks,
} from '../../extension/use.tsx';
import { AccountDetailsDialog, moveAccount } from './account-details.tsx';
import { GoogleAppDialog, GoogleAppSection } from './google-app.tsx';
import { mailLinkingOf, useMailLinking } from '../../mail/google-app.ts';
import { OfflineNotice } from '../../offline.tsx';
import {
  imapLinkMessage,
  oauthErrorText,
  reasonOf,
  refusalError,
  userMessage,
} from '../../errors.ts';
import { LinkRefusalDialog, linkRefusalOf, type LinkRefusal } from '../../mail/link-refusal.tsx';
import {
  IMAP_PRESETS,
  otherProviderFor,
  presetForAddress,
  type ImapPreset,
  type ImapPresetKey,
} from '../../mail/imap-presets.ts';

export interface AccountsSearch {
  /** Open Add account at its first step (several workspaces: which workspace). */
  add?: boolean | undefined;
  /** Open Add account at "Connect an account", adding to this workspace. */
  addTo?: string | undefined;
  /** Scroll to this account's row and highlight it (a Reconnect or Set up sending link). */
  focus?: string | undefined;
  /** Scroll to this workspace's accounts (several workspaces). */
  workspace?: string | undefined;
  /** Set by the OAuth callback: the linked mailbox, or an error code. */
  linked?: string | undefined;
  error?: string | undefined;
}

export function validateAccountsSearch(search: Record<string, unknown>): AccountsSearch {
  return {
    add: search.add === true || search.add === 'true' ? true : undefined,
    addTo: typeof search.addTo === 'string' ? search.addTo : undefined,
    focus: typeof search.focus === 'string' ? search.focus : undefined,
    workspace: typeof search.workspace === 'string' ? search.workspace : undefined,
    linked: typeof search.linked === 'string' ? search.linked : undefined,
    error: typeof search.error === 'string' ? search.error : undefined,
  };
}

/** What the account's sync is doing, in a few words. */
export function statusText(mailbox: Mailbox): { text: string; tone: 'ok' | 'busy' | 'attention' } {
  const sync = mailbox.sync;
  if (mailbox.capabilities.smtpLoginRejected && mailbox.status !== 'reconnect_required')
    return { text: 'SMTP login rejected. Sending is paused.', tone: 'attention' };
  switch (mailbox.status) {
    case 'connecting':
      return { text: 'Connecting…', tone: 'busy' };
    case 'syncing':
      return {
        text:
          sync.messagesSynced > 0
            ? `Syncing · ${sync.messagesSynced.toLocaleString()} messages`
            : 'Syncing…',
        tone: 'busy',
      };
    case 'reconnect_required':
      return { text: 'Sign-in expired. Reconnect to keep syncing.', tone: 'attention' };
    case 'error':
      return { text: 'Sync stopped after an error.', tone: 'attention' };
    case 'removing':
      return { text: 'Removing…', tone: 'busy' };
    case 'ready':
      return {
        text: sync.lastSyncedAt ? `Synced ${listTime(sync.lastSyncedAt)}` : 'Synced',
        tone: 'ok',
      };
  }
}

/**
 * Sends an account command: one about a mailbox to the mailbox's workspace; one that links a new
 * mailbox to `target` (the workspace chosen in Add account), else the settings page's workspace
 * (the home outside a workspace's page).
 */
async function sendCommand(type: string, payload: unknown, target?: ApiClient): Promise<unknown> {
  const mailboxId = (payload as { mailboxId?: string } | null)?.mailboxId;
  const api =
    target ??
    (mailboxId
      ? apiFor(existingMailStore()?.workspaces?.ofMailbox(mailboxId))
      : currentSettingsScope().api);
  const response = await api.commands.send({ type, payload });
  if (response.status === 'rejected') throw refusalError(response.error);
  return response.result;
}

/** SMTP submission ports; the security follows the port and is never chosen separately. */
type SmtpPort = 465 | 587;
const SMTP_PORTS = [
  { value: '465', label: '465 (SSL/TLS)' },
  { value: '587', label: '587 (STARTTLS)' },
];
function smtpServer(host: string, port: SmtpPort) {
  return { host, port, security: port === 465 ? ('tls' as const) : ('starttls' as const) };
}

/** What a `mail.mailbox.set_smtp` check result means, for anything but `ok`. */
const SMTP_RESULT_MESSAGES: Record<Exclude<SetSmtpResult['status'], 'ok'>, string> = {
  auth_failed: 'The SMTP server rejected the username or password',
  tls_required: 'The SMTP server did not offer a secure connection',
  unreachable: 'Could not connect to the SMTP server',
  host_refused: 'This SMTP server address or port is not allowed',
};

/** The SMTP server and port fields, shared by the add-account form and the sending dialog. */
function SmtpServerFields({
  field,
  port,
  onPortChange,
  required,
  defaultHost,
}: {
  field: (name: string) => string;
  port: SmtpPort;
  onPortChange: (port: SmtpPort) => void;
  required?: boolean;
  /** A server to start with (a preset the person moved away from). */
  defaultHost?: string;
}) {
  return (
    <>
      <Field label="SMTP server" htmlFor={field('smtpHost')}>
        <Input
          id={field('smtpHost')}
          name="smtpHost"
          defaultValue={defaultHost}
          required={required}
          maxLength={253}
          placeholder="smtp.example.com"
        />
      </Field>
      <Field label="SMTP port" htmlFor={field('smtpPort')}>
        <Select
          items={SMTP_PORTS}
          value={String(port)}
          onValueChange={(value) => onPortChange(value === '587' ? 587 : 465)}
        >
          <SelectTrigger id={field('smtpPort')} className="w-full">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {SMTP_PORTS.map((choice) => (
              <SelectItem key={choice.value} value={choice.value}>
                {choice.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </Field>
    </>
  );
}

/** The SMTP username and password fields; never prefilled, so a password is never echoed. */
function SmtpLoginFields({
  field,
  required,
}: {
  field: (name: string) => string;
  required?: boolean;
}) {
  return (
    <>
      <Field label="SMTP username" htmlFor={field('smtpUsername')}>
        <Input
          id={field('smtpUsername')}
          name="smtpUsername"
          required={required}
          autoComplete="off"
          placeholder={required ? undefined : 'Same as the IMAP username'}
        />
      </Field>
      <Field label="SMTP password" htmlFor={field('smtpPassword')}>
        <Input
          id={field('smtpPassword')}
          name="smtpPassword"
          type="password"
          required={required}
          autoComplete="new-password"
          placeholder={required ? undefined : 'Same as the IMAP password'}
        />
      </Field>
    </>
  );
}

function ImapForm({
  onBack,
  onDone,
  standalone = false,
  preset: initialPreset,
  api,
}: {
  onBack: () => void;
  onDone: () => void;
  /** The workspace the account is linked to; default the settings page's. */
  api?: ApiClient | undefined;
  /** Opened on its own (not as step 2 after the provider choice): no step label, Cancel. */
  standalone?: boolean;
  /** A known provider: its servers are filled in and only the address and password are asked. */
  preset?: ImapPresetKey;
}) {
  const id = useId();
  const [preset, setPreset] = useState<ImapPreset | undefined>(
    initialPreset ? IMAP_PRESETS[initialPreset] : undefined,
  );
  // The preset an address typed into the plain form belongs to, offered as a switch.
  const [suggested, setSuggested] = useState<ImapPreset | undefined>(undefined);
  // The address as typed, for the preset form's warning about another provider's address.
  const [typedAddress, setTypedAddress] = useState('');
  const otherProvider = preset ? otherProviderFor(preset, typedAddress) : undefined;
  const offeredOAuth = useOfferedOAuthProviders();
  const otherOAuth = otherProvider ? OAUTH_FOR_PROVIDER[otherProvider] : undefined;
  // An address from Google or Microsoft typed into a preset's form: sign in with them instead.
  const [connecting, setConnecting] = useState(false);
  const connectOther = async (provider: 'gmail' | 'microsoft', name: string) => {
    if (connecting) return;
    setConnecting(true);
    try {
      const result = await startOAuth(provider, api);
      if (result !== 'redirected') onDone();
    } catch (cause) {
      toast.error(`Couldn’t connect to ${name}`, { description: userMessage(cause) });
    } finally {
      setConnecting(false);
    }
  };
  // The password, kept across a switch between the preset and the full form, which render it
  // in different places.
  const [password, setPassword] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The preset's login was refused: offer the full form, where the username can be changed.
  const [presetRefused, setPresetRefused] = useState(false);
  // The servers of a preset left for the full form, as the form's starting values.
  const [prefill, setPrefill] = useState<ImapPreset | undefined>(undefined);
  const [security, setSecurity] = useState<'tls' | 'starttls'>('tls');
  const [smtpPort, setSmtpPort] = useState<SmtpPort>(465);
  const [smtpLogin, setSmtpLogin] = useState(false);
  const [refusal, setRefusal] = useState<LinkRefusal | null>(null);
  // The preset's calendar, synced with the same password (on by default), and its login when
  // the Apple Account email differs from the mail address.
  const [syncCalendar, setSyncCalendar] = useState(true);
  const [calendarRefused, setCalendarRefused] = useState(false);
  const calendar = preset?.calendar && syncCalendar ? preset.calendar : undefined;

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const raw = (name: string) => {
      const value = form.get(name);
      return typeof value === 'string' ? value : '';
    };
    const text = (name: string) => raw(name).trim();
    const address = text('address');
    const port = Number(text('port') || (security === 'tls' ? 993 : 143));
    // No SMTP server: the account is added without sending, which can be set up later.
    const smtpHost = text('smtpHost');
    // A preset sends its own servers; the login is the address, for IMAP and SMTP alike.
    const servers = preset
      ? { imap: preset.imap, username: address, smtp: preset.smtp }
      : {
          imap: { host: text('host'), port, security },
          username: text('username') || address,
          ...(smtpHost ? { smtp: smtpServer(smtpHost, smtpPort) } : {}),
          ...(smtpHost && smtpLogin
            ? { smtpUsername: text('smtpUsername'), smtpPassword: raw('smtpPassword') }
            : // A preset's SMTP server left as filled in: its login is the full address, even
              // when the IMAP username was shortened to the name before the @.
              smtpHost && prefill && smtpHost === prefill.smtp.host
              ? { smtpUsername: address, smtpPassword: raw('password') }
              : {}),
        };
    setPending(true);
    setError(null);
    setPresetRefused(false);
    setCalendarRefused(false);
    const calendarLogin = text('calendarUsername');
    try {
      await sendCommand(
        MAIL_COMMANDS.linkImap,
        {
          mailboxId: newId('mbx'),
          address,
          ...(text('displayName') ? { displayName: text('displayName') } : {}),
          ...servers,
          password: raw('password'),
          ...(calendar
            ? {
                caldav: {
                  url: calendar.url,
                  ...(calendarLogin && calendarLogin !== address
                    ? { username: calendarLogin }
                    : {}),
                },
              }
            : {}),
        },
        api,
      );
      await mailStore().resync();
      toast.success('Account added', { description: `${address} is syncing.` });
      onDone();
    } catch (cause) {
      // A link rule's refusal is a dialog saying where the account already is.
      const refused = linkRefusalOf(cause);
      if (refused) setRefusal(refused);
      else {
        setError(imapLinkMessage(cause, preset?.key));
        setPresetRefused(preset !== undefined && reasonOf(cause) === 'auth_failed');
        setCalendarRefused(reasonOf(cause) === 'caldav_auth_failed');
      }
    } finally {
      setPending(false);
    }
  };

  const field = (name: string) => `${id}-${name}`;
  return (
    <form onSubmit={(event) => void submit(event)} className="grid gap-5" data-testid="imap-form">
      <DialogHeader>
        <DialogTitle>{preset ? `Connect ${preset.name}` : 'Connect an IMAP account'}</DialogTitle>
        <DialogDescription>
          {preset ? (
            <>
              {preset.passwordHint}{' '}
              <a
                href={preset.passwordHelpUrl}
                target="_blank"
                rel="noreferrer"
                className="text-fg underline underline-offset-2"
              >
                How to create one
              </a>
              . It is stored encrypted.
            </>
          ) : (
            'Use an app password if your provider offers one. It is stored encrypted.'
          )}
        </DialogDescription>
      </DialogHeader>
      <FormGroup title="Account">
        <Field label="Email address" htmlFor={field('address')}>
          <Input
            id={field('address')}
            name="address"
            type="email"
            required
            autoComplete="email"
            placeholder={preset ? `you@${preset.domains[0]}` : undefined}
            aria-describedby={
              preset && otherProvider
                ? field('address-warning')
                : !preset && suggested
                  ? field('preset-hint')
                  : undefined
            }
            onChange={(event) => {
              const value = event.currentTarget.value;
              setTypedAddress(value);
              if (!preset) setSuggested(presetForAddress(value));
            }}
          />
        </Field>
        {/* One live region that stays mounted, so text added to it is announced. */}
        <div role="status" className="contents">
          {preset && otherProvider ? (
            <div
              id={field('address-warning')}
              className="grid gap-1.5 rounded-md border border-warning/25 bg-warning-soft px-3 py-2 text-xs text-warning-text"
              data-testid="imap-preset-address-warning"
            >
              <p>
                <span className="font-medium">
                  This is a {otherProvider} address, not an iCloud Mail address.
                </span>{' '}
                {preset.name} needs your iCloud address (such as name@{preset.domains[0]}), even
                when your Apple Account uses {otherProvider}.
              </p>
              {otherOAuth && offeredOAuth.has(otherOAuth) ? (
                <button
                  type="button"
                  className="justify-self-start font-medium underline underline-offset-2"
                  disabled={connecting}
                  onClick={() => void connectOther(otherOAuth, otherProvider)}
                >
                  Add it as a {otherProvider} account instead
                </button>
              ) : (
                <button
                  type="button"
                  className="justify-self-start font-medium underline underline-offset-2"
                  onClick={() => setPreset(undefined)}
                >
                  Add it as another IMAP account instead
                </button>
              )}
            </div>
          ) : null}
          {!preset && suggested ? (
            <p
              id={field('preset-hint')}
              className="text-xs text-fg-secondary"
              data-testid="imap-preset-hint"
            >
              This is an {suggested.name} address.{' '}
              <button
                type="button"
                className="font-medium text-fg underline underline-offset-2"
                onClick={() => {
                  setPreset(suggested);
                  setSuggested(undefined);
                  setError(null);
                }}
              >
                Use {suggested.name} settings
              </button>
            </p>
          ) : null}
        </div>
        <Field label="Name" hint="Optional" htmlFor={field('displayName')}>
          <Input id={field('displayName')} name="displayName" maxLength={120} />
        </Field>
        {preset ? (
          <Field label={preset.passwordLabel} htmlFor={field('password')}>
            <Input
              id={field('password')}
              name="password"
              type="password"
              required
              autoComplete="current-password"
              value={password}
              onChange={(event) => setPassword(event.currentTarget.value)}
              placeholder="xxxx-xxxx-xxxx-xxxx"
            />
          </Field>
        ) : null}
      </FormGroup>
      {preset?.calendar ? (
        <FormGroup title="Calendar" data-testid="imap-preset-calendar">
          <label
            htmlFor={field('syncCalendar')}
            className="flex items-center gap-2 text-ui text-fg-secondary"
          >
            <input
              id={field('syncCalendar')}
              type="checkbox"
              checked={syncCalendar}
              onChange={(event) => {
                setSyncCalendar(event.currentTarget.checked);
                setCalendarRefused(false);
              }}
              className="size-3.5 cursor-pointer accent-brand"
            />
            Also sync {preset.calendar.name} with this password
          </label>
          {syncCalendar ? (
            <Field
              label="Apple Account email"
              hint="Optional. Only if it differs from the address above"
              htmlFor={field('calendarUsername')}
            >
              <Input
                id={field('calendarUsername')}
                name="calendarUsername"
                type="email"
                autoComplete="username"
                aria-invalid={calendarRefused || undefined}
              />
            </Field>
          ) : null}
        </FormGroup>
      ) : null}
      {preset ? (
        <p className="text-xs text-fg-tertiary" data-testid="imap-preset-servers">
          Servers: {preset.imap.host} and {preset.smtp.host}
          {calendar ? ` (calendar: ${new URL(calendar.url).host})` : ''}. Sending is set up too.
        </p>
      ) : (
        <>
          <FormGroup title="Incoming mail (IMAP)">
            <Field label="IMAP server" htmlFor={field('host')}>
              <Input
                id={field('host')}
                name="host"
                required
                placeholder="imap.example.com"
                defaultValue={prefill?.imap.host}
              />
            </Field>
            <div className="grid grid-cols-2 gap-2">
              <Field label="Security" htmlFor={field('security')}>
                <Select
                  items={{ tls: 'TLS', starttls: 'STARTTLS' }}
                  value={security}
                  onValueChange={(value) => setSecurity(value === 'starttls' ? 'starttls' : 'tls')}
                >
                  <SelectTrigger id={field('security')} className="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="tls">TLS</SelectItem>
                    <SelectItem value="starttls">STARTTLS</SelectItem>
                  </SelectContent>
                </Select>
              </Field>
              <Field label="Port" htmlFor={field('port')}>
                <Input
                  id={field('port')}
                  name="port"
                  inputMode="numeric"
                  pattern="[0-9]*"
                  placeholder={security === 'tls' ? '993' : '143'}
                />
              </Field>
            </div>
            <div className="grid gap-2 sm:grid-cols-2">
              <Field label="Username" htmlFor={field('username')}>
                <Input
                  id={field('username')}
                  name="username"
                  autoComplete="username"
                  placeholder={prefill ? 'Try the name before the @' : 'Your email address'}
                />
              </Field>
              <Field label="Password" htmlFor={field('password')}>
                <Input
                  id={field('password')}
                  name="password"
                  type="password"
                  required
                  autoComplete="current-password"
                  value={password}
                  onChange={(event) => setPassword(event.currentTarget.value)}
                />
              </Field>
            </div>
          </FormGroup>
          <FormGroup
            title="Sending (SMTP)"
            hint="Optional. Leave the server empty to set up sending later."
            data-testid="imap-smtp"
          >
            <SmtpServerFields
              field={field}
              port={smtpPort}
              onPortChange={setSmtpPort}
              required={smtpLogin}
              defaultHost={prefill?.smtp.host}
            />
            <label
              htmlFor={field('smtpLogin')}
              className="flex items-center gap-2 text-ui text-fg-secondary"
            >
              <input
                id={field('smtpLogin')}
                type="checkbox"
                checked={smtpLogin}
                onChange={(event) => setSmtpLogin(event.currentTarget.checked)}
                className="size-3.5 cursor-pointer accent-brand"
              />
              Use a different SMTP login
            </label>
            {smtpLogin ? <SmtpLoginFields field={field} required /> : null}
          </FormGroup>
        </>
      )}
      {error && presetRefused && preset ? (
        <div role="alert" data-testid="imap-error" className="grid gap-2 text-ui">
          <p className="font-medium text-destructive">{error}</p>
          <ul className="grid list-disc gap-1 ps-4 text-fg-secondary">
            {preset.loginChecks.map((check) => (
              <li key={check}>{check}</li>
            ))}
          </ul>
          <button
            type="button"
            className="justify-self-start text-fg-secondary underline underline-offset-2 hover:text-fg"
            onClick={() => {
              setPrefill(preset);
              setSecurity(preset.imap.security);
              setSmtpPort(preset.smtp.port);
              setPreset(undefined);
              setPresetRefused(false);
              setError(null);
            }}
          >
            Still failing? Enter the server settings yourself
          </button>
        </div>
      ) : error && calendarRefused && preset?.calendar ? (
        <p role="alert" data-testid="imap-error" className="text-ui text-destructive">
          {preset.calendar.name} didn’t accept this login. If your Apple Account uses another email,
          enter it above, or turn the calendar off to add only mail.
        </p>
      ) : error ? (
        <p role="alert" data-testid="imap-error" className="text-ui text-destructive">
          {error}
        </p>
      ) : null}
      <DialogFooter>
        <Button type="button" variant="ghost" onClick={onBack} className="sm:me-auto">
          {standalone ? null : <IconArrowLeft stroke={1.75} />}
          {standalone ? 'Cancel' : 'Back'}
        </Button>
        <Button type="submit" disabled={pending}>
          {pending ? 'Connecting…' : 'Add account'}
        </Button>
      </DialogFooter>
      <LinkRefusalDialog refusal={refusal} onClose={() => setRefusal(null)} />
    </form>
  );
}

/** A labelled group of fields in a dialog form. */
function FormGroup({
  title,
  hint,
  children,
  ...props
}: {
  title: string;
  hint?: string;
  children: ReactNode;
  'data-testid'?: string;
}) {
  return (
    <fieldset className="grid gap-3" {...props}>
      <legend className="mb-3 grid gap-0.5">
        <span className="text-ui font-medium text-fg">{title}</span>
        {hint ? <span className="text-xs text-fg-tertiary">{hint}</span> : null}
      </legend>
      {children}
    </fieldset>
  );
}

/** One labelled field. */
function Field({
  label,
  hint,
  htmlFor,
  children,
}: {
  label: string;
  hint?: string;
  htmlFor: string;
  children: ReactNode;
}) {
  return (
    <div className="grid gap-1.5">
      <Label htmlFor={htmlFor} className="text-xs text-fg-secondary">
        {label}
        {hint ? <span className="font-normal text-fg-tertiary">{hint}</span> : null}
      </Label>
      {children}
    </div>
  );
}

/**
 * The OAuth providers this workspace may link (their `MAIL_LINK_FLAGS` feature flags). None
 * until capabilities load, so a provider switched off never flashes up.
 */
export function useOfferedOAuthProviders(): ReadonlySet<'gmail' | 'microsoft'> {
  const capabilities = useCapabilities().data;
  if (!capabilities) return new Set();
  // Microsoft sign-in needs a client of the server's own; Google has another way in without one.
  const { builtInMicrosoft } = mailLinkingOf(capabilities);
  return new Set(
    (['gmail', 'microsoft'] as const).filter(
      (provider) =>
        featureEnabled(capabilities.features, MAIL_LINK_FLAGS[provider]) &&
        (provider !== 'microsoft' || builtInMicrosoft),
    ),
  );
}

/** Providers named by `otherProviderFor` that have their own sign-in here. */
const OAUTH_FOR_PROVIDER: Partial<Record<string, 'gmail' | 'microsoft'>> = {
  Gmail: 'gmail',
  Outlook: 'microsoft',
};

const OAUTH_BUTTONS: { provider: 'gmail' | 'microsoft'; label: string; brand: string }[] = [
  { provider: 'gmail', label: 'Continue with Google', brand: 'Google' },
  { provider: 'microsoft', label: 'Continue with Microsoft', brand: 'Microsoft' },
];

/**
 * The ways to link a mail account, as full-width sign-in buttons: Google and Microsoft start
 * their sign-in at once, IMAP calls `onImap` (the caller shows the IMAP form). Used by first-run
 * setup and by the add-account dialog in Settings, so both look the same.
 */
export function ProviderButtons({
  onImap,
  onStarted,
  size,
  className,
  api,
}: {
  /** The workspace the account is linked to; default the settings page's (else the home). */
  api?: ApiClient | undefined;
  /**
   * Shows "iCloud Mail" and "Other email (IMAP)", called with the preset (or none) when one is
   * chosen; leave out where IMAP can't help (calendar).
   */
  onImap?: (preset?: ImapPresetKey) => void;
  /** A sign-in finished in place or went on in the system browser (not a page redirect). */
  onStarted?: () => void;
  size?: 'default' | 'sm';
  className?: string;
}) {
  const [pending, setPending] = useState<'gmail' | 'microsoft' | null>(null);
  const offered = useOfferedOAuthProviders();
  // Without a Google client of the server's own, Gmail connects through one of the person's.
  const linking = useMailLinking();
  const [googleApp, setGoogleApp] = useState(false);
  const oauth = async (provider: 'gmail' | 'microsoft', brand: string) => {
    if (provider === 'gmail' && linking.ownClients && !linking.builtInGoogle) {
      setGoogleApp(true);
      return;
    }
    setPending(provider);
    try {
      const result = await startOAuth(provider, api);
      if (result !== 'redirected') onStarted?.();
    } catch (cause) {
      toast.error(`Couldn’t connect to ${brand}`, { description: userMessage(cause) });
    } finally {
      setPending(null);
    }
  };
  return (
    <div className={cn('grid gap-2', className)} data-testid="provider-buttons">
      {OAUTH_BUTTONS.filter(({ provider }) => offered.has(provider)).map(
        ({ provider, label, brand }) => (
          <SignInButton
            key={provider}
            provider={provider}
            size={size}
            disabled={pending !== null}
            onClick={() => void oauth(provider, brand)}
          >
            {pending === provider ? 'Opening sign-in…' : label}
          </SignInButton>
        ),
      )}
      {onImap ? (
        <>
          <SignInButton
            provider="icloud"
            size={size}
            disabled={pending !== null}
            onClick={() => onImap('icloud')}
          >
            Continue with iCloud Mail
          </SignInButton>
          <SignInButton
            provider="imap"
            size={size}
            disabled={pending !== null}
            onClick={() => onImap()}
          >
            Other email (IMAP)
          </SignInButton>
        </>
      ) : null}
      <GoogleAppDialog
        open={googleApp}
        onOpenChange={setGoogleApp}
        api={api}
        onLinked={() => onStarted?.()}
      />
    </div>
  );
}

/**
 * The ways to add an account with a calendar (the calendar's empty states): the OAuth providers
 * offered here, iCloud and other IMAP accounts with CalDAV, whose form opens in a dialog.
 */
export function CalendarAccountButtons({
  size,
  className,
}: {
  size?: 'default' | 'sm';
  className?: string;
}) {
  const [imap, setImap] = useState<{ open: boolean; preset?: ImapPresetKey }>({ open: false });
  return (
    <>
      <ProviderButtons
        {...(size ? { size } : {})}
        {...(className ? { className } : {})}
        onImap={(preset) => setImap(preset ? { open: true, preset } : { open: true })}
      />
      <ImapDialog
        open={imap.open}
        onOpenChange={(open) => setImap((current) => ({ ...current, open }))}
        {...(imap.preset ? { preset: imap.preset } : {})}
      />
    </>
  );
}

/** The IMAP form on its own in a dialog (first-run setup, where the provider buttons are inline). */
export function ImapDialog({
  open,
  onOpenChange,
  preset,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** A known provider whose servers the form fills in. */
  preset?: ImapPresetKey;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-11/12 overflow-y-auto sm:max-w-md" data-testid="imap-dialog">
        <ImapForm
          // A new form per choice, so a preset never carries over to the plain form.
          key={preset ?? 'imap'}
          preset={preset}
          standalone
          onBack={() => onOpenChange(false)}
          onDone={() => onOpenChange(false)}
        />
      </DialogContent>
    </Dialog>
  );
}

/** "Personal", "Workspace", or "Workspace · 4 people": what kind of workspace this is. */
export function workspaceKind(summary: WorkspaceSummary): string {
  if (summary.home) return 'Personal';
  const count = summary.memberCount;
  return count > 1 ? `Workspace · ${count.toLocaleString()} people` : 'Workspace';
}

/** Step 1 with several workspaces: which one the account is for. */
function WorkspaceChoice({
  workspaces,
  value,
  onChange,
}: {
  workspaces: readonly WorkspaceSummary[];
  value: string | undefined;
  onChange: (organizationId: string) => void;
}) {
  const label = useId();
  return (
    <div
      role="radiogroup"
      aria-labelledby={label}
      className="grid gap-1.5"
      data-testid="add-account-workspaces"
    >
      <span id={label} className="sr-only">
        Workspace
      </span>
      {workspaces.map((summary) => {
        const id = summary.organization.id;
        const selected = id === value;
        return (
          <button
            key={id}
            type="button"
            role="radio"
            aria-checked={selected}
            data-testid="add-account-workspace"
            data-workspace={id}
            onClick={() => onChange(id)}
            className={cn(
              'flex items-center gap-3 rounded-md border px-3 py-2.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-focus',
              selected
                ? 'border-transparent bg-accent-soft ring-1 ring-accent'
                : 'border-border hover:bg-hover',
            )}
          >
            <WorkspaceIcon
              workspace={{
                id,
                name: summary.organization.name,
                image: summary.organization.logo ?? null,
              }}
              size={20}
            />
            <span className="flex min-w-0 flex-1 flex-col">
              <span className="truncate text-ui font-medium text-fg">
                {summary.organization.name}
              </span>
              <span className="text-xs text-fg-tertiary">{workspaceKind(summary)}</span>
            </span>
            {selected ? (
              <IconCheck className="size-4 shrink-0 text-accent-text" stroke={2} />
            ) : null}
          </button>
        );
      })}
    </div>
  );
}

/**
 * Add account. With several workspaces and `chooseWorkspace`, step 1 asks which workspace it is
 * for (`workspaceId` preselected, else the home); step 2, "Connect an account", says where it goes
 * ("Adding to X · Change") and offers the providers. Opened for one workspace (a section's +, its
 * empty state), or with a single workspace, it starts at step 2. The account is linked to the
 * workspace shown.
 */
export function AddAccountDialog({
  open,
  onOpenChange,
  workspaceId,
  chooseWorkspace = false,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The workspace to add to (several workspaces); preselected in step 1. */
  workspaceId?: string | undefined;
  /** Start at step 1, the workspace choice. */
  chooseWorkspace?: boolean;
}) {
  const multi = useWorkspaceMode() === 'multi';
  const summaries = useWorkspaceSummaries();
  const marks = useWorkspaceMarks();
  // A workspace the server suspended, or one an extension locked, can't take an account.
  const usable = summaries.filter(
    (summary) => summary.access.state !== 'suspended' && !marks(summary.organization.id)?.locked,
  );
  // The workspace asked for, if it is listed and usable; else the home (or the first usable).
  const initial = () =>
    usable.find((s) => s.organization.id === workspaceId)?.organization.id ??
    (usable.find((s) => s.home) ?? usable[0])?.organization.id;
  const [step, setStep] = useState<'workspace' | 'choose' | 'imap' | ImapPresetKey>('choose');
  const [target, setTarget] = useState<string | undefined>(initial);
  useEffect(() => {
    if (!open) return;
    setTarget(initial());
    setStep(multi && chooseWorkspace ? 'workspace' : 'choose');
    // Only on opening: later changes of the list don't move the person's choice.
  }, [open]);
  const chosen = multi ? usable.find((s) => s.organization.id === target) : undefined;
  // Several workspaces: the chosen workspace's client, so the link lands there.
  const api = chosen ? apiFor(chosen.organization.id) : undefined;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="max-h-11/12 overflow-y-auto sm:max-w-md"
        data-testid="add-account-dialog"
        data-step={step === 'workspace' ? 'workspace' : step === 'choose' ? 'provider' : 'imap'}
        data-workspace={chosen?.organization.id}
      >
        {step === 'workspace' ? (
          <>
            <DialogHeader>
              <DialogTitle>Which workspace is this account for?</DialogTitle>
              <DialogDescription>
                Its mail shows in that workspace. An account lives in one workspace at a time.
              </DialogDescription>
            </DialogHeader>
            <WorkspaceChoice workspaces={usable} value={target} onChange={setTarget} />
            <DialogFooter>
              <Button
                type="button"
                disabled={!chosen}
                onClick={() => setStep('choose')}
                data-testid="add-account-continue"
              >
                Continue
              </Button>
            </DialogFooter>
          </>
        ) : step !== 'choose' ? (
          <ImapForm
            key={step}
            preset={step === 'imap' ? undefined : step}
            api={api}
            onBack={() => setStep('choose')}
            onDone={() => onOpenChange(false)}
          />
        ) : (
          <>
            <DialogHeader>
              <DialogTitle>Connect an account</DialogTitle>
              {chosen ? (
                <DialogDescription data-testid="add-account-target">
                  Adding to <span className="font-medium text-fg">{chosen.organization.name}</span>{' '}
                  ·{' '}
                  <button
                    type="button"
                    className="text-accent-text underline-offset-2 hover:underline"
                    onClick={() => setStep('workspace')}
                    data-testid="add-account-change"
                  >
                    Change
                  </button>
                </DialogDescription>
              ) : (
                <DialogDescription>Choose where your mail is.</DialogDescription>
              )}
            </DialogHeader>
            <ProviderButtons
              api={api}
              onImap={(preset) => setStep(preset ?? 'imap')}
              onStarted={() => onOpenChange(false)}
            />
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}

function RemoveDialog({
  entry,
  onOpenChange,
}: {
  entry: MailboxEntry | undefined;
  onOpenChange: (open: boolean) => void;
}) {
  const [pending, setPending] = useState(false);
  const remove = async () => {
    if (!entry) return;
    setPending(true);
    try {
      await sendCommand(MAIL_COMMANDS.remove, { mailboxId: entry.mailbox.id });
      toast.success('Account removed', { description: entry.mailbox.address });
      onOpenChange(false);
    } catch (cause) {
      toast.error('Couldn’t remove the account', {
        description: userMessage(cause),
      });
    } finally {
      setPending(false);
    }
  };
  return (
    <AlertDialog open={entry !== undefined} onOpenChange={onOpenChange}>
      <AlertDialogContent data-testid="remove-account-dialog">
        <AlertDialogHeader>
          <AlertDialogTitle>Remove {entry?.mailbox.address}?</AlertDialogTitle>
          <AlertDialogDescription>
            Its mail is deleted from CoPhrase. Nothing changes on your provider, and you can add the
            account again later.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <Button variant="destructive" disabled={pending} onClick={() => void remove()}>
            {pending ? 'Removing…' : 'Remove account'}
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

/** Add or change an IMAP mailbox's SMTP server; the server checks the login before saving. */
function SmtpDialog({
  entry,
  onOpenChange,
}: {
  entry: MailboxEntry | undefined;
  onOpenChange: (open: boolean) => void;
}) {
  const id = useId();
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [port, setPort] = useState<SmtpPort>(465);
  const mailboxId = entry?.mailbox.id;
  useEffect(() => {
    setMessage(null);
    setPort(465);
  }, [mailboxId]);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!entry) return;
    const form = new FormData(event.currentTarget);
    const value = (name: string) => {
      const raw = form.get(name);
      return typeof raw === 'string' ? raw : '';
    };
    const username = value('smtpUsername').trim();
    const password = value('smtpPassword');
    setPending(true);
    setMessage(null);
    try {
      const result = SetSmtpResult.parse(
        await sendCommand(MAIL_COMMANDS.setSmtp, {
          mailboxId: entry.mailbox.id,
          ...smtpServer(value('smtpHost').trim(), port),
          ...(username ? { username } : {}),
          ...(password ? { password } : {}),
        }),
      );
      if (result.status === 'ok') {
        toast.success('Sending is set up', { description: entry.mailbox.address });
        onOpenChange(false);
      } else {
        setMessage(SMTP_RESULT_MESSAGES[result.status]);
      }
    } catch (cause) {
      setMessage(userMessage(cause));
    } finally {
      setPending(false);
    }
  };

  const field = (name: string) => `${id}-${name}`;
  const sending = entry?.mailbox.capabilities.send === true;
  return (
    <Dialog open={entry !== undefined} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-11/12 overflow-y-auto sm:max-w-md" data-testid="smtp-dialog">
        <form onSubmit={(event) => void submit(event)} className="grid gap-4">
          <DialogHeader>
            <DialogTitle>{sending ? 'Change sending' : 'Set up sending'}</DialogTitle>
            <DialogDescription>
              The SMTP server {entry?.mailbox.address} sends through. The login is checked before
              anything is saved; leave it empty to use the IMAP login.
            </DialogDescription>
          </DialogHeader>
          <div className="grid gap-3">
            <SmtpServerFields field={field} port={port} onPortChange={setPort} required />
            <SmtpLoginFields field={field} />
          </div>
          {message ? (
            <p role="alert" data-testid="smtp-result" className="text-sm text-destructive">
              {message}
            </p>
          ) : null}
          <DialogFooter>
            <Button type="submit" disabled={pending}>
              {pending ? 'Checking…' : 'Save'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

async function setCalendarService(mailbox: Mailbox, on: boolean) {
  try {
    await sendCommand(MAIL_COMMANDS.setServices, {
      mailboxId: mailbox.id,
      services: on ? ['mail', 'calendar'] : ['mail'],
    });
    toast(on ? 'Calendar turned on' : 'Calendar turned off', { description: mailbox.address });
  } catch (cause) {
    toast.error('Couldn’t change calendar', {
      description: userMessage(cause),
    });
  }
}

/**
 * The account's calendar: a switch when the grant has calendar (on by default), "Connect
 * calendar" when it lacks calendar write (declined at link time, or an older link).
 */
function CalendarControl({ mailbox, onTurnOff }: { mailbox: Mailbox; onTurnOff: () => void }) {
  const [pending, setPending] = useState(false);
  const granted = mailbox.capabilities.calendar;
  const on = (mailbox.services ?? ['mail']).includes('calendar');
  if (!granted?.write) {
    return (
      <Button
        size="sm"
        variant="outline"
        data-testid="connect-calendar"
        disabled={pending}
        onClick={() => {
          setPending(true);
          connectCalendar(mailbox)
            .catch(() => toast.error('Couldn’t start sign-in. Try again.'))
            .finally(() => setPending(false));
        }}
      >
        <ProviderLogo provider={mailbox.provider} className="size-3.5" />
        {pending ? 'Opening sign-in…' : 'Connect calendar'}
      </Button>
    );
  }
  return (
    <label className="flex items-center gap-2 text-xs text-fg-tertiary">
      Calendar
      <Switch
        size="sm"
        aria-label={`Calendar for ${mailbox.address}`}
        data-testid="account-calendar"
        checked={on}
        onCheckedChange={(next) => (next ? void setCalendarService(mailbox, true) : onTurnOff())}
      />
    </label>
  );
}

function CalendarOffDialog({
  mailbox,
  onOpenChange,
}: {
  mailbox: Mailbox | undefined;
  onOpenChange: (open: boolean) => void;
}) {
  return (
    <AlertDialog open={mailbox !== undefined} onOpenChange={onOpenChange}>
      <AlertDialogContent data-testid="calendar-off-dialog">
        <AlertDialogHeader>
          <AlertDialogTitle>Turn off calendar for {mailbox?.address}?</AlertDialogTitle>
          <AlertDialogDescription>
            Its calendars leave CoPhrase and calendar changes not sent yet are dropped. Nothing is
            deleted in your calendar; turn it back on any time.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <Button
            variant="destructive"
            onClick={() => {
              if (mailbox) void setCalendarService(mailbox, false);
              onOpenChange(false);
            }}
          >
            Turn off
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

function AccountRow({
  entry,
  highlighted,
  first,
  last,
  onMove,
  onDetails,
  onRemove,
  onSetUpSending,
  onCalendarOff,
  calendarOffered,
}: {
  entry: MailboxEntry;
  /** Opened from a link about this account (Reconnect, Set up sending): scrolled to and marked. */
  highlighted: boolean;
  first: boolean;
  last: boolean;
  onMove: (delta: -1 | 1) => void;
  onDetails: () => void;
  onRemove: () => void;
  onSetUpSending: () => void;
  onCalendarOff: () => void;
  calendarOffered: boolean;
}) {
  const { mailbox } = entry;
  const status = statusText(mailbox);
  const reconnect = mailbox.status === 'reconnect_required' && mailbox.provider !== 'imap';
  const readOnly = !reconnect && canAllowChanges(mailbox);
  const imap = mailbox.provider === 'imap';
  const sending = mailbox.capabilities.send === true;
  const removing = mailbox.status === 'removing';
  const resync = async () => {
    try {
      await sendCommand(MAIL_COMMANDS.resync, { mailboxId: mailbox.id });
    } catch (cause) {
      toast.error('Couldn’t restart sync', {
        description: userMessage(cause),
      });
    }
  };
  const signIn = () =>
    void startOAuth(
      mailbox.provider as 'gmail' | 'microsoft',
      apiFor(mailbox.organizationId),
      mailbox.address,
    ).catch((cause: unknown) =>
      toast.error('Couldn’t start sign-in', { description: userMessage(cause) }),
    );
  return (
    <SettingsListRow
      data-testid="account-row"
      data-mailbox={mailbox.id}
      data-highlighted={highlighted || undefined}
      aria-current={highlighted || undefined}
      className={cn('scroll-mt-24 transition-colors', highlighted && 'bg-accent-soft')}
      leading={<ProviderIcon provider={mailbox.provider} className="size-7" />}
      title={
        <>
          <MailboxDot color={entry.color} />
          {/* The name wins the space; the address truncates first. */}
          <span className="max-w-2/3 shrink-0 truncate">{entry.name}</span>
          {entry.name !== mailbox.address ? (
            <span className="min-w-0 truncate font-normal text-fg-tertiary">{mailbox.address}</span>
          ) : null}
        </>
      }
      meta={
        <span
          data-testid="account-status"
          className={status.tone === 'attention' ? 'text-destructive' : undefined}
        >
          {PROVIDER_LABELS[mailbox.provider]} · {status.text}
          {readOnly ? <span data-testid="account-read-only"> · Read-only</span> : null}
          {mailbox.capabilities.move === false ? (
            <span data-testid="account-no-move">
              {' '}
              · Archive and move unavailable on this server
            </span>
          ) : null}
          {imap ? (
            <span data-testid="account-sending">
              {' '}
              · {sending ? 'Sending is set up' : 'Sending not set up'}
            </span>
          ) : null}
        </span>
      }
    >
      {removing ? null : (
        <Region name="settings.account.row" mailbox={mailbox} label={entry.name} />
      )}
      {calendarOffered && !imap && !removing && !reconnect ? (
        <CalendarControl mailbox={mailbox} onTurnOff={onCalendarOff} />
      ) : null}
      {imap && !sending && !removing ? (
        <Button size="sm" variant="outline" onClick={onSetUpSending}>
          Set up sending
        </Button>
      ) : null}
      {reconnect ? (
        <Button size="sm" variant="warning" onClick={signIn} data-testid="account-reconnect">
          <ProviderLogo provider={mailbox.provider} className="size-3.5" />
          Reconnect
        </Button>
      ) : readOnly ? (
        <Button size="sm" variant="outline" onClick={signIn}>
          <ProviderLogo provider={mailbox.provider} className="size-3.5" />
          Allow changes
        </Button>
      ) : status.tone === 'busy' ? (
        <Badge variant="secondary">Syncing</Badge>
      ) : null}
      <SettingsRowMenu label={`Actions for ${mailbox.address}`} disabled={removing}>
        <DropdownMenuItem onClick={onDetails}>{accountDetailsLabel()}</DropdownMenuItem>
        <DropdownMenuItem onClick={() => void resync()}>Sync now</DropdownMenuItem>
        {imap && sending ? (
          <DropdownMenuItem onClick={onSetUpSending}>Change sending…</DropdownMenuItem>
        ) : null}
        {first && last ? null : (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem disabled={first} onClick={() => onMove(-1)}>
              Move up
            </DropdownMenuItem>
            <DropdownMenuItem disabled={last} onClick={() => onMove(1)}>
              Move down
            </DropdownMenuItem>
          </>
        )}
        <DropdownMenuSeparator />
        <DropdownMenuItem variant="destructive" onClick={onRemove}>
          Remove account…
        </DropdownMenuItem>
      </SettingsRowMenu>
    </SettingsListRow>
  );
}

/** A mailbox someone else owns and granted you rights on: who owns it, read only, no actions. */
function DelegatedAccountRow({ entry, owner }: { entry: MailboxEntry; owner: string }) {
  const { mailbox } = entry;
  return (
    <SettingsListRow
      data-testid="account-row-delegated"
      data-mailbox={mailbox.id}
      leading={<ProviderIcon provider={mailbox.provider} className="size-7" />}
      title={
        <>
          <MailboxDot color={entry.color} />
          <span className="max-w-2/3 shrink-0 truncate">{entry.name}</span>
          {entry.name !== mailbox.address ? (
            <span className="min-w-0 truncate font-normal text-fg-tertiary">{mailbox.address}</span>
          ) : null}
        </>
      }
      meta={ownedByLine(owner)}
    >
      <Badge variant="secondary">View only</Badge>
    </SettingsListRow>
  );
}

/** What a list of accounts opens dialogs with. */
interface ListActions {
  highlight: string | undefined;
  onDetails: (id: Mailbox['id']) => void;
  onRemove: (entry: MailboxEntry) => void;
  onSetUpSending: (id: Mailbox['id']) => void;
  onCalendarOff: (id: Mailbox['id']) => void;
}

/** One workspace's accounts: yours, then those other people own. */
function AccountList({ entries, actions }: { entries: MailboxEntry[]; actions: ListActions }) {
  const selfId = useSession().data?.user.id;
  // Who owns an account you don't, where an extension knows their name.
  const ownerName = useMailboxOwnerNames();
  // This workspace's capabilities (several workspaces: the section's scope).
  const calendarOffered = useCapabilities().data?.capabilities.calendar !== undefined;
  // Owned by someone else (only known where the server names owners).
  const ownedByOther = (entry: MailboxEntry) =>
    selfId !== undefined &&
    entry.mailbox.ownerUserId != null &&
    entry.mailbox.ownerUserId !== selfId;
  const own = entries.filter((entry) => !ownedByOther(entry));
  const delegated = entries.filter(ownedByOther);
  return (
    <>
      {own.map((entry, index) => (
        <AccountRow
          key={entry.mailbox.id}
          entry={entry}
          highlighted={actions.highlight === entry.mailbox.id}
          first={index === 0}
          last={index === own.length - 1}
          onMove={(delta) => moveAccount(own, index, delta)}
          onDetails={() => actions.onDetails(entry.mailbox.id)}
          onRemove={() => actions.onRemove(entry)}
          onSetUpSending={() => actions.onSetUpSending(entry.mailbox.id)}
          onCalendarOff={() => actions.onCalendarOff(entry.mailbox.id)}
          calendarOffered={calendarOffered}
        />
      ))}
      {delegated.map((entry) => (
        <DelegatedAccountRow
          key={entry.mailbox.id}
          entry={entry}
          owner={
            (entry.mailbox.ownerUserId ? ownerName(entry.mailbox.ownerUserId) : undefined) ??
            'someone else'
          }
        />
      ))}
    </>
  );
}

/** A workspace with no accounts: a dashed box with Add. */
function EmptyWorkspace({ name, onAdd }: { name: string; onAdd: () => void }) {
  return (
    <div
      data-testid="accounts-workspace-empty"
      className="flex items-center justify-between gap-4 rounded-lg border border-dashed border-border px-4 py-4"
    >
      <p className="text-ui text-fg-tertiary">No accounts in {name} yet.</p>
      <Button size="sm" variant="outline" onClick={onAdd}>
        <IconMailPlus stroke={1.75} />
        Add an account
      </Button>
    </div>
  );
}

/** One workspace's section (several workspaces): its name and kind, +, and its accounts. */
function WorkspaceAccounts({
  summary,
  entries,
  actions,
  onAdd,
  lockedReason,
}: {
  summary: WorkspaceSummary;
  entries: MailboxEntry[];
  actions: ListActions;
  onAdd: () => void;
  /** Why an extension locked this workspace: it takes no accounts while this is set. */
  lockedReason?: string | undefined;
}) {
  const name = summary.organization.name;
  // Suspended by the server, or locked by an extension: its accounts can't be read or added.
  const locked = lockedReason !== undefined || summary.access.state === 'suspended';
  return (
    <SettingsSection
      data-testid="accounts-workspace"
      data-workspace={summary.organization.id}
      className="scroll-mt-24"
      title={
        <span className="flex min-w-0 items-center gap-2">
          <WorkspaceIcon
            workspace={{
              id: summary.organization.id,
              name,
              image: summary.organization.logo ?? null,
            }}
          />
          <span className="truncate">{name}</span>
          <span className="shrink-0 text-ui font-normal text-fg-tertiary">
            {workspaceKind(summary)}
          </span>
        </span>
      }
      action={
        locked ? undefined : (
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label={`Add an account to ${name}`}
            data-testid="accounts-workspace-add"
            onClick={onAdd}
          >
            <IconPlus stroke={1.75} />
          </Button>
        )
      }
    >
      {/* Hooks below (extension regions, people) read this workspace's capabilities and directory. */}
      <WorkspaceScope passive organizationId={summary.organization.id}>
        {locked ? (
          <p
            data-testid="accounts-workspace-locked"
            className="rounded-lg border border-dashed border-border px-4 py-4 text-ui text-fg-tertiary"
          >
            {lockedReason ?? `${name} can’t be used right now.`}
          </p>
        ) : entries.length === 0 ? (
          <EmptyWorkspace name={name} onAdd={onAdd} />
        ) : (
          <Card>
            <AccountList entries={entries} actions={actions} />
          </Card>
        )}
      </WorkspaceScope>
    </SettingsSection>
  );
}

/**
 * Settings → Accounts: every mail account, first in Settings. With several workspaces, one section
 * per workspace (name, kind, +); with one, a single list. `focus` (a Reconnect or Set up sending
 * link) scrolls to that account's row and highlights it; `workspace` scrolls to its section.
 */
export function AccountsPage({ add, addTo, focus, workspace, linked, error }: AccountsSearch) {
  const navigate = useNavigate();
  const server = useServer();
  const { entries, ready } = useMailboxes();
  const multi = useWorkspaceMode() === 'multi';
  const summaries = useWorkspaceSummaries();
  const marks = useWorkspaceMarks();
  const [removing, setRemoving] = useState<MailboxEntry | undefined>();
  // By id, so the dialogs see the mailbox's latest state.
  const [detailsFor, setDetailsFor] = useState<Mailbox['id'] | undefined>();
  const [smtpFor, setSmtpFor] = useState<Mailbox['id'] | undefined>();
  const [calendarOffFor, setCalendarOffFor] = useState<Mailbox['id'] | undefined>();
  const loading = !ready || server.state === 'loading';

  // Add account: `add` starts at the workspace choice, `addTo` at the providers for a workspace.
  const adding = add === true || addTo !== undefined;
  const openAdd = (to?: string) =>
    void navigate({
      to: '/settings/accounts',
      search: to ? { addTo: to } : { add: true },
      replace: true,
    });
  const closeAdd = () => void navigate({ to: '/settings/accounts', search: {}, replace: true });

  // Accounts by workspace, in the workspace list's order (the home first).
  const groups = useMemo(() => {
    if (!multi) return [];
    return summaries.map((summary) => ({
      summary,
      entries: entries.filter((entry) => entry.mailbox.organizationId === summary.organization.id),
    }));
  }, [multi, summaries, entries]);

  // Opened from a link about an account or a workspace: bring it into view once it is listed.
  const scrolled = useRef<string | undefined>(undefined);
  const target = focus ?? workspace;
  const listed = focus
    ? entries.some((entry) => entry.mailbox.id === focus)
    : summaries.some((summary) => summary.organization.id === workspace);
  useEffect(() => {
    // The sections render once the accounts are read: wait for them, not only the lists.
    if (!target || !listed || loading || scrolled.current === target) return;
    const selector = focus
      ? `[data-testid="account-row"][data-mailbox="${CSS.escape(focus)}"]`
      : `[data-testid="accounts-workspace"][data-workspace="${CSS.escape(workspace ?? '')}"]`;
    const element = document.querySelector(selector);
    if (!element) return;
    scrolled.current = target;
    element.scrollIntoView({ block: 'center' });
  }, [target, listed, loading, focus, workspace]);

  // Back from a web OAuth redirect (once per result, also under StrictMode's double effects).
  const handled = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!linked && !error) return;
    const key = `${linked ?? ''}|${error ?? ''}`;
    if (handled.current === key) return;
    handled.current = key;
    if (linked) {
      // Only a mailbox the server actually reports confirms the link; the URL alone does not.
      const store = mailStore();
      void store.resync().then(() => {
        if (!isId(linked, 'mbx') || !store.mailboxes.has(linked)) return;
        toast.success('Account added', { description: 'Mail appears as it syncs.' });
        // Show where it went (with several workspaces, its workspace's section).
        void navigate({ to: '/settings/accounts', search: { focus: linked }, replace: true });
      });
    } else if (error) {
      toast.error('Couldn’t add the account', {
        description: oauthErrorText(error),
      });
    }
    void navigate({ to: '/settings/accounts', search: {}, replace: true });
  }, [linked, error, navigate]);

  if (server.state === 'unreachable') return <OfflineNotice />;
  if (server.state === 'ready' && !server.mail) {
    return (
      <Notice data-testid="mail-unavailable" title="Mail isn’t available here">
        This server doesn’t offer the mail module.
      </Notice>
    );
  }

  const actions: ListActions = {
    highlight: focus,
    onDetails: setDetailsFor,
    onRemove: setRemoving,
    onSetUpSending: setSmtpFor,
    onCalendarOff: setCalendarOffFor,
  };
  // The home, preselected in step 1 unless the page was opened for another workspace.
  const preselected = workspace ?? summaries.find((summary) => summary.home)?.organization.id;

  return (
    <>
      {multi ? (
        <>
          <SettingsSection
            action={
              <Button
                size="sm"
                variant="outline"
                onClick={() => openAdd()}
                data-testid="accounts-add"
              >
                <IconPlus stroke={1.75} />
                Add account
              </Button>
            }
          />
          {loading ? (
            <Card>
              <SkeletonRows count={2} className="py-2" />
            </Card>
          ) : (
            groups.map(({ summary, entries: own }) => (
              <WorkspaceAccounts
                key={summary.organization.id}
                summary={summary}
                entries={own}
                actions={actions}
                onAdd={() => openAdd(summary.organization.id)}
                lockedReason={marks(summary.organization.id)?.locked?.reason}
              />
            ))
          )}
        </>
      ) : (
        <SettingsSection
          title="Mail accounts"
          action={
            entries.length > 0 ? (
              <Button
                size="sm"
                variant="outline"
                onClick={() => openAdd(ONE_WORKSPACE)}
                data-testid="accounts-add"
              >
                <IconPlus stroke={1.75} />
                Add account
              </Button>
            ) : undefined
          }
        >
          <Card data-testid={entries.length > 0 ? 'accounts-list' : undefined}>
            {loading ? (
              <SkeletonRows count={2} className="py-2" />
            ) : entries.length === 0 ? (
              <SettingsEmpty
                data-testid="accounts-empty"
                action={
                  <Button size="sm" onClick={() => openAdd(ONE_WORKSPACE)}>
                    <IconMailPlus stroke={1.75} />
                    Add account
                  </Button>
                }
              >
                Connect an email account to bring in its mail and calendar.
              </SettingsEmpty>
            ) : (
              <AccountList entries={entries} actions={actions} />
            )}
          </Card>
        </SettingsSection>
      )}
      {loading ? null : <GoogleAppSection />}
      <AddAccountDialog
        open={adding}
        onOpenChange={(next) => (next ? undefined : closeAdd())}
        workspaceId={addTo !== undefined && addTo !== ONE_WORKSPACE ? addTo : preselected}
        chooseWorkspace={add === true}
      />
      {(() => {
        // The details act in the account's workspace (its regions, people and capabilities).
        const entry = entries.find((e) => e.mailbox.id === detailsFor);
        const dialog = (
          <AccountDetailsDialog
            entry={entry}
            onOpenChange={(next) => {
              if (!next) setDetailsFor(undefined);
            }}
          />
        );
        return multi && entry ? (
          <WorkspaceScope passive organizationId={entry.mailbox.organizationId}>
            {dialog}
          </WorkspaceScope>
        ) : (
          dialog
        );
      })()}
      <SmtpDialog
        entry={entries.find((entry) => entry.mailbox.id === smtpFor)}
        onOpenChange={(next) => {
          if (!next) setSmtpFor(undefined);
        }}
      />
      <CalendarOffDialog
        mailbox={entries.find((entry) => entry.mailbox.id === calendarOffFor)?.mailbox}
        onOpenChange={(next) => {
          if (!next) setCalendarOffFor(undefined);
        }}
      />
      <RemoveDialog
        entry={removing}
        onOpenChange={(next) => {
          if (!next) setRemoving(undefined);
        }}
      />
    </>
  );
}

/** `addTo` with one workspace: straight to the providers, in the only workspace. */
const ONE_WORKSPACE = 'this';
